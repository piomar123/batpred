import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'

import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faBolt, faChevronLeft, faChevronRight } from '@fortawesome/free-solid-svg-icons'

import type { Plan, PlanReason } from '../types/plan'
import { formatSmallMoney, resolveCurrencySymbols, type ResolvedCurrencySymbols } from '../utils/currency'
import { getActionLabel as getPlanActionLabel, getActionType as getTimelineAction, getEffectivePlanState, getSocColour, hasCarHoldBeforeExport, type ActionType as TimelineAction } from '../utils/plan'
import { getActionIcon } from './planActionIcon'

import './PlanVisual.css'
import { formatPlanTime, planDateKey, planHour } from '../utils/planTime'

type PlanVisualProps = {
  plan: Plan
  socBoundaries: { low: number; medium: number }
}

type PlanRow = Plan['rows'][number]


// Actions whose popup shows the export summary
const EXPORT_ACTIONS: TimelineAction[] = ['export', 'freeze-export', 'hold-export', 'hold-car-export']

type TimelineEvent = {
  id: string

  action: TimelineAction

  startIndex: number
  endIndex: number

  start: Date
  end: Date

  startSoc: number
  endSoc: number

  carCharging: number

  solarGeneration: number

  // Net cost in the major currency unit; negative is income
  cost: number

  // Grid export over the event and what it earns, in the major currency unit; null when the plan has no export_kwh
  exportedKwh: number | null
  exportIncome: number
  batteryCycleCost: number

  target: number | null
  targetSocStart: number | null
  targetSocEnd: number | null

  importRateMin: number
  importRateMax: number

  exportRateMin: number
  exportRateMax: number

  carbonIntensityMin: number | null
  carbonIntensityMax: number | null
  carbonChange: number

  explanation?: string

  rateEventType?: NonNullable<PlanRow['rate_event_type']>
}

const RATE_EVENT_DETAILS: Record<NonNullable<PlanRow['rate_event_type']>, { label: string; description: string; colour: string }> = {
  octopus_power_down: { label: 'Power Down', description: 'Octopus Power Down has adjusted the export rate for this period.', colour: 'power-down' },
  octopus_power_up: { label: 'Power Up', description: 'Octopus Power Up has made electricity free for this period.', colour: 'power-up' },
  octopus_happy_hour: { label: 'Happy Hour', description: 'Octopus Weekend Happy Hour has made electricity free for this period.', colour: 'power-up' },
  octopus_free_electricity: { label: 'Free electricity', description: 'Predbat has applied a free electricity rate for this period.', colour: 'power-up' },
  axle_import: { label: 'Axle import', description: 'An Axle import event has adjusted the rate for this period.', colour: 'axle-import' },
  axle_export: { label: 'Axle export', description: 'An Axle export event has adjusted the rate for this period.', colour: 'axle-export' },
  axle_event: { label: 'Axle event', description: 'An Axle event has adjusted the rate for this period.', colour: 'axle-event' },
  energy_event: { label: 'Energy event', description: 'A joined energy event has adjusted the rate for this period.', colour: 'generic' }
}

function getRateEventType(row: PlanRow) {
  const isEnergyEvent =
    row.import_rate_adjust_type === 'saving' || row.export_rate_adjust_type === 'saving'

  return isEnergyEvent ? (row.rate_event_type ?? 'energy_event') : undefined
}

type TimelineTick = {
  time: number
  label: string
  dateLabel?: string
  edge: 'start' | 'middle' | 'end'
}

type SocPoint = {
  time: number
  soc: number
}

type SocBoundary = {
  time: number
  soc: number
}

type SocHover = SocPoint & {
  x: number
}

/*
 * Space reserved on the left and right of the graph.
 *
 * The action track and SOC graph use exactly the same
 * horizontal plotting area, so events and SOC remain
 * visually aligned.
 */
const PLOT_LEFT = 44
const PLOT_RIGHT = 14

function getTimelineBlockLabel(action: TimelineAction, width: number): string | null {
  // Very small blocks: icon only.
  if (width < 44) {
    return null
  }

  // Wide enough for the full action name.
  if (width >= 105) {
    return getActionLabel(action)
  }

  // Medium-width blocks get a compact label.
  switch (action) {
    case 'charge':
      return 'Charge'

    case 'hold-charge':
      return 'Hold'

    case 'freeze-charge':
      return 'Freeze'

    case 'export':
      return 'Export'

    case 'hold-export':
      return 'Hold'

    case 'freeze-export':
      return 'Freeze'

    case 'hold-car':
      return 'Car'

    case 'hold-car-export':
      return 'Car → Export'

    case 'hold-iboost':
      return 'iBoost'

    case 'no-charge':
      return 'No Chg'

    case 'demand':
      return 'Demand'

    default:
      return null
  }
}


function getTimelineActionForRow(row: PlanRow): TimelineAction {
  return hasCarHoldBeforeExport(row)
    ? 'hold-car-export'
    : getTimelineAction(getEffectivePlanState(row))
}

function getActionLabel(action: TimelineAction) {
  return getPlanActionLabel(action, 'Other')
}


/*
 * Parse state_target safely.
 *
 * A target of 0 is perfectly valid, so this must not use
 * simple truthiness checks.
 */
function parseTarget(value: unknown): number | null {
  if (value === '' || value === null || value === undefined) {
    return null
  }

  const parsed = Number(value)

  return Number.isFinite(parsed) ? parsed : null
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value))
}

/*
 * Width a finger can hit reliably. A ten-minute action is only a few pixels
 * wide on the timeline, so a touch within half of this of a narrower action
 * selects it even when the touch lands on its wider neighbour.
 */
const TOUCH_TARGET_PX = 40

type EventSpan = { id: string; startX: number; endX: number }

/*
 * The action a touch at `tapX` (track pixels) selects: the nearest action
 * narrower than `targetPx` whose centre is within half of `targetPx`, else
 * the action under the touch. Short actions win over a wide neighbour
 * because they are otherwise almost impossible to hit.
 */
// oxlint-disable-next-line react/only-export-components -- exported for the timeline tap test
export function pickTappedEvent(spans: EventSpan[], tapX: number, targetPx = TOUCH_TARGET_PX): string | null {
  let nearestShort: { id: string; distance: number } | null = null

  for (const span of spans) {
    if (span.endX - span.startX >= targetPx) continue

    const distance = Math.abs((span.startX + span.endX) / 2 - tapX)

    if (distance <= targetPx / 2 && (nearestShort === null || distance < nearestShort.distance)) {
      nearestShort = { id: span.id, distance }
    }
  }

  if (nearestShort) return nearestShort.id

  return spans.find((span) => tapX >= span.startX && tapX < span.endX)?.id ?? null
}

/*
 * The action before (step -1) or after (step 1) the one with `id`, or null
 * at either end of the plan.
 */
// oxlint-disable-next-line react/only-export-components -- exported for the timeline tap test
export function getAdjacentEventId(events: { id: string }[], id: string, step: -1 | 1): string | null {
  const index = events.findIndex((event) => event.id === id)

  return index < 0 ? null : (events[index + step]?.id ?? null)
}

// oxlint-disable-next-line react/only-export-components -- exported for the timeline hover test
export function interpolateSoc(points: SocPoint[], time: number) {
  const nextIndex = points.findIndex((point) => point.time >= time)

  if (nextIndex === -1) {
    return points[points.length - 1]?.soc ?? 0
  }

  if (nextIndex === 0) {
    return points[0]?.soc ?? 0
  }

  const previous = points[nextIndex - 1]
  const next = points[nextIndex]
  const progress = (time - previous.time) / Math.max(1, next.time - previous.time)

  return previous.soc + (next.soc - previous.soc) * progress
}

/*
 * Predbat can start a plan with a partial current slot.
 *
 * For example, the first point may be 19:40 followed by
 * normal half-hour slots at 20:00, 20:30, etc.
 *
 * Taking the median interval gives us the normal plan slot
 * length rather than accidentally treating that first
 * partial interval as the standard slot duration.
 */
function inferSlotDuration(rows: PlanRow[]) {
  const differences = rows
    .slice(1)
    .map((row, index) => {
      return new Date(row.time).getTime() - new Date(rows[index].time).getTime()
    })
    .filter((value) => value > 0)
    .sort((first, second) => first - second)

  if (differences.length === 0) {
    return 30 * 60 * 1000
  }

  return differences[Math.floor(differences.length / 2)]
}

function buildSocPoints(plan: Plan, timelineEnd: number): SocPoint[] {
  // Each row carries the SOC at its start; totals carry the final boundary.
  const points = plan.rows.map((row) => ({ time: Date.parse(row.time), soc: row.soc_percent }))
  const last = points.at(-1)
  if (last) points.push({ time: timelineEnd, soc: plan.totals?.soc_percent ?? last.soc })
  return points
}

function formatReason(template: string, params: Record<string, unknown>) {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params[key]

    return value !== undefined && value !== null ? String(value) : `{${key}}`
  })
}

function parseTargetSoc(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') {
    return null
  }

  const parsed = Number(value)

  return Number.isFinite(parsed) ? parsed : null
}

/*
 * Reason codes Predbat gives a slot whose export starts partway through it:
 * the battery follows demand until `split_time`, then exports. The row's
 * `state` holds only the export, so without these the export would appear
 * to start at the beginning of the slot.
 */
const DEMAND_BEFORE_EXPORT_CODES = new Set([
  'demand_before_export_rising',
  'demand_before_export_falling',
  'demand_before_export_steady'
])

/*
 * One part of a plan row on the timeline. A row is normally one piece; a
 * row whose export starts partway through becomes a demand piece and an
 * export piece, split at that time. `fraction` is the share of the row's
 * duration, used to divide its per-slot totals between the two pieces.
 */
type TimelinePiece = {
  rowIndex: number
  start: number
  end: number
  action: TimelineAction
  fraction: number
  // False for the demand part of a split row: the row's target belongs to its export.
  hasTarget: boolean
  reason?: PlanReason
}

/*
 * Time at which a split slot's export starts, from the HH:MM `split_time`
 * of its demand-before-export reason. Taken as an offset from the row's own
 * clock time, so the result does not depend on the browser's time zone.
 * Returns null unless the time falls strictly inside the row.
 */
function getSplitTime(row: PlanRow, rowStart: number, rowEnd: number, reason: PlanReason): number | null {
  const split = /^(\d{1,2}):(\d{2})$/.exec(String(reason.params?.split_time ?? ''))
  const rowClock = /T(\d{2}):(\d{2})/.exec(row.time)

  if (!split || !rowClock) {
    return null
  }

  const offsetMinutes =
    (Number(split[1]) * 60 + Number(split[2]) - (Number(rowClock[1]) * 60 + Number(rowClock[2])) + 1440) % 1440

  const splitTime = rowStart + offsetMinutes * 60 * 1000

  return splitTime > rowStart && splitTime < rowEnd ? splitTime : null
}

function buildTimelinePieces(rows: PlanRow[], slotDuration: number): TimelinePiece[] {
  return rows.flatMap((row, rowIndex) => {
    const start = new Date(row.time).getTime()

    const end = rowIndex < rows.length - 1 ? new Date(rows[rowIndex + 1].time).getTime() : start + slotDuration

    const action = getTimelineActionForRow(row)

    const splitReason =
      action === 'export' || action === 'hold-export' || action === 'freeze-export'
        ? row.reasons?.find((reason) => DEMAND_BEFORE_EXPORT_CODES.has(reason.code))
        : undefined

    const splitTime = splitReason ? getSplitTime(row, start, end, splitReason) : null

    if (!splitReason || splitTime === null) {
      return [{ rowIndex, start, end, action, fraction: 1, hasTarget: true, reason: row.reasons?.[0] }]
    }

    const before = (splitTime - start) / (end - start)

    return [
      { rowIndex, start, end: splitTime, action: 'demand', fraction: before, hasTarget: false, reason: splitReason },
      {
        rowIndex,
        start: splitTime,
        end,
        action,
        fraction: 1 - before,
        hasTarget: true,
        reason: row.reasons?.find((reason) => reason !== splitReason)
      }
    ]
  })
}

/*
 * Convert the detailed half-hour rows into meaningful
 * user-facing events.
 */
function buildTimelineEvents(
  plan: Plan,
  slotDuration: number
): TimelineEvent[] {
  const rows = plan.rows
  const { minor: currencyMinor } = resolveCurrencySymbols(plan.currency_symbols)

  if (rows.length === 0) {
    return []
  }

  const pieces = buildTimelinePieces(rows, slotDuration)

  // Each row carries the SOC at its start; a split point lies on the straight line the SOC chart draws.
  const socPoints = buildSocPoints(plan, pieces[pieces.length - 1].end)

  const events: TimelineEvent[] = []

  let startPiece = 0

  let currentAction = pieces[0].action

  let currentRateEventType = getRateEventType(rows[pieces[0].rowIndex])

  function addEvent(endPiece: number) {
    const eventPieces = pieces.slice(startPiece, endPiece + 1)

    const eventRows = eventPieces.map((piece) => rows[piece.rowIndex])

    const targetSocValues = eventPieces
      .filter((piece) => piece.hasTarget)
      .map((piece) => parseTargetSoc(rows[piece.rowIndex].state_target))
      .filter((value): value is number => value !== null)

    const targetSocStart = targetSocValues.length > 0 ? targetSocValues[0] : null

    const targetSocEnd =
      targetSocValues.length > 0 ? targetSocValues[targetSocValues.length - 1] : null

    const firstPiece = eventPieces[0]

    const lastPiece = eventPieces[eventPieces.length - 1]

    const first = rows[firstPiece.rowIndex]

    const start = new Date(firstPiece.start)

    const end = new Date(lastPiece.end)

    const targets = eventPieces
      .filter((piece) => piece.hasTarget)
      .map((piece) => parseTarget(rows[piece.rowIndex].state_target))
      .filter((target): target is number => target !== null)

    /*
     * Charge/export windows normally carry the same
     * target throughout. If Predbat does change it,
     * the final target is the most meaningful summary
     * of where the window is trying to finish.
     */
    const target = targets.length > 0 ? targets[targets.length - 1] : null

    const importRates = eventRows.map((row) => row.import_rate)

    const exportRates = eventRows.map((row) => row.export_rate)

    const carbonIntensities = eventRows
      .map((row) => row.carbon_intensity)
      .filter((value): value is number => value !== undefined)

    // Per-slot totals; a split slot's are shared between its two parts by duration.
    const sumOver = (value: (row: PlanRow) => number | undefined) =>
      eventPieces.reduce((total, piece) => total + (value(rows[piece.rowIndex]) ?? 0) * piece.fraction, 0)

    const carbonChange = sumOver((row) => row.carbon_change)

    const carCharging = sumOver((row) => row.car_charging)

    // Each timeline event can cover several plan slots. pv_forecast is the
    // energy forecast for one slot, so summing it gives the useful total for
    // the selected action window.
    const solarGeneration = sumOver((row) => row.pv_forecast)

    // A split slot's cost comes almost entirely from its export, so it is not
    // shared by duration: that would credit most of a short export to demand.
    const cost = eventPieces.reduce(
      (total, piece) => total + (piece.hasTarget ? (rows[piece.rowIndex].cost_change ?? 0) : 0),
      0
    )

    // Each slot's export is paid at that slot's rate; rates are in the minor unit
    const exportedKwh = eventRows.some((row) => row.export_kwh !== undefined)
      ? eventRows.reduce((total, row) => total + (row.export_kwh ?? 0), 0)
      : null

    const exportIncome = eventRows.reduce((total, row) => total + (row.export_kwh ?? 0) * row.export_rate, 0) / 100

    // Wear only on battery energy that reached the grid, slot by slot: not discharge that fed the house, nor solar
    // exported directly. A freeze or held export never sends the battery to the grid, so its drop all went to the house
    const batteryExported = currentAction === 'freeze-export' || currentAction === 'hold-export'
      ? 0
      : eventRows.reduce((total, row) => total + Math.min(row.export_kwh ?? 0, Math.max(0, -(row.soc_change ?? 0))), 0)

    // Predbat charges the cycle cost on both legs, so exported battery energy paid it once going in and once coming out
    const batteryCycleCost = (2 * batteryExported * (plan.metric_battery_cycle ?? 0)) / 100

    /*
     * Use the first reason as the event explanation.
     *
     * This normally describes why Predbat entered the
     * action window. Internal state changes later in the
     * same window remain intentionally hidden here.
     */
    const reason = firstPiece.reason

    let explanation: string | undefined

    if (reason && plan.reason_templates[reason.code]) {
      const relevantRate =
        currentAction === 'export' || currentAction === 'freeze-export'
          ? first.export_rate
          : first.import_rate

      explanation = formatReason(plan.reason_templates[reason.code], {
        ...(reason.params ?? {}),

        target_percent: target ?? first.state_target,

        target_percentage: target ?? first.state_target,

        rate: relevantRate.toFixed(2),

        import_rate: first.import_rate.toFixed(2),

        export_rate: first.export_rate.toFixed(2),

        currency_unit: currencyMinor
      })
    }

    events.push({
      id: `${start.toISOString()}-${currentAction}`,

      action: currentAction,

      startIndex: firstPiece.rowIndex,

      endIndex: lastPiece.rowIndex,

      start,

      end,

      startSoc: interpolateSoc(socPoints, firstPiece.start),

      endSoc: interpolateSoc(socPoints, lastPiece.end),

      targetSocStart,
      targetSocEnd,

      target,

      importRateMin: Math.min(...importRates),

      importRateMax: Math.max(...importRates),

      exportRateMin: Math.min(...exportRates),

      exportRateMax: Math.max(...exportRates),

      carbonIntensityMin:
        carbonIntensities.length > 0 ? Math.min(...carbonIntensities) : null,

      carbonIntensityMax:
        carbonIntensities.length > 0 ? Math.max(...carbonIntensities) : null,

      carbonChange,

      carCharging,

      solarGeneration,

      cost,

      exportedKwh,

      exportIncome,

      batteryCycleCost,

      explanation,

      rateEventType: currentRateEventType
    })
  }

  for (let index = 1; index < pieces.length; index += 1) {
    const action = pieces[index].action

    const rateEventType = getRateEventType(rows[pieces[index].rowIndex])

    if (action !== currentAction || rateEventType !== currentRateEventType) {
      addEvent(index - 1)

      startPiece = index

      currentAction = action

      currentRateEventType = rateEventType
    }
  }

  addEvent(pieces.length - 1)

  return events
}

function getEventTitle(event: TimelineEvent) {
  switch (event.action) {
    case 'charge':
      return event.target !== null ? `Charge to ${event.target}%` : 'Charge'

    case 'hold-charge':
      return event.target !== null ? `Hold Charge at ${event.target}%` : 'Hold Charge'

    case 'export':
      return event.target !== null ? `Export to ${event.target}%` : 'Export'

    case 'hold-export':
      return event.target !== null ? `Hold Export at ${event.target}%` : 'Hold Export'

    case 'hold-car-export':
      return 'Hold for Car, then Export'

    case 'freeze-charge':
      return event.target !== null ? `Freeze Charge ${event.target}%` : 'Freeze Charge'

    case 'freeze-export':
      return event.target !== null ? `Freeze Export ${event.target}%` : 'Freeze Export'

    default:
      return getActionLabel(event.action)
  }
}

function formatTargetSoc(start: number | null, end: number | null): string | null {
  if (start === null && end === null) {
    return null
  }

  if (start !== null && end !== null) {
    if (start === end) {
      return `${Math.round(start)}%`
    }

    return `${Math.round(start)}% → ${Math.round(end)}%`
  }

  const value = start ?? end

  return value !== null ? `${Math.round(value)}%` : null
}

function formatRateRange(minimum: number, maximum: number, currencyMinor: string) {
  if (Math.abs(maximum - minimum) < 0.005) {
    return `${minimum.toFixed(2)}${currencyMinor}/kWh`
  }

  return `${minimum.toFixed(2)}–` + `${maximum.toFixed(2)}${currencyMinor}/kWh`
}

function getRelevantRate(event: TimelineEvent, currencyMinor: string) {
  switch (event.action) {
    case 'charge':
    case 'hold-charge':
    case 'freeze-charge':
      return formatRateRange(event.importRateMin, event.importRateMax, currencyMinor)

    case 'export':
    case 'hold-export':
    case 'freeze-export':
    case 'hold-car-export':
      return formatRateRange(event.exportRateMin, event.exportRateMax, currencyMinor)

    default:
      return null
  }
}

/*
 * Net cost of an action, signed like the Detailed Plan: + is spent, - is earned.
 * Rounded first so a tiny negative sum does not show as -0.0.
 */
function formatCost(cost: number, symbols: ResolvedCurrencySymbols, code?: string | null) {
  const rounded = Math.round(cost * 100) / 100 || 0

  return `${rounded > 0 ? '+' : ''}${formatSmallMoney(rounded, symbols, code)}`
}

function formatDuration(start: Date, end: Date) {
  const minutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000))

  const hours = Math.floor(minutes / 60)

  const remainingMinutes = minutes % 60

  if (hours === 0) {
    return `${remainingMinutes}m`
  }

  if (remainingMinutes === 0) {
    return `${hours}h`
  }

  return `${hours}h ${remainingMinutes}m`
}

function formatEventRange(start: Date, end: Date, timezone?: string) {
  const sameDay = planDateKey(start, timezone) === planDateKey(end, timezone)

  const startText = formatPlanTime(start, timezone, {
    weekday: 'short',

    day: 'numeric',

    month: 'short',

    hour: '2-digit',

    minute: '2-digit'
  })

  const endText = formatPlanTime(
    end,
    timezone,
    sameDay
      ? {
        hour: '2-digit',

        minute: '2-digit'
      }
      : {
        weekday: 'short',

        day: 'numeric',

        month: 'short',

        hour: '2-digit',

        minute: '2-digit'
      }
  )

  return `${startText} → ${endText}`
}

/** The timeline's width: its natural width for the plan's duration, widened to fill the card when that is wider. */
function timelineWidthFor(durationMs: number, availableWidth: number) {
  const naturalTimelineWidth = Math.min(2800, Math.max(960, (durationMs / (60 * 60 * 1000)) * 26))
  return Math.max(naturalTimelineWidth, availableWidth)
}

/*
 * Build an uncomplicated three-hour time scale.
 *
 * Start and end are always labelled, with regular three-hour
 * landmarks in between.
 */
// oxlint-disable-next-line react/only-export-components -- exported for the timeline spacing test
export function buildTimeTicks(startMs: number, endMs: number, timezone?: string, minimumLabelGap = 0): TimelineTick[] {
  const ticks: TimelineTick[] = []
  const minimumDateLabelGap = 6 * 60 * 60 * 1000

  function makeRoomForDateLabel(time: number) {
    const previousDateTick = ticks.findLast((tick) => tick.dateLabel)

    if (previousDateTick && time - previousDateTick.time < minimumDateLabelGap) {
      previousDateTick.dateLabel = undefined
    }
  }

  const start = new Date(startMs)

  ticks.push({
    time: startMs,

    label: formatPlanTime(start, timezone, {
      hour: '2-digit',

      minute: '2-digit'
    }),

    dateLabel: formatPlanTime(start, timezone, {
      weekday: 'short',

      day: 'numeric',

      month: 'short'
    }),

    edge: 'start'
  })

  const minute = Number(formatPlanTime(start, timezone, { minute: '2-digit' }))
  let cursorMs = startMs + (60 - minute) * 60_000 - start.getUTCSeconds() * 1000 - start.getUTCMilliseconds()

  while (cursorMs < endMs) {
    const cursor = new Date(cursorMs)
    const cursorMinute = Number(formatPlanTime(cursor, timezone, { minute: '2-digit' }))
    if (cursorMinute !== 0) {
      cursorMs += (60 - cursorMinute) * 60_000
      continue
    }
    const hour = planHour(cursor, timezone)
    // A clock set back onto a 3-hour mark (e.g. America/Havana 01:00 -> 00:00) repeats that hour; keep only the first.
    const previousTick = ticks[ticks.length - 1]
    if (hour % 3 !== 0 || (previousTick.edge === 'middle' && cursorMs - previousTick.time < 2 * 60 * 60 * 1000)) {
      cursorMs += 60 * 60 * 1000
      continue
    }
    // The start label sits to the right of its tick, so a landmark too close to it would overlap it
    if (cursorMs - startMs < minimumLabelGap) {
      cursorMs += 60 * 60 * 1000
      continue
    }
    const midnight = hour === 0
    const dateLabel = midnight
      ? formatPlanTime(cursor, timezone, {
        weekday: 'short',

        day: 'numeric',

        month: 'short'
      })
      : undefined

    if (dateLabel) {
      makeRoomForDateLabel(cursorMs)
    }

    ticks.push({
      time: cursorMs,

      label: formatPlanTime(cursor, timezone, {
        hour: '2-digit',

        minute: '2-digit'
      }),

      dateLabel,

      edge: 'middle'
    })

    cursorMs += 60 * 60 * 1000
  }

  const end = new Date(endMs)

  /*
   * Avoid two almost-identical labels at the far right.
   */
  const lastTick = ticks[ticks.length - 1]

  if (!lastTick || endMs - lastTick.time > Math.max(60 * 60 * 1000, minimumLabelGap)) {
    const dateLabel = planHour(end, timezone) === 0
      ? formatPlanTime(end, timezone, {
        weekday: 'short',

        day: 'numeric',

        month: 'short'
      })
      : undefined

    if (dateLabel) {
      makeRoomForDateLabel(endMs)
    }

    ticks.push({
      time: endMs,

      label: formatPlanTime(end, timezone, {
        hour: '2-digit',

        minute: '2-digit'
      }),

      dateLabel,

      edge: 'end'
    })
  } else {
    lastTick.edge = 'end'
  }

  return ticks
}

export default function PlanVisual({ plan, socBoundaries }: PlanVisualProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const currencySymbols = resolveCurrencySymbols(plan.currency_symbols)
  const currencyMinor = currencySymbols.minor

  const [availableWidth, setAvailableWidth] = useState(0)

  /*
   * Keep the timeline at least as wide as the available
   * card space.
   *
   * Longer plans can still exceed this width and scroll
   * horizontally.
   */
  useEffect(() => {
    const element = scrollRef.current

    if (!element) {
      return
    }

    function updateWidth() {
      setAvailableWidth(element?.clientWidth ?? 0)
    }

    updateWidth()

    const observer = new ResizeObserver(updateWidth)

    observer.observe(element)

    return () => {
      observer.disconnect()
    }
  }, [])

  const [hoveredEventId, setHoveredEventId] = useState<string | null>(null)

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null)

  // Pointer type of the last press on the ribbon, so only touch and pen taps snap to short actions.
  const lastPointerType = useRef<string>('mouse')

  const [socHover, setSocHover] = useState<SocHover | null>(null)

  const rows = plan.rows

  const slotDuration = inferSlotDuration(rows)
  const timelineStart = rows.length ? new Date(rows[0].time).getTime() : 0
  const timelineEnd = rows.length ? new Date(rows[rows.length - 1].time).getTime() + slotDuration : 0
  // About two time labels' width, so neighbouring labels never touch however compressed the timeline is
  const ticks = useMemo(() => {
    if (timelineEnd <= timelineStart) return []
    const duration = timelineEnd - timelineStart
    const plotWidth = timelineWidthFor(duration, availableWidth) - PLOT_LEFT - PLOT_RIGHT
    return buildTimeTicks(timelineStart, timelineEnd, plan.timezone, (64 / plotWidth) * duration)
  }, [timelineStart, timelineEnd, plan.timezone, availableWidth])

  if (rows.length === 0) {
    return null
  }

  const timelineDuration = Math.max(1, timelineEnd - timelineStart)

  const events = buildTimelineEvents(plan, slotDuration)

  const timelineWidth = timelineWidthFor(timelineDuration, availableWidth)

  const plotWidth = timelineWidth - PLOT_LEFT - PLOT_RIGHT

  function xForTime(time: number) {
    return PLOT_LEFT + ((time - timelineStart) / timelineDuration) * plotWidth
  }

  const now = Date.now()

  const currentEvent =
    events.find((event) => now >= event.start.getTime() && now < event.end.getTime()) ?? null

  const hoveredEvent = hoveredEventId
    ? (events.find((event) => event.id === hoveredEventId) ?? null)
    : null

  const selectedEvent = selectedEventId
    ? (events.find((event) => event.id === selectedEventId) ?? null)
    : null

  /*
   * Desktop:
   * hover/focus temporarily takes priority.
   *
   * Mobile:
   * tapping an event selects it.
   *
   * With no interaction, details for the current event are
   * shown by default.
   */
  const activeEvent = hoveredEvent ?? selectedEvent ?? currentEvent ?? events[0] ?? null

  const eventSpans: EventSpan[] = events.map((event) => ({
    id: event.id,
    startX: xForTime(event.start.getTime()),
    endX: Math.max(xForTime(event.start.getTime()) + 2, xForTime(event.end.getTime()))
  }))

  /*
   * Select the neighbouring action and scroll the ribbon to it if it is out
   * of view, so stepping always shows where the selection went.
   */
  function stepSelection(step: -1 | 1) {
    if (!activeEvent) return

    const id = getAdjacentEventId(events, activeEvent.id, step)

    if (id === null) return

    setHoveredEventId(null)
    setSelectedEventId(id)

    const scroller = scrollRef.current
    const span = eventSpans.find((item) => item.id === id)

    if (scroller && span && (span.startX < scroller.scrollLeft || span.endX > scroller.scrollLeft + scroller.clientWidth)) {
      scroller.scrollTo({ left: Math.max(0, (span.startX + span.endX) / 2 - scroller.clientWidth / 2), behavior: 'smooth' })
    }
  }

  const activeTargetSoc = activeEvent
    ? formatTargetSoc(activeEvent.targetSocStart, activeEvent.targetSocEnd)
    : null

  const activeRateEvent = activeEvent?.rateEventType
    ? RATE_EVENT_DETAILS[activeEvent.rateEventType]
    : null

  const socPoints = buildSocPoints(plan, timelineEnd)

  const SOC_HEIGHT = 132

  const SOC_TOP = 18

  const SOC_BOTTOM = 103

  function yForSoc(soc: number) {
    return SOC_BOTTOM - (clamp(soc, 0, 100) / 100) * (SOC_BOTTOM - SOC_TOP)
  }

  function updateSocHover(event: ReactMouseEvent<SVGSVGElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = clamp(((event.clientX - bounds.left) / bounds.width) * timelineWidth, PLOT_LEFT, timelineWidth - PLOT_RIGHT)
    const time = timelineStart + ((x - PLOT_LEFT) / plotWidth) * timelineDuration

    setSocHover({ x, time, soc: interpolateSoc(socPoints, time) })
  }

  const socPath = socPoints
    .map((point, index) => {
      const x = xForTime(point.time)

      const y = yForSoc(point.soc)

      return `${index === 0 ? 'M' : 'L'} ${x} ${y}`
    })
    .join(' ')

  /*
   * SOC labels are only shown at action boundaries rather
   * than for every individual plan slot.
   */
  const boundaries: SocBoundary[] = [
    {
      time: timelineStart,

      soc: rows[0].soc_percent
    },

    ...events.map((event) => ({
      time: event.end.getTime(),

      soc: event.endSoc
    }))
  ]

  /*
   * Suppress labels that would land almost on top of the
   * previous one. The final value is always retained.
   */
  const labelledBoundaries: SocBoundary[] = []

  let previousLabelX = Number.NEGATIVE_INFINITY

  boundaries.forEach((boundary, index) => {
    const x = xForTime(boundary.time)

    const isFirst = index === 0

    const isLast = index === boundaries.length - 1

    if (isFirst || isLast || x - previousLabelX >= 48) {
      labelledBoundaries.push(boundary)

      previousLabelX = x
    }
  })

  const showNow = now >= timelineStart && now <= timelineEnd

  const nowX = showNow ? xForTime(now) : null

  return (
    <section className="plan-timeline">
      <div className="plan-timeline-header">
        <div>
          <h2>Plan Timeline</h2>

          <p>Predbat's planned battery strategy</p>
        </div>

        <div className="plan-timeline-key">
          <span className="timeline-key-charge">Charge</span>

          <span className="timeline-key-export">Export</span>

          <span className="timeline-key-demand">Demand</span>
        </div>
      </div>

      {activeEvent && (
        <div className={`plan-timeline-detail timeline-action-${activeEvent.action}`}>
          <div className="plan-timeline-detail-heading">
            <span className="plan-timeline-detail-icon">
              {getActionIcon(activeEvent.action)}
            </span>

            <div>
              <strong>{getEventTitle(activeEvent)}</strong>

              <span>{formatEventRange(activeEvent.start, activeEvent.end, plan.timezone)}</span>
            </div>

            {activeRateEvent && (
              <span className={`plan-timeline-rate-event is-${activeRateEvent.colour}`}>
                <FontAwesomeIcon icon={faBolt} aria-hidden="true" />

                {activeRateEvent.label}
              </span>
            )}

            {/*
             * Step through the actions one by one: the reliable way to reach
             * an action too short to tap on the ribbon.
             */}
            <div className="plan-timeline-detail-nav">
              <button
                type="button"
                aria-label="Previous action"
                disabled={getAdjacentEventId(events, activeEvent.id, -1) === null}
                onClick={() => stepSelection(-1)}
              >
                <FontAwesomeIcon icon={faChevronLeft} aria-hidden="true" />
              </button>

              <button
                type="button"
                aria-label="Next action"
                disabled={getAdjacentEventId(events, activeEvent.id, 1) === null}
                onClick={() => stepSelection(1)}
              >
                <FontAwesomeIcon icon={faChevronRight} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="plan-timeline-detail-values">
            {activeTargetSoc && (
              <div>
                <span>Target SOC</span>
                <strong>{activeTargetSoc}</strong>
              </div>
            )}

            {activeEvent.startSoc !== null && activeEvent.endSoc !== null && (
              <div>
                <span>Predicted SOC</span>
                <strong>
                  {Math.round(activeEvent.startSoc)}%{' → '}
                  {Math.round(activeEvent.endSoc)}%
                </strong>
              </div>
            )}

            <div>
              <span>Import</span>

              <strong>
                {formatRateRange(activeEvent.importRateMin, activeEvent.importRateMax, currencyMinor)}
              </strong>
            </div>

            <div>
              <span>Export</span>

              <strong>
                {formatRateRange(activeEvent.exportRateMin, activeEvent.exportRateMax, currencyMinor)}
              </strong>
            </div>

            <div>
              <span>Duration</span>

              <strong>{formatDuration(activeEvent.start, activeEvent.end)}</strong>
            </div>

            {activeEvent.action !== 'demand' && (
              <div>
                <span>Cost</span>

                <strong>{formatCost(activeEvent.cost, currencySymbols, plan.currency_code)}</strong>
              </div>
            )}

            {activeEvent.solarGeneration > 0 && (
              <div className="plan-timeline-detail-value-solar">
                <span>Solar generation</span>

                <strong>{activeEvent.solarGeneration.toFixed(2)} kWh</strong>
              </div>
            )}

            {EXPORT_ACTIONS.includes(activeEvent.action) && activeEvent.exportedKwh !== null && (
              <>
                <div>
                  <span>Exported</span>

                  <strong>{activeEvent.exportedKwh.toFixed(2)} kWh</strong>
                </div>

                <div>
                  <span>Income</span>

                  <strong>{formatSmallMoney(activeEvent.exportIncome, currencySymbols, plan.currency_code)}</strong>
                </div>

                {activeEvent.batteryCycleCost > 0 && (
                  <div>
                    <span>Battery cycle cost</span>

                    <strong>{formatSmallMoney(-activeEvent.batteryCycleCost, currencySymbols, plan.currency_code)}</strong>
                  </div>
                )}

                <div>
                  <span>Net of battery wear</span>

                  <strong>{formatSmallMoney(activeEvent.exportIncome - activeEvent.batteryCycleCost, currencySymbols, plan.currency_code)}</strong>
                </div>
              </>
            )}

            {plan.carbon_enable && activeEvent.carbonIntensityMin !== null && (
              <div>
                <span>CO₂ intensity</span>

                <strong>
                  {activeEvent.carbonIntensityMin === activeEvent.carbonIntensityMax
                    ? activeEvent.carbonIntensityMin.toFixed(0)
                    : `${activeEvent.carbonIntensityMin.toFixed(0)}–${activeEvent.carbonIntensityMax?.toFixed(0)}`}{' '}
                  g/kWh
                </strong>
              </div>
            )}

            {plan.carbon_enable && (
              <div>
                <span>Net CO₂</span>

                <strong>
                  {activeEvent.carbonChange > 0 ? '+' : ''}
                  {(activeEvent.carbonChange / 1000).toFixed(2)} kg
                </strong>
              </div>
            )}
          </div>

          {(activeRateEvent || activeEvent.explanation) && (
            <p className="plan-timeline-explanation">
              {[activeRateEvent?.description, activeEvent.explanation].filter(Boolean).join(' ')}
            </p>
          )}
        </div>
      )}

      <div ref={scrollRef} className="plan-timeline-scroll">
        <div
          className="plan-timeline-canvas"
          style={{
            width: `${timelineWidth}px`
          }}
        >
          {/*
           * Shared time scale.
           */}
          <div className="plan-timeline-axis" aria-hidden="true">
            {ticks.map((tick, index) => {
              const x = xForTime(tick.time)

              return (
                <div
                  key={`${tick.time}-${index}`}
                  className={`plan-timeline-tick is-${tick.edge}`}
                  style={{
                    left: `${x}px`
                  }}
                >
                  {tick.dateLabel && <span className="plan-timeline-tick-date">{tick.dateLabel}</span>}
                  <span className="plan-timeline-tick-time">{tick.label}</span>
                </div>
              )
            })}
          </div>

          {/*
           * Action ribbon.
           */}
          <div
            className="plan-timeline-track"
            onPointerDown={(pointerEvent: ReactPointerEvent<HTMLDivElement>) => {
              lastPointerType.current = pointerEvent.pointerType
            }}
          >
            {events.map((event) => {
              const startX = xForTime(event.start.getTime())

              const endX = xForTime(event.end.getTime())

              const eventWidth = Math.max(2, endX - startX)

              const blockLabel = getTimelineBlockLabel(event.action, eventWidth)

              const showRate = eventWidth >= 110

              const rate = getRelevantRate(event, currencyMinor)

              const isCurrent = currentEvent?.id === event.id

              const isActive = activeEvent?.id === event.id

              const rateEvent = event.rateEventType
                ? RATE_EVENT_DETAILS[event.rateEventType]
                : null

              return (
                <button
                  key={event.id}
                  type="button"
                  className={`plan-timeline-event ${eventWidth < 24 ? 'is-narrow ' : ''}timeline-action-${event.action} ${rateEvent ? `timeline-rate-event-${rateEvent.colour}` : ''} ${isCurrent ? 'is-current' : ''} ${isActive ? 'is-active' : ''}`}
                  style={{
                    left: `${startX}px`,

                    width: `${eventWidth}px`
                  }}
                  aria-label={
                    // The visible text first, so voice control can use it
                    `${blockLabel ? `${[blockLabel, showRate && rate].filter(Boolean).join(' ')}, ` : ''}${rateEvent ? `${rateEvent.label}, ` : ''}${getEventTitle(event)}, ` +
                    `${formatEventRange(event.start, event.end, plan.timezone)}`
                  }
                  aria-pressed={selectedEventId === event.id}
                  /*
                   * Only a mouse or pen hover, or keyboard focus, previews an action.
                   * A tap also fires hover and focus before its click; acting
                   * on them resized the detail panel, which moved the ribbon
                   * under the finger, so the click missed the tapped action
                   * and the panel fell back to the current one.
                   */
                  onPointerEnter={(pointerEvent) => {
                    if (pointerEvent.pointerType !== 'touch') {
                      setHoveredEventId(event.id)
                    }
                  }}
                  onPointerLeave={(pointerEvent) => {
                    if (pointerEvent.pointerType !== 'touch') {
                      setHoveredEventId(null)
                    }
                  }}
                  onFocus={(focusEvent) => {
                    if (focusEvent.currentTarget.matches(':focus-visible')) {
                      setHoveredEventId(event.id)
                    }
                  }}
                  onBlur={() => {
                    setHoveredEventId(null)
                  }}
                  onClick={(clickEvent) => {
                    // A finger may land on a wide neighbour of a short action; keyboard
                    // (detail 0) and mouse clicks select exactly what they hit.
                    const track = clickEvent.currentTarget.parentElement
                    const tapped =
                      lastPointerType.current !== 'mouse' && clickEvent.detail > 0 && track
                        ? pickTappedEvent(eventSpans, clickEvent.clientX - track.getBoundingClientRect().left)
                        : null
                    const id = tapped ?? event.id

                    setSelectedEventId((current) => (current === id ? null : id))
                  }}
                >
                  <span className="plan-timeline-event-main">
                    {getActionIcon(event.action)}

                    {blockLabel && <span>{blockLabel}</span>}
                  </span>

                  {' '}
                  {showRate && rate && <span className="plan-timeline-event-rate">{rate}</span>}
                </button>
              )
            })}
          </div>

          <div className="plan-timeline-soc-title">Predicted SOC</div>

          {/*
           * SOC graph shares exactly the same X scale
           * as the action ribbon above it.
           */}
          <svg
            className="plan-timeline-soc"
            width={timelineWidth}
            height={SOC_HEIGHT}
            viewBox={`0 0 ${timelineWidth} ${SOC_HEIGHT}`}
            role="img"
            aria-label="Predicted battery state of charge"
            onPointerMove={updateSocHover}
            // A completed tap places the readout; a swipe that scrolls the timeline ends in pointercancel instead.
            onClick={updateSocHover}
            onPointerCancel={() => setSocHover(null)}
            onPointerLeave={(pointerEvent) => {
              // A touch "leaves" as soon as the finger lifts: keep the tapped value on screen.
              if (pointerEvent.pointerType !== 'touch') {
                setSocHover(null)
              }
            }}
          >
            <defs>
              {/*
               * SOC colour follows the vertical battery level:
               *
               * The gradient stops follow the configured SOC boundaries.
               *
               * gradientUnits="userSpaceOnUse" is important because
               * it makes the colours correspond to the actual 0–100%
               * SOC scale rather than the bounding box of the path.
               */}
              <linearGradient
                id="plan-soc-gradient"
                gradientUnits="userSpaceOnUse"
                x1="0"
                x2="0"
                y1={SOC_BOTTOM}
                y2={SOC_TOP}
              >
                <stop offset="0%" stopColor="var(--color-battery-low)" />

                <stop offset={`${socBoundaries.low}%`} stopColor="var(--color-battery-low)" />

                <stop offset={`${socBoundaries.low}%`} stopColor="var(--color-battery-medium)" />

                <stop offset={`${socBoundaries.medium}%`} stopColor="var(--color-battery-medium)" />

                <stop offset={`${socBoundaries.medium}%`} stopColor="var(--color-battery-high)" />

                <stop offset="100%" stopColor="var(--color-battery-high)" />
              </linearGradient>
            </defs>

            {/*
             * Active event range.
             */}
            {activeEvent && (
              <rect
                x={xForTime(activeEvent.start.getTime())}
                y={SOC_TOP - 7}
                width={xForTime(activeEvent.end.getTime()) - xForTime(activeEvent.start.getTime())}
                height={SOC_BOTTOM - SOC_TOP + 14}
                className="plan-timeline-active-range"
              />
            )}

            {/*
             * SOC reference lines.
             */}
            {[0, 50, 100].map((level) => {
              const y = yForSoc(level)

              return (
                <g key={`soc-${level}`}>
                  <line
                    x1={PLOT_LEFT}
                    x2={timelineWidth - PLOT_RIGHT}
                    y1={y}
                    y2={y}
                    className="plan-timeline-soc-grid"
                  />

                  <text
                    x={PLOT_LEFT - 7}
                    y={y + 3}
                    textAnchor="end"
                    className="plan-timeline-soc-scale"
                  >
                    {level}%
                  </text>
                </g>
              )
            })}

            {/*
             * Vertical three-hour guide lines.
             */}
            {ticks.map((tick, index) => {
              const x = xForTime(tick.time)

              return (
                <line
                  key={`soc-tick-${tick.time}-${index}`}
                  x1={x}
                  x2={x}
                  y1={SOC_TOP}
                  y2={SOC_BOTTOM}
                  className="plan-timeline-time-grid"
                />
              )
            })}

            {/*
             * Target SOC lines appear only during
             * windows which actually have a target.
             */}
            {events.map((event) => {
              if (event.target === null) {
                return null
              }

              return (
                <line
                  key={`target-${event.id}`}
                  x1={xForTime(event.start.getTime())}
                  x2={xForTime(event.end.getTime())}
                  y1={yForSoc(event.target)}
                  y2={yForSoc(event.target)}
                  className={`plan-timeline-target timeline-target-${event.action}`}
                />
              )
            })}

            <path
              d={socPath}
              className="plan-timeline-soc-line"
              style={{
                stroke: 'url(#plan-soc-gradient)'
              }}
            />

            {/*
             * SOC boundary points.
             */}
            {boundaries.map((boundary, index) => {
              return (
                <circle
                  key={`boundary-${index}`}
                  cx={xForTime(boundary.time)}
                  cy={yForSoc(boundary.soc)}
                  r="3"
                  className="plan-timeline-soc-point"
                  style={{
                    stroke: getSocColour(boundary.soc, socBoundaries)
                  }}
                />
              )
            })}

            {/*
             * Numeric SOC labels are restricted to
             * meaningful action boundaries.
             */}
            {labelledBoundaries.map((boundary, index) => {
              const x = xForTime(boundary.time)

              const y = yForSoc(boundary.soc)

              const first = index === 0

              const last = index === labelledBoundaries.length - 1

              return (
                <text
                  key={`soc-label-${index}`}
                  x={x}
                  y={boundary.soc > 88 ? y + 14 : y - 7}
                  textAnchor={first ? 'start' : last ? 'end' : 'middle'}
                  style={{
                    fill: getSocColour(boundary.soc, socBoundaries)
                  }}
                  className="plan-timeline-soc-value"
                >
                  {Math.round(boundary.soc)}%
                </text>
              )
            })}

            {socHover && (
              <g className="plan-timeline-soc-hover" pointerEvents="none">
                <line x1={socHover.x} x2={socHover.x} y1={SOC_TOP} y2={SOC_BOTTOM} />
                <circle cx={socHover.x} cy={yForSoc(socHover.soc)} r="4" />
                <g transform={`translate(${clamp(socHover.x - 57, PLOT_LEFT, timelineWidth - PLOT_RIGHT - 114)} ${yForSoc(socHover.soc) < 48 ? yForSoc(socHover.soc) + 10 : yForSoc(socHover.soc) - 30})`}>
                  <rect width="114" height="22" rx="4" />
                  <text x="57" y="14" textAnchor="middle">
                    {formatPlanTime(socHover.time, plan.timezone, { weekday: 'short', hour: '2-digit', minute: '2-digit' })} · {socHover.soc.toFixed(1)}%
                  </text>
                </g>
              </g>
            )}

            <rect
              x={PLOT_LEFT}
              y={SOC_TOP - 8}
              width={plotWidth}
              height={SOC_BOTTOM - SOC_TOP + 16}
              className="plan-timeline-soc-hover-area"
            />
          </svg>

          {/*
           * One Now marker runs through both the action
           * ribbon and SOC graph.
           */}
          {nowX !== null && (
            <div
              className="plan-timeline-now"
              style={{
                left: `${nowX}px`
              }}
              aria-hidden="true"
            >
              <span>Now</span>
            </div>
          )}
        </div>
      </div>

      <p className="plan-timeline-hint">
        <span className="plan-timeline-hint-hover">Hover or focus an action for details. </span>
        <span className="plan-timeline-hint-touch">Tap an action to keep it selected, or tap the SOC chart to read its value.</span>
        <span> Use the arrows to step through the actions.</span>
      </p>
    </section>
  )
}
