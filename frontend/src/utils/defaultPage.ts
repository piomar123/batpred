/** Return the page represented by an internal navigation link. */
export function pageFromLink(href: string): string | null {
  if (!href.startsWith('./')) return null
  const [path, query] = href.slice(2).split('?')
  return new URLSearchParams(query).get('page') ?? (path || null)
}

/** Explicit links take precedence over the validated browser preference. */
export function resolveCurrentPage(pathname: string, search: string, preferred: string, allowed: readonly string[]): string {
  const pathPage = pathname.replace(/\/+$/, '').split('/').pop()
  const fallback = allowed.includes(preferred) ? preferred : 'dash'
  return pathPage === 'plugin' ? 'plugin' : new URLSearchParams(search).get('page') ?? (pathPage === 'ui' || !pathPage ? fallback : pathPage)
}

/** Scope the default-page preference to one Predbat installation. */
export function defaultPageStorageKey(pathname: string): string {
  const prefix = pathname.match(/^(.*\/)ui(?:\/|$)/)?.[1] ?? '/'
  return `predbat-default-page:${prefix}`
}

/** Default-page choice that reopens the page this browser opened last. */
export const LAST_PAGE = 'last'

/** Scope the last opened page to one Predbat installation, like the default-page preference. */
export function lastPageStorageKey(pathname: string): string {
  return defaultPageStorageKey(pathname).replace(/^predbat-default-page:/, 'predbat-last-page:')
}

/** The page a bare UI address opens: the chosen page, or with "last" the last page opened if it is still a known page. */
export function resolveStartPage(preferred: string, lastPage: string | null, allowed: readonly string[]): string {
  if (preferred !== LAST_PAGE) return preferred
  return lastPage !== null && allowed.includes(lastPage) ? lastPage : 'dash'
}

/** The Default page choices: "Last opened page" first (the default), then every fixed page. */
export function withLastPageOption<T extends { value: string; label: string }>(options: readonly T[]): { value: string; label: string }[] {
  return [{ value: LAST_PAGE, label: 'Last opened page' }, ...options]
}

/** Pages worth reopening: known pages, except UI Settings, where a visit is usually a one-off change. */
export function shouldRememberPage(page: string, allowed: readonly string[]): boolean {
  return page !== 'theme' && allowed.includes(page)
}
