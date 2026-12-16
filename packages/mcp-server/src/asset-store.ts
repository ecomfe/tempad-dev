import {
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readdirSync,
  statSync,
  renameSync
} from 'node:fs'
import { join } from 'node:path'

import type { AssetRecord } from './types'

import { getHashFromAssetFilename } from './asset-utils'
import { ASSET_DIR, ensureDir, ensureFile, log } from './shared'

const INDEX_FILENAME = 'assets.json'
const DEFAULT_INDEX_PATH = join(ASSET_DIR, INDEX_FILENAME)
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif'
}

export interface AssetStoreOptions {
  indexPath?: string
}

export interface AssetStore {
  list(): AssetRecord[]
  storedBytes(excludeHash?: string): number
  has(hash: string): boolean
  get(hash: string): AssetRecord | undefined
  upsert(
    input: Omit<AssetRecord, 'uploadedAt' | 'lastAccess'> &
      Partial<Pick<AssetRecord, 'uploadedAt' | 'lastAccess'>>
  ): AssetRecord
  touch(hash: string): AssetRecord | undefined
  remove(hash: string, opts?: { removeFile?: boolean }): void
  reconcile(): void
  flush(): void
}

function assetBytes(record?: AssetRecord): number {
  return record && Number.isFinite(record.size) && record.size > 0 ? record.size : 0
}

export function pruneExpiredAssets(
  store: AssetStore,
  ttlMs: number,
  pressure?: { preserveHash: string; bytesNeeded: number }
) {
  const now = Date.now()
  let checked = 0
  let removed = 0
  let reclaimed = 0
  for (const record of store.list()) {
    checked++
    const lastAccess = Number.isFinite(record.lastAccess) ? record.lastAccess : record.uploadedAt
    if (record.hash !== pressure?.preserveHash && lastAccess && now - lastAccess > ttlMs) {
      store.remove(record.hash)
      if (!store.has(record.hash)) {
        removed++
        reclaimed += assetBytes(record)
        if (pressure && reclaimed >= pressure.bytesNeeded) break
      }
    }
  }
  return { checked, removed }
}

function readIndex(indexPath: string): AssetRecord[] {
  if (!existsSync(indexPath)) return []
  try {
    const raw = readFileSync(indexPath, 'utf8').trim()
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as AssetRecord[]) : []
  } catch (error) {
    log.warn({ error, indexPath }, 'Failed to read asset catalog; starting fresh.')
    return []
  }
}

function writeIndex(indexPath: string, values: AssetRecord[]): void {
  const payload = JSON.stringify(values, null, 2)
  const temporary = `${indexPath}.tmp.${process.pid}`
  writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, indexPath)
}

export function createAssetStore(options: AssetStoreOptions = {}): AssetStore {
  ensureDir(ASSET_DIR)
  const indexPath = options.indexPath ?? DEFAULT_INDEX_PATH
  ensureFile(indexPath)
  const records = new Map<string, AssetRecord>()
  let totalBytes = 0
  let persistTimer: NodeJS.Timeout | null = null

  // Replace and delete through one path, including startup reconciliation.
  function replace(hash: string, record?: AssetRecord): void {
    totalBytes += assetBytes(record) - assetBytes(records.get(hash))
    if (record) records.set(hash, record)
    else records.delete(hash)
  }

  function storedBytes(excludeHash?: string): number {
    return totalBytes - (excludeHash ? assetBytes(records.get(excludeHash)) : 0)
  }

  function loadExisting(): void {
    const list = readIndex(indexPath)
    for (const record of list) {
      if (record?.hash && record?.filePath) {
        replace(record.hash, record)
      }
    }
  }

  function persist(): void {
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      try {
        writeIndex(indexPath, [...records.values()])
      } catch (error) {
        log.warn({ error, indexPath }, 'Could not persist asset catalog; retrying.')
        persist()
      }
    }, 5000)
    if (typeof persistTimer.unref === 'function') {
      persistTimer.unref()
    }
  }

  function flush(): void {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    writeIndex(indexPath, [...records.values()])
  }

  function list(): AssetRecord[] {
    return [...records.values()]
  }

  function has(hash: string): boolean {
    return records.has(hash)
  }

  function get(hash: string): AssetRecord | undefined {
    return records.get(hash)
  }

  function upsert(
    input: Omit<AssetRecord, 'uploadedAt' | 'lastAccess'> &
      Partial<Pick<AssetRecord, 'uploadedAt' | 'lastAccess'>>
  ): AssetRecord {
    const now = Date.now()
    const record: AssetRecord = {
      ...input,
      uploadedAt: input.uploadedAt ?? now,
      lastAccess: input.lastAccess ?? now
    }
    replace(record.hash, record)
    persist()
    return record
  }

  function touch(hash: string): AssetRecord | undefined {
    const existing = records.get(hash)
    if (!existing) return undefined
    existing.lastAccess = Date.now()
    persist()
    return existing
  }

  function remove(hash: string, { removeFile = true } = {}): void {
    const record = records.get(hash)
    if (!record) return

    if (removeFile) {
      try {
        rmSync(record.filePath, { force: true })
      } catch (error) {
        log.warn({ hash, error }, 'Failed to remove asset file on delete.')
        return
      }
    }
    replace(hash)
    persist()
  }

  function reconcile(): void {
    let changed = false
    for (const [hash, record] of records) {
      if (!existsSync(record.filePath)) {
        replace(hash)
        changed = true
      }
    }

    try {
      const files = readdirSync(ASSET_DIR)
      const now = Date.now()
      for (const file of files) {
        if (file === INDEX_FILENAME) continue

        // Cleanup stale tmp files (> 1 hour)
        if (file.includes('.tmp.')) {
          try {
            const filePath = join(ASSET_DIR, file)
            const stat = statSync(filePath)
            if (now - stat.mtimeMs > 3600 * 1000) {
              rmSync(filePath, { force: true })
              log.info({ file }, 'Cleaned up stale temp file.')
            }
          } catch (e) {
            // Ignore errors during cleanup
            log.debug({ error: e, file }, 'Failed to cleanup stale temp file.')
          }
          continue
        }

        const hash = getHashFromAssetFilename(file)
        if (!hash) continue

        if (!records.has(hash)) {
          const filePath = join(ASSET_DIR, file)
          try {
            const stat = statSync(filePath)
            replace(hash, {
              hash,
              filePath,
              mimeType:
                IMAGE_MIME_TYPES[file.split('.').at(-1) ?? ''] ?? 'application/octet-stream',
              size: stat.size,
              uploadedAt: stat.birthtimeMs,
              lastAccess: stat.atimeMs
            })
            changed = true
            log.info({ hash }, 'Recovered orphan asset file.')
          } catch (e) {
            log.warn({ error: e, file }, 'Failed to stat orphan file.')
          }
        }
      }
    } catch (error) {
      log.warn({ error }, 'Failed to scan asset directory for orphans.')
    }

    if (changed) flush()
  }

  loadExisting()
  reconcile()

  return {
    list,
    storedBytes,
    has,
    get,
    upsert,
    touch,
    remove,
    reconcile,
    flush
  }
}
