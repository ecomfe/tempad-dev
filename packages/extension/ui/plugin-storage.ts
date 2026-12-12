export interface PluginData {
  name: string
  code: string
  integrity?: string
  resolvedUrl?: string
  source: string
}

export const PLUGIN_STORAGE_KEY = 'tempad-dev-plugins'
const PREFERENCE_STORAGE_KEY = 'tempad-dev'

type PluginRecord = Record<string, PluginData>

export class CorruptPluginStorageError extends Error {
  constructor() {
    super('Stored plugin data is invalid.')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRecord(value: string | null): Record<string, unknown> {
  if (value === null) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    if (isRecord(parsed)) return parsed
  } catch {
    // Preserve the invalid record until the user explicitly resets it.
  }
  throw new CorruptPluginStorageError()
}

function isPlugin(source: string, plugin: unknown): plugin is PluginData {
  return (
    isRecord(plugin) &&
    plugin.source === source &&
    typeof plugin.name === 'string' &&
    typeof plugin.code === 'string' &&
    (plugin.integrity === undefined || typeof plugin.integrity === 'string') &&
    (plugin.resolvedUrl === undefined || typeof plugin.resolvedUrl === 'string')
  )
}

export function createPluginStorage(storage: Storage, locks: LockManager) {
  function removeLegacyBackup() {
    try {
      const preferences = parseRecord(storage.getItem(PREFERENCE_STORAGE_KEY))
      if (!Object.hasOwn(preferences, 'plugins')) return
      delete preferences.plugins
      storage.setItem(PREFERENCE_STORAGE_KEY, JSON.stringify(preferences))
    } catch {
      // The canonical record is already durable. Retaining its backup is safe;
      // a failed cleanup must not report the committed plugin edit as failed.
    }
  }

  // Writes must use the entire stored object, including entries this version
  // cannot load. Only an explicit edit of the same source can replace one.
  function readRecord() {
    const stored = storage.getItem(PLUGIN_STORAGE_KEY)
    if (stored !== null) return { plugins: parseRecord(stored), legacy: false }
    const preferences = parseRecord(storage.getItem(PREFERENCE_STORAGE_KEY))
    if (Object.hasOwn(preferences, 'plugins')) {
      if (!isRecord(preferences.plugins)) throw new CorruptPluginStorageError()
      return { plugins: preferences.plugins, legacy: true }
    }
    return { plugins: {}, legacy: false }
  }

  function read() {
    const { plugins: stored, legacy } = readRecord()
    const plugins: PluginRecord = Object.create(null)
    for (const [source, plugin] of Object.entries(stored)) {
      if (isPlugin(source, plugin)) plugins[source] = plugin
    }
    return { plugins, legacy }
  }

  async function migrate() {
    return locks.request(PLUGIN_STORAGE_KEY, () => {
      const current = readRecord()
      if (current.legacy) storage.setItem(PLUGIN_STORAGE_KEY, JSON.stringify(current.plugins))
      if (storage.getItem(PLUGIN_STORAGE_KEY) !== null) removeLegacyBackup()
    })
  }

  async function save(source: string, plugin: PluginData | null) {
    if (plugin !== null && !isPlugin(source, plugin)) throw new TypeError('Invalid plugin data.')
    // A fresh read alone is not atomic across renderer processes. Serialize the
    // complete mutation, including legacy migration, with the origin's Web Lock.
    return locks.request(PLUGIN_STORAGE_KEY, () => {
      const current = readRecord()
      const next = plugin ? { ...current.plugins, [source]: plugin } : current.plugins
      if (!plugin) delete next[source]
      try {
        storage.setItem(PLUGIN_STORAGE_KEY, JSON.stringify(next))
      } catch (error) {
        if (plugin || !current.legacy) throw error
        // A shrinking legacy record can free quota without duplicating its code.
        const preferences = parseRecord(storage.getItem(PREFERENCE_STORAGE_KEY))
        storage.setItem(PREFERENCE_STORAGE_KEY, JSON.stringify({ ...preferences, plugins: next }))
        return
      }
      removeLegacyBackup()
    })
  }

  async function resetCorruptRecord() {
    return locks.request(PLUGIN_STORAGE_KEY, () => {
      try {
        readRecord()
        // Another tab may have recovered the record while this action was queued.
        return false
      } catch (error) {
        if (!(error instanceof CorruptPluginStorageError)) throw error
      }
      storage.setItem(PLUGIN_STORAGE_KEY, '{}')
      removeLegacyBackup()
      return true
    })
  }

  return { read, migrate, save, resetCorruptRecord }
}
