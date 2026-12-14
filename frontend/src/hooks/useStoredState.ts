import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'

type StoredValue = number | string

export function resolveStoredValue<T extends StoredValue>(stored: string | null, fallback: T, allowed: readonly T[]): T {
  return allowed.find((value) => String(value) === stored) ?? fallback
}

type StoredStateOptions = {
  /**
   * When false, a fallback in use because nothing valid is stored is not
   * written back, so a later change of the default still reaches browsers
   * that never chose a value themselves. Defaults to true.
   */
  persistFallback?: boolean
}

/** Keep a validated chart preference in local storage. */
export function useStoredState<T extends StoredValue>(key: string, fallback: T, allowed: readonly T[], { persistFallback = true }: StoredStateOptions = {}): [T, Dispatch<SetStateAction<T>>] {
  const [initial] = useState(() => {
    try {
      const stored = localStorage.getItem(key)

      return { value: resolveStoredValue(stored, fallback, allowed), fromFallback: !allowed.some((option) => String(option) === stored) }
    } catch {
      return { value: fallback, fromFallback: true }
    }
  })
  const [value, setValue] = useState<T>(initial.value)
  const usingFallback = useRef(initial.fromFallback)

  useEffect(() => {
    if (!persistFallback && usingFallback.current) {
      // Store only the user's own choice: skip the fallback until the value first changes.
      if (value === fallback) {
        return
      }

      usingFallback.current = false
    }

    try {
      localStorage.setItem(key, String(value))
    } catch {
      // Browsers may disable storage; the in-memory preference still works.
    }
  }, [key, value, fallback, persistFallback])

  return [value, setValue]
}
