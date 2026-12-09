// Boolean localStorage preferences shared by the dashboard's collapsible
// cards. Encoding is '1'/'0'; a missing key yields the caller's default, and
// a throwing localStorage (private mode, quota) falls back to it as well.

export function readBoolPref(key: string, defaultValue = true): boolean {
  try {
    const stored = localStorage.getItem(key)
    return stored === null ? defaultValue : stored === '1'
  } catch {
    return defaultValue
  }
}

export function writeBoolPref(key: string, value: boolean): void {
  try { localStorage.setItem(key, value ? '1' : '0') } catch { /* ignore */ }
}
