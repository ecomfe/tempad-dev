// A tab with one review keeps the original single-record format.
export function readTabRecords(key: string): Record<string, unknown>[] {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]')
    const records: unknown[] = Array.isArray(value) ? value : [value]
    return records.filter(
      (record): record is Record<string, unknown> =>
        !!record && typeof record === 'object' && !Array.isArray(record)
    )
  } catch {
    return []
  }
}

export function saveTabRecords(key: string, records: unknown[]) {
  try {
    if (!records.length) window.sessionStorage.removeItem(key)
    else
      window.sessionStorage.setItem(
        key,
        JSON.stringify(records.length === 1 ? records[0] : records)
      )
  } catch {
    // Storage is best effort. Live controls still work without it.
  }
}
