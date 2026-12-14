/**
 * How a plan rate was obtained, from the rate's adjust type in the plan JSON
 * (import_rate_adjust_type / export_rate_adjust_type).
 *
 * A rate with no adjust type is the tariff's published price and gets no marker.
 * Estimated rates are not published yet; adjusted rates were changed by the user's configuration.
 * Saving-session rates ("saving") are shown as energy events elsewhere, so they get no marker here.
 */
export type RateSourceKind = 'estimated' | 'adjusted'

export type RateSource = {
  kind: RateSourceKind
  /** Text marker shown after the rate; null when the cell shows an icon or the manual dot instead. */
  marker: string | null
  label: string
  description: string
}

const RATE_SOURCES: Record<string, RateSource> = {
  copy: {
    kind: 'estimated',
    marker: '?',
    label: 'Estimated rate',
    description: 'Not published yet: copied from the same time the day before.'
  },
  offset: {
    kind: 'estimated',
    marker: '?',
    label: 'Estimated rate with offset',
    description: 'Not published yet: copied from the same time the day before, plus the future rate offset.'
  },
  future: {
    kind: 'estimated',
    marker: null,
    label: 'Predicted rate',
    description: 'Predicted rate: Predbat is using Nord Pool data until the tariff publishes this period’s rate.'
  },
  user: {
    kind: 'adjusted',
    marker: '=',
    label: 'Rate override',
    description: 'Replaced by a rate override from the configuration.'
  },
  increment: {
    kind: 'adjusted',
    marker: '±',
    label: 'Rate increment',
    description: 'The tariff rate plus an increment from a rate override in the configuration.'
  },
  manual: {
    kind: 'adjusted',
    marker: null,
    label: 'Manual rate override',
    description: 'A manually set rate.'
  }
}

const UNKNOWN_SOURCE: RateSource = {
  kind: 'estimated',
  marker: '?',
  label: 'Adjusted rate',
  description: 'Not the tariff’s published rate.'
}

/** Return how a rate was obtained, or null for a published tariff rate (or a saving-session rate). */
export function getRateSource(adjustType?: string | null): RateSource | null {
  if (!adjustType || adjustType === 'saving') {
    return null
  }

  return RATE_SOURCES[adjustType] ?? UNKNOWN_SOURCE
}
