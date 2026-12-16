import { MCP_ASSET_TTL_MS, MCP_MAX_ASSET_BYTES, TEMPAD_MCP_ERROR_CODES } from '@tempad-dev/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/utils/log', () => ({
  logger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

import {
  downloadAsset,
  ensureAssetUploaded,
  setAssetConnection,
  setAssetDownloader,
  setAssetUploader
} from '@/mcp/assets'
import { bytesToBase64, sha256Hex } from '@/mcp/encoding'
import { logger } from '@/utils/log'

const DIGEST_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, index) => index))
const DIGEST_HEX = Array.from(DIGEST_BYTES)
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('')
const EXPECTED_HASH = DIGEST_HEX

function mockCryptoDigest() {
  vi.stubGlobal('crypto', {
    subtle: {
      digest: vi.fn(async () => DIGEST_BYTES.buffer.slice(0))
    }
  } as unknown as Crypto)
}

beforeEach(() => {
  setAssetConnection('http://127.0.0.1:9000/fixture')
})

afterEach(() => {
  setAssetConnection(null)
  setAssetDownloader(null)
  setAssetUploader(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('mcp/assets', () => {
  it('downloads, verifies, and caches content-addressed assets', async () => {
    mockCryptoDigest()
    const downloader = vi.fn().mockResolvedValue({
      base64: 'AQID',
      mimeType: 'image/png',
      size: 3
    })
    setAssetDownloader(downloader)

    const first = await downloadAsset(EXPECTED_HASH)
    const second = await downloadAsset(EXPECTED_HASH)

    expect(downloader).toHaveBeenCalledTimes(1)
    expect(first).toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png'
    })
    expect(second).toBe(first)
  })

  it('accepts legacy short hashes for cached downloads during migration', async () => {
    mockCryptoDigest()
    const downloader = vi.fn().mockResolvedValue({
      base64: 'AQID',
      mimeType: 'image/png',
      size: 3
    })
    setAssetDownloader(downloader)

    await expect(downloadAsset(EXPECTED_HASH.slice(0, 8))).resolves.toMatchObject({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png'
    })
  })

  it('evicts the least recently used bytes while keeping pending transfers joinable', async () => {
    const pending = Promise.withResolvers<{ base64: string; mimeType: string; size: number }>()
    const hash = await sha256Hex(Uint8Array.of(1))
    const bytes = new Uint8Array(MCP_MAX_ASSET_BYTES)
    const downloader = vi.fn(async (key: string) => {
      if (key === hash) return pending.promise
      return { base64: bytesToBase64(bytes), mimeType: 'image/png', size: bytes.length }
    })
    setAssetDownloader(downloader)
    const joined = downloadAsset(hash)
    const keys = []
    for (let index = 0; index < 5; index++) {
      bytes[0] = index
      keys.push(await sha256Hex(bytes))
      if (index === 4) await downloadAsset(keys[0]!)
      await downloadAsset(keys[index]!)
    }
    expect(downloadAsset(hash)).toBe(joined)
    pending.resolve({ base64: 'AQ==', mimeType: 'image/png', size: 1 })
    await downloadAsset(keys[0]!)
    expect(downloader).toHaveBeenCalledTimes(6)
    bytes[0] = 1
    await downloadAsset(keys[1]!)
    expect(downloader).toHaveBeenCalledTimes(7)
    await joined
  })

  it('also bounds the number of tiny downloads and upload receipts', async () => {
    const upload = vi.fn().mockResolvedValue(undefined)
    setAssetUploader(upload)
    const payloads = new Map<string, Uint8Array>()
    const downloader = vi.fn(async (hash: string) => ({
      base64: bytesToBase64(payloads.get(hash)!),
      mimeType: 'image/png',
      size: 2
    }))
    setAssetDownloader(downloader)
    for (let index = 0; index <= 1024; index++) {
      const bytes = Uint8Array.of(index >> 8, index)
      const { hash } = await ensureAssetUploaded(bytes, 'image/png')
      if (index <= 256) {
        payloads.set(hash, bytes)
        await downloadAsset(hash)
      }
    }
    const { hash } = await ensureAssetUploaded(Uint8Array.of(0, 0), 'image/png')
    await downloadAsset(hash)
    expect(upload).toHaveBeenCalledTimes(1026)
    expect(downloader).toHaveBeenCalledTimes(258)
  })

  it('rejects unavailable or invalid downloads without caching failures', async () => {
    await expect(downloadAsset(EXPECTED_HASH)).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
    })

    mockCryptoDigest()
    const downloader = vi.fn().mockResolvedValue({
      base64: 'AQID',
      mimeType: 'image/png',
      size: 4
    })
    setAssetDownloader(downloader)
    await expect(downloadAsset(EXPECTED_HASH)).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_HASH_MISMATCH
    })
    await expect(downloadAsset(EXPECTED_HASH)).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_HASH_MISMATCH
    })
    expect(downloader).toHaveBeenCalledTimes(2)
  })

  it('rejects oversized assets before hashing or uploading', async () => {
    const digest = vi.fn()
    vi.stubGlobal('crypto', { subtle: { digest } })
    const uploadMock = vi.fn()
    setAssetUploader(uploadMock)
    setAssetConnection('http://assets.local')

    await expect(
      ensureAssetUploaded(new Uint8Array(MCP_MAX_ASSET_BYTES + 1), 'image/png')
    ).rejects.toThrow('Asset is too large to upload')

    expect(digest).not.toHaveBeenCalled()
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it('throws when crypto digest is unavailable in current runtime', async () => {
    vi.stubGlobal('crypto', {} as Crypto)
    setAssetConnection('http://assets.local')

    await expect(ensureAssetUploaded(new Uint8Array([1, 2, 3]), 'image/png')).rejects.toThrow(
      'crypto.subtle.digest is unavailable in this environment.'
    )
  })

  it('throws a coded error when asset server URL is missing', async () => {
    mockCryptoDigest()
    setAssetConnection(null)

    await expect(ensureAssetUploaded(new Uint8Array([1, 2, 3]), 'image/png')).rejects.toMatchObject(
      {
        code: TEMPAD_MCP_ERROR_CODES.ASSET_SERVER_NOT_CONFIGURED,
        message: expect.stringContaining('Asset server URL is not configured')
      }
    )
  })

  it('throws a coded error when the bridge uploader is unavailable', async () => {
    mockCryptoDigest()
    setAssetConnection('http://assets.local')

    await expect(ensureAssetUploaded(new Uint8Array([1, 2, 3]), 'image/png')).rejects.toMatchObject(
      {
        code: TEMPAD_MCP_ERROR_CODES.TRANSPORT_NOT_CONNECTED,
        message: 'MCP asset upload bridge is not connected.'
      }
    )
  })

  it('uploads assets once and reuses completed uploads from cache', async () => {
    mockCryptoDigest()
    const uploadMock = vi.fn().mockResolvedValue(undefined)
    setAssetUploader(uploadMock)
    const assetServerUrl = 'http://127.0.0.1:6221/private-upload-capability'
    setAssetConnection(assetServerUrl)

    const bytes = new Uint8Array([10, 20, 30, 40])

    const first = await ensureAssetUploaded(bytes, 'image/png', {
      width: 300,
      height: 200,
      themeable: true
    })
    const second = await ensureAssetUploaded(bytes, 'image/png', {
      width: 300,
      height: 200,
      themeable: true
    })

    expect(uploadMock).toHaveBeenCalledTimes(1)
    expect(uploadMock).toHaveBeenCalledWith({
      bytes,
      hash: EXPECTED_HASH,
      metadata: {
        height: 200,
        themeable: true,
        width: 300
      },
      mimeType: 'image/png'
    })

    expect(first).toEqual({
      hash: EXPECTED_HASH,
      mimeType: 'image/png',
      size: bytes.byteLength,
      url: `${assetServerUrl}/assets/${EXPECTED_HASH}`,
      width: 300,
      height: 200,
      themeable: true
    })
    expect(second).toEqual(first)
    expect(vi.mocked(logger.log).mock.calls.flat().join(' ')).not.toContain(
      'private-upload-capability'
    )
  })

  it('deduplicates in-flight uploads for identical server/hash pairs', async () => {
    mockCryptoDigest()
    let resolveUpload!: () => void
    const pending = new Promise<void>((resolve) => {
      resolveUpload = resolve
    })
    const uploadMock = vi.fn().mockReturnValue(pending)
    setAssetUploader(uploadMock)
    setAssetConnection('http://assets.local')

    const bytes = new Uint8Array([0, 7, 8, 9]).subarray(1)
    const firstPromise = ensureAssetUploaded(bytes, 'image/svg+xml')
    const secondPromise = ensureAssetUploaded(bytes, 'image/svg+xml')

    await Promise.resolve()
    await Promise.resolve()
    expect(uploadMock).toHaveBeenCalledTimes(1)
    resolveUpload()

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first).toEqual(second)
  })

  it('does not reuse a receipt indefinitely after the Hub can expire its file', async () => {
    vi.useFakeTimers()
    mockCryptoDigest()
    const upload = vi.fn().mockResolvedValue(undefined)
    setAssetUploader(upload)
    const bytes = Uint8Array.of(1)
    await ensureAssetUploaded(bytes, 'image/png')
    vi.advanceTimersByTime(MCP_ASSET_TTL_MS - 1)
    await ensureAssetUploaded(bytes, 'image/png')
    expect(upload).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    await ensureAssetUploaded(bytes, 'image/png')
    expect(upload).toHaveBeenCalledTimes(2)
  })

  it('does not let a pre-reset upload mark a newer generation as complete', async () => {
    mockCryptoDigest()
    const resolvers: Array<() => void> = []
    const uploadMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
    )
    setAssetUploader(uploadMock)
    setAssetConnection('http://assets.local')
    const bytes = new Uint8Array([1, 2, 3])

    const stale = expect(ensureAssetUploaded(bytes, 'image/png')).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(uploadMock).toHaveBeenCalledTimes(1)
    setAssetConnection('http://assets.local', 'next-gateway')
    await stale
    const current = ensureAssetUploaded(bytes, 'image/png')
    await Promise.resolve()
    await Promise.resolve()
    expect(uploadMock).toHaveBeenCalledTimes(2)

    resolvers[0]!()
    let joinedCurrent = false
    const joined = ensureAssetUploaded(bytes, 'image/png').then(() => {
      joinedCurrent = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(joinedCurrent).toBe(false)
    expect(uploadMock).toHaveBeenCalledTimes(2)

    resolvers[1]!()
    await Promise.all([current, joined])
    expect(uploadMock).toHaveBeenCalledTimes(2)
  })

  it('rejects an upload still hashing on the old connection without starting a new transfer', async () => {
    const digest = Promise.withResolvers<ArrayBuffer>()
    vi.stubGlobal('crypto', { subtle: { digest: vi.fn().mockReturnValue(digest.promise) } })
    const uploader = vi.fn().mockResolvedValue(undefined)
    setAssetUploader(uploader)
    setAssetConnection('http://127.0.0.1:9000/previous')
    const stale = expect(
      ensureAssetUploaded(new Uint8Array([1]), 'image/png')
    ).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
    })
    setAssetConnection('http://127.0.0.1:9000/current')
    await stale
    digest.resolve(DIGEST_BYTES.buffer)
    await expect(ensureAssetUploaded(new Uint8Array([1]), 'image/png')).resolves.toMatchObject({
      url: `http://127.0.0.1:9000/current/assets/${EXPECTED_HASH}`
    })
    expect(uploader).toHaveBeenCalledOnce()
  })

  it('rejects a download whose bytes were still being verified when the connection changed', async () => {
    const digest = Promise.withResolvers<ArrayBuffer>()
    const verify = vi
      .fn()
      .mockReturnValueOnce(digest.promise)
      .mockResolvedValue(DIGEST_BYTES.buffer)
    vi.stubGlobal('crypto', { subtle: { digest: verify } })
    const downloader = vi.fn().mockResolvedValue({ base64: 'AQID', mimeType: 'image/png', size: 3 })
    setAssetDownloader(downloader)
    const stale = expect(downloadAsset(EXPECTED_HASH)).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
    })
    await Promise.resolve()
    expect(verify).toHaveBeenCalledOnce()
    setAssetConnection('http://assets.local', 'next-gateway')
    await stale
    const current = downloadAsset(EXPECTED_HASH)
    digest.resolve(DIGEST_BYTES.buffer)
    await expect(current).resolves.toMatchObject({ bytes: new Uint8Array([1, 2, 3]) })
    expect(downloadAsset(EXPECTED_HASH)).toBe(current)
    expect(downloader).toHaveBeenCalledTimes(2)
  })

  it('does not let a stale failed download evict a newer cached promise', async () => {
    mockCryptoDigest()
    let rejectStale!: (error: Error) => void
    let resolveCurrent!: (value: { base64: string; mimeType: string; size: number }) => void
    const downloader = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectStale = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCurrent = resolve
          })
      )
    setAssetDownloader(downloader)

    const stale = expect(downloadAsset(EXPECTED_HASH)).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
    })
    setAssetConnection('http://assets.local', 'next-gateway')
    await stale
    const current = downloadAsset(EXPECTED_HASH)
    rejectStale(new Error('stale failure'))
    await Promise.resolve()
    const joined = downloadAsset(EXPECTED_HASH)

    expect(joined).toBe(current)
    expect(downloader).toHaveBeenCalledTimes(2)
    resolveCurrent({ base64: 'AQID', mimeType: 'image/png', size: 3 })
    await expect(joined).resolves.toMatchObject({ mimeType: 'image/png' })
  })

  it('propagates uploader errors without logging their private details', async () => {
    mockCryptoDigest()
    const error = new Error(
      'Upload failed with status 413 Too Large at http://127.0.0.1:6221/private-error-capability'
    )
    const uploadMock = vi.fn().mockRejectedValue(error)
    setAssetUploader(uploadMock)
    setAssetConnection('http://assets.local')

    await expect(ensureAssetUploaded(new Uint8Array([9, 9, 9]), 'image/png')).rejects.toBe(error)
    expect(vi.mocked(logger.error).mock.calls.flat().join(' ')).not.toContain(
      'private-error-capability'
    )
  })

  it('normalizes non-error upload failures into Error instances', async () => {
    mockCryptoDigest()
    const uploadMock = vi.fn().mockRejectedValue('network down')
    setAssetUploader(uploadMock)
    setAssetConnection('http://assets.local')

    await expect(ensureAssetUploaded(new Uint8Array([5, 4, 3]), 'image/png')).rejects.toThrow(
      'Failed to upload asset via MCP bridge.'
    )
  })
})
