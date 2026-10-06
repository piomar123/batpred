# Export Energy Budget — Design

Date: 2026-10-03. Status: agreed with the requesting user; local patch first, upstream PR later.
Builds on the (not yet upstream) net-settlement patch, `metric_net_settlement_window_minutes`.

## Purpose

Some prosumer regimes only let a household sell energy its own PV produced. In Poland, Energy
Law art. 3 pt 13a excludes "electricity purchased for the purpose of storing it" from end use,
and the Ministry of Energy (July 2026) calls buying cheap, storing and reselling price arbitrage,
a licensed trading activity. A prosumer may sell PV surplus, including PV stored in a battery and
sold later at a better price. Similar ideas exist elsewhere as payment-eligibility rules rather
than prohibitions: Germany's draft MiSpeL determination (origin accounting from quarter-hour
metering, or a flat 500 kWh/kWp/year allowance for PV up to 30 kWp) and the UK SEG's
"green/brown export" guidance.

Predbat today will happily charge from the grid at a cheap rate and force-export the battery at
a higher one. This design adds an **opt-in energy budget on battery-to-grid export**, enforced
inside the prediction engine so the optimiser only plans exports that fit it.

This is a planning constraint, not legal advice. The docs must say so.

## Modes

`export_budget_mode: off | pv_origin | pv_equivalent` (`apps.yaml`, default `off`).

Both modes only limit **battery-to-grid export**. Direct PV surplus export, grid charging for own
use and everything else are untouched. PV is the PV the engine (forecast) or `pv_today` (history)
reports; export is the energy reaching the meter per step, gross, not hourly-netted (car bypass
export excluded, consistent with net settlement).

### `off`

Upstream behaviour. The new code paths are not executed; results are bit-for-bit identical.

### `pv_origin` — the battery may only sell stored PV (recommended)

Stored energy is tracked as two parts that always sum to SoC: a **PV part** and a **grid part**.

- **Charge:** counts as PV up to the PV produced in that step, the remainder is grid. (In ECO mode
  the battery only charges from PV surplus, so this only matters in grid-charge windows with sun.
  It deliberately allocates PV to the battery first and grid to the house.)
- **Discharge:** battery output up to the whole on-site load (house, car, iBoost) counts as house
  use, even while PV covers the load and is exported, and is taken from the grid part first, then
  the PV part. Only output beyond the load is export, taken from the PV part only.
- **Cap:** during a forced export, battery export AC ≤ PV part (after the house draw) converted
  through the discharge and inverter losses.

### Which battery output counts as house use (changed 2026-10-06)

Until 2026-10-05 `pv_origin` counted PV as covering the load first: only `load − PV` of the
battery's output was house use and anything more was export. A battery holding grid energy could
not run the house while PV was exported (case B). Yet the same rule allowed importing for the house
while stored PV waited for a better price (case A). Both cases have the same flows with the timing
swapped: every grid kWh is used on site and every exported kWh is PV. A rule of "only PV energy may
be sold" (e.g. a prosumer contract that forbids selling energy from other sources) allows both, and
the asymmetry was hard to explain.

`pv_origin` now counts battery output up to the whole load as house use, from the grid part first.
The stricter variant was briefly a separate mode (`pv_origin_house_first` was the new rule's name
for a day) and was then dropped: no known rule requires it and it was worth ~6 zł/year less. One
helper, `export_budget_house_from_battery`, decides the house share for the engine, the history
replay and the kernel (parity 1030). `pv_equivalent` keeps counting PV as covering the load first;
it only limits total export, so the split does not change what it allows.

### `pv_equivalent` — export may equal PV produced, up to the battery size

A single bucket `B` (kWh), no origin tracking:

- Every step: `B = min(B + PV_step − export_step, cap)`, floor 0. `cap` is
  `export_budget_cap_kwh`, default `soc_max`.
- **Cap:** during a forced export, total export this step ≤ `B + PV_step`.
- There is no reset; the cap keeps the bucket from accumulating over several sunny days.
- This can export grid-charged energy while the bucket has credit. It is the energy-equivalence
  reading; the docs present it as the less strict option.

### Dropped: `surplus_only`

"Only sell what the house will never need before PV refills the battery" needs a look-ahead over
the whole plan, is stricter than any source requires, and halves the value (see Evaluation).

## Engine behaviour (both engines, every step)

Implemented in `prediction.py` and mirrored in `prediction_kernel.cpp`, the same way as net
settlement. The state (`B`, or the PV/grid parts) is carried through the step loop.

- **Where the cap applies:** only in the forced-export branch
  (`export_window_active and export_mode_now == EXPORT_MODE_TARGET`), after the existing
  `export_limit` and `inverter_limit` adjustments. It can only *reduce* `battery_draw`, so it
  cannot break those limits. When the budget is exhausted mid-window the battery keeps covering
  the house; only export beyond the budget stops.
- **Everywhere else** the battery never exports, so other branches only update the state.
- **Not affected:** carbon, all kWh totals, net settlement, `metric_keep`.
- **Control follows without `execute.py` changes, with one clip floor:** the inverter force
  exports at full power down to the commanded target while the battery also covers the house, so
  the usual clip target (lowest simulated SoC minus a 10 minute margin) could sell more than the
  budget. With the mode on, the pre-clip prediction is a saving (Python) run that records the
  exportable stored energy at the start of each step, and `clip_export_slots` never commands a
  target window below "SoC at window start − exportable budget", rounded up to a whole percent.
  `prune_dead_plan_slots` drops windows that achieve nothing. Every 5-minute replan starts from
  the measured state, so if PV under-delivers the export stops by itself. (Added after the
  2026-10-03 snapshot replay showed a capped window still commanded down to 18%.)
- **Measured floor every cycle:** a kept plan (`metric_min_improvement_plan`) or a cycle without a
  recompute keeps targets clipped from an earlier forecast. `calculate_plan` therefore raises the
  target of every export window running now, or starting before the next cycle, to at least
  "measured `soc_kw` − exportable now" (from the seed) before the final simulations and
  `execute_plan`. (Added after the whole-branch review.)
- **Manual forced exports are capped too.** A compliance guard should not have a quiet bypass.
  The log notes when a manual export window was capped; switching the mode to `off` is the
  explicit override.

## Measured starting point (seed)

Recomputed every cycle from history Predbat already loads (`pv_today`, `export_today`,
`import_today`, raw `load_today`); nothing is persisted, so restarts, upgrades and mode changes
need no migration.

- A pure function replays the last **7 days** (or what exists) of 5-minute steps through the same
  rules and returns the seed for "now", passed to the prediction like `net_settlement_seed`.
- **`pv_equivalent`:** `B` from PV and export history, starting at 0.
- **`pv_origin`:** per step, battery flow = the measured change of stored energy from 7 days of
  the inverters' `soc_percent` (or `soc_kw`) history, summed across inverters. Charge and discharge
  are labelled as in the engine; battery output the house and the export meter don't explain
  (losses, BMS resync) comes off the PV part first. The replay starts with the stored energy at the
  start of the window counted as grid. Without SoC history (`Warn:`) the flow is estimated as
  PV + import − export − load, which reads conversion losses as PV charge (seen in real data:
  +1.3 to +3.6 kWh/day), so that path is only a fallback. Only the resulting **PV share** is kept and applied to the current `soc_kw`
  (`pv_part = share × soc_kw`), so modelling error cannot drift the parts away from real SoC.
- **No usable history:** `pv_origin` assumes all grid (no battery export until PV charges it),
  `pv_equivalent` starts at 0. Both log a `Warn:`.
- **Other `run_prediction` callers:** keep the seed where the simulation starts from the current
  battery state (plan, `compare.py`, `marginal.py`); fall back to the no-history default where it
  starts from a synthetic or historical state (`annual.py`, the yesterday simulation in
  `output.py`).

## Visibility

- Sensor `predbat.export_budget`: state = kWh the battery may export now (PV part or `B`).
  Attributes: `mode`, `cap`, `pv_part_kwh` / `grid_part_kwh` (`pv_origin`),
  `planned_battery_export_kwh`, and `noncompliant_export_kwh` — battery export in the replay
  window that exceeded the budget (forecast misses, inverter behaviour, exports made outside
  Predbat).
- One log line per cycle, like net settlement's.

## Config

| Key | Values | Default | Notes |
|---|---|---|---|
| `export_budget_mode` | `off`, `pv_origin`, `pv_equivalent` | `off` | Invalid → `Warn:` and off |
| `export_budget_cap_kwh` | kWh > 0 | `soc_max` | `pv_equivalent` only |

Both keys go into `APPS_SCHEMA`. The replay length is fixed at 7 days.

## Interactions

- `set_export_freeze_only`: no forced exports, so no effect.
- `inverter_can_charge_during_export`: PV charging inside an export window adds to the PV part.
- pv10/pv90 scenarios: each runs with its own PV, so the pessimistic scenario sees a smaller
  budget and the chosen plan is more robust.
- Net settlement: independent.
- Python fast mode (step > 5 minutes, kernel unavailable): each step treated as a whole, the same
  limitation net settlement documents.

## Testing

In `tests/test_kernel_parity.py`, wired into `run_edge_case_tests` so `verify_kernel_binary.py`
runs them, plus a unit test file for the seed replay.

- **Hand-computed expectations** on a pinned, lossless battery, written independently of the
  implementation, for both modes:
  - sunny day then an evening export that hits the cap;
  - night grid charge then an evening export (`pv_origin` refuses, `pv_equivalent` allows within
    `B`);
  - budget exhausted mid-window, battery still covering the house;
  - a manual export window capped.
- **Seed replay:** synthetic histories (sunny day, grid-charge night, export made outside
  Predbat → `noncompliant_export_kwh`, no history).
- **Python/C++ parity:** both modes under nominal/pv10/pv90, seeded and unseeded, with net
  settlement on and off; modes added to the random sweep from their own generator so existing
  seeded scenarios are unchanged.
- **Off = unchanged:** 450 seeded random scenarios through the base and the patched tree with the
  mode off give identical result tuples (Python engine, `save="best"`, kernel).
- **Mutation check:** disabling the cap or ignoring the seed must fail the new tests.
- Full `./run_all`.
- **Real-world check (local only, not committed):** debug snapshots captured on 2026-10-03, a
  cheap-import Saturday where the live plan charged from the grid 21:00–22:00 and exported again
  23:15–00:00. Replayed with `pv_origin`, the 20:00–21:00 export of the day's PV must stay and the
  23:15 export of grid-charged energy must shrink to what the PV part allows.

## Evaluation (why these modes)

Perfect-foresight replay of one year (2025-09-20 → 2026-09-20) for a 9.6 kWp east-west household
with a 7.1 kWh battery: real hourly PV and load, G12w import rates, export at hourly RCE × 1.23
(negative = 0), hourly net settlement, 7 gr/kWh cycle cost. Net electricity cost per year:

| Rule | Cost | Saving vs no battery export | Grid-origin energy exported |
|---|---|---|---|
| No battery export | 3,092 zł | – | 0 |
| `surplus_only` (approx.) | ~2,868 zł | 224 zł | ~0 |
| `pv_origin` | 2,621 zł | 471 zł | 0 |
| `pv_equivalent` | 2,577 zł | 515 zł | 159 kWh |
| Unrestricted | 2,547 zł | 545 zł | 274 kWh |
| *Actual, manual export slots* | *3,429 zł* | | |

Re-run 2026-10-05 for the house-use change (hourly MILP with HiGHS, scripts in
`home-assistant-raspberry4/predbat/eval/`; battery 7.1 kWh with a 12% reserve, 3.4 kW, Predbat's
loss settings; two meter-counter glitch hours removed, which had added ~320 zł of phantom export to
the actual cost, so absolute figures differ from the table above):

| Rule | Cost | Saving vs no battery export | Battery export |
|---|---|---|---|
| No battery export | 3,165 zł | – | 0 |
| `pv_origin`, PV covers the load first (before 2026-10-06) | 2,748 zł | 416 zł | 1,024 kWh |
| `pv_origin`, battery may run the house (current) | 2,742 zł | 423 zł | 1,037 kWh |
| `pv_equivalent` | 2,718 zł | 447 zł | 1,182 kWh |
| Unrestricted | 2,696 zł | 469 zł | 1,397 kWh |
| *Actual (meter, glitches removed)* | *3,804 zł* | | |

Running the house from stored grid energy while PV is exported is worth ~6 zł/year here: it applies
to ~53 kWh/year, in hours with sun, a good export price and grid energy in the battery.

At this battery size and cycle cost the legal choice is worth ~40 zł/year; better planning is
worth ~800 zł/year. Without a cycle cost, unrestricted arbitrage beats `pv_origin` by ~100 zł but
exports 825 kWh of grid energy, more than its wear at 7 gr/kWh.

The yearly figure hides a trend (re-checked 2026-10-06, `weekly_gap.py`). The rule's 46 zł/year cost
against unrestricted arbitrage was ~1 zł/week for most of the year and 2-8 zł/week from late August
2026, when evening RCE peaks rose (break-even ~0.86 zł/kWh was beaten 1-3 h/day for most of the
year, 6.5-11.5 h/day from August). The week to 2026-10-06 on the Pi cost 6.5 zł (perfect foresight,
63 kWh of grid energy the unrestricted plan would have sold at ~0.10 zł/kWh net of losses and
wear). If those spreads persist, the rule costs ~200-350 zł/year rather than ~50.

## Kernel and deployment

- `PkContext` gains the mode, cap and seed fields at the end; kernel ABI and parity revision
  bump (local numbering: ABI 1009 → 1010, parity 1017 → 1019; 1018 was never deployed).
- Local: new `predbat/patches/` entry in `home-assistant-raspberry4` with the same
  build/verify/rollback steps as net settlement; aarch64 kernel rebuilt on the Pi; enabled with
  `pv_origin`.
- Docs: new "Export energy budget" section in `docs/energy-rates.md` next to net settlement.
- Upstream: offered after the net-settlement PR, rebased onto `origin/main`.

## Non-goals

- Proportional (mixed-pool) allocation of the PV and grid parts.
- Annual or per-kWp export caps (e.g. a contract's yearly export limit).
- Any enforcement in `execute.py` or the inverter controller beyond what the plan produces.
