import type { IncomingMessage } from 'node:http'

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AssetStore } from '../src/asset-store'

type MockState = {
  address: { port: number } | string
  listenError?: Error
  pipelineError?: Error & { code?: string }
  digest: string
  readMode: 'normal' | 'error'
  exists: Map<string, boolean>
  statError?: Error & { code?: string }
  statSize: number
  renameError?: Error
  unlinkError?: Error
  requestHandler?: (req: IncomingMessage, res: unknown) => void
}

const state = vi.hoisted<MockState>(() => ({
  address: { port: 19001 },
  digest: 'a'.repeat(64),
  readMode: 'normal',
  exists: new Map(),
  statSize: 16
}))

const mocks = vi.hoisted(() => ({
  createServer: vi.fn(),
  createReadStream: vi.fn(),
  createWriteStream: vi.fn(),
  existsSync: vi.fn(),
  renameSync: vi.fn(),
  statSync: vi.fn(),
  unlinkSync: vi.fn(),
  pipeline: vi.fn(),
  createHash: vi.fn(),
  getHashFromAssetFilename: vi.fn(),
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}))

vi.mock('nanoid', () => ({
  nanoid: () => 'n1'
}))

vi.mock('node:http', () => ({
  createServer: mocks.createServer
}))

vi.mock('node:fs', () => ({
  createReadStream: mocks.createReadStream,
  createWriteStream: mocks.createWriteStream,
  existsSync: mocks.existsSync,
  renameSync: mocks.renameSync,
  statSync: mocks.statSync,
  unlinkSync: mocks.unlinkSync
}))

vi.mock('node:stream', async () => {
  const actual = await vi.importActual<typeof import('node:stream')>('node:stream')
  return {
    ...actual,
    Transform: actual.Transform,
    pipeline: mocks.pipeline
  }
})

vi.mock('node:crypto', () => ({
  createHash: mocks.createHash,
  randomBytes: () => Buffer.alloc(32, 1),
  timingSafeEqual: (left: Buffer, right: Buffer) => left.equals(right)
}))

vi.mock('../src/config', () => ({
  getMcpServerConfig: () => ({ maxAssetSizeBytes: 8 * 1024 * 1024 })
}))

vi.mock('../src/shared', () => ({
  ASSET_DIR: '/tmp/mock-assets',
  log: mocks.log
}))

vi.mock('../src/asset-utils', () => ({
  buildAssetFilename: (hash: string) => `${hash}.png`,
  normalizeMimeType: (value?: string) => (value || 'application/octet-stream').split(';', 1)[0],
  getHashFromAssetFilename: mocks.getHashFromAssetFilename
}))

import { createAssetHttpServer as createAssetHttpServerImpl } from '../src/asset-http-server'

const TEST_ACCESS_TOKEN = 'test-token'
const ASSET_HASH = 'a'.repeat(64)
const OTHER_ASSET_HASH = 'b'.repeat(64)
const ASSET_FILENAME = `${ASSET_HASH}.png`
const ASSET_FILE_PATH = `/tmp/mock-assets/${ASSET_FILENAME}`

function createAssetHttpServer(store: AssetStore) {
  return createAssetHttpServerImpl(store, {
    accessToken: TEST_ACCESS_TOKEN,
    maxAssetStoreBytes: 256 * 1024 * 1024,
    maxConcurrentUploads: 4
  })
}

type StoreMock = {
  [K in keyof AssetStore]: ReturnType<typeof vi.fn>
}

function createStoreMock(): AssetStore & StoreMock {
  return {
    list: vi.fn(() => []),
    storedBytes: vi.fn(() => 0),
    has: vi.fn(() => false),
    get: vi.fn(),
    upsert: vi.fn(),
    touch: vi.fn(),
    remove: vi.fn(),
    reconcile: vi.fn(),
    flush: vi.fn()
  } as unknown as AssetStore & StoreMock
}

function createRequest(input: {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
}) {
  const url = input.url?.startsWith('/assets/') ? `/${TEST_ACCESS_TOKEN}${input.url}` : input.url
  return {
    method: input.method ?? 'GET',
    url:
      input.url === undefined && 'url' in input
        ? undefined
        : (url ?? `/${TEST_ACCESS_TOKEN}/assets/${ASSET_FILENAME}`),
    headers: input.headers ?? {},
    resume: vi.fn()
  } as IncomingMessage & { resume: ReturnType<typeof vi.fn> }
}

function createResponse(input?: { headersSent?: boolean }) {
  const callbacks = new Map<string, Array<() => void>>()
  const addCallback = (event: string, cb: () => void) => {
    const registered = callbacks.get(event) ?? []
    registered.push(cb)
    callbacks.set(event, registered)
  }
  const emit = (event: string) => callbacks.get(event)?.forEach((cb) => cb())
  const res = {
    statusCode: 200,
    headersSent: input?.headersSent ?? false,
    headers: {} as Record<string, string>,
    body: '',
    on: vi.fn((event: string, cb: () => void) => {
      addCallback(event, cb)
      return res
    }),
    once: vi.fn((event: string, cb: () => void) => {
      addCallback(event, cb)
      return res
    }),
    setTimeout: vi.fn(),
    destroy: vi.fn(() => emit('close')),
    setHeader: vi.fn((key: string, value: string) => {
      res.headers[key] = value
    }),
    writeHead: vi.fn((status: number, headers?: Record<string, string>) => {
      res.statusCode = status
      res.headersSent = true
      if (headers) Object.assign(res.headers, headers)
    }),
    end: vi.fn((body?: string) => {
      if (body) res.body = body
      emit('finish')
    })
  }
  return res
}

function readJson(res: ReturnType<typeof createResponse>) {
  return JSON.parse(res.body) as Record<string, unknown>
}

beforeEach(() => {
  state.address = { port: 19001 }
  state.listenError = undefined
  state.pipelineError = undefined
  state.digest = ASSET_HASH
  state.readMode = 'normal'
  state.exists.clear()
  state.statError = undefined
  state.statSize = 16
  state.renameError = undefined
  state.unlinkError = undefined
  state.requestHandler = undefined

  vi.clearAllMocks()

  mocks.createServer.mockImplementation((handler: (req: IncomingMessage, res: unknown) => void) => {
    state.requestHandler = handler
    const emitter = new EventEmitter()
    const server = {
      once: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        emitter.once(event, cb)
        return server
      }),
      off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        emitter.off(event, cb)
        return server
      }),
      listen: vi.fn(() => {
        if (state.listenError) emitter.emit('error', state.listenError)
        else emitter.emit('listening')
      }),
      close: vi.fn(),
      address: vi.fn(() => state.address)
    }
    return server
  })

  mocks.createReadStream.mockImplementation(() => {
    return new EventEmitter()
  })

  mocks.createWriteStream.mockImplementation(() => ({}))
  mocks.existsSync.mockImplementation((filePath: string) => state.exists.get(filePath) ?? false)
  mocks.renameSync.mockImplementation(() => {
    if (state.renameError) throw state.renameError
  })
  mocks.statSync.mockImplementation(() => {
    if (state.statError) throw state.statError
    return { size: state.statSize }
  })
  mocks.unlinkSync.mockImplementation(() => {
    if (state.unlinkError) throw state.unlinkError
  })

  mocks.pipeline.mockImplementation(
    (
      source: EventEmitter,
      destination: ReturnType<typeof createResponse>,
      third: unknown,
      done?: (err?: Error) => void
    ) => {
      if (done) {
        done(state.pipelineError)
      } else if (state.readMode === 'error') {
        destination.destroy()
        ;(third as (err: Error) => void)(new Error('stream failed'))
      } else {
        source.emit('open')
      }
    }
  )

  mocks.createHash.mockImplementation(() => ({
    update: vi.fn().mockReturnThis(),
    digest: vi.fn(() => state.digest)
  }))

  mocks.getHashFromAssetFilename.mockImplementation((filename: string) => {
    const match = /^([a-f0-9]{64})(?:\.[a-z0-9]+)?$/.exec(filename)
    return match ? match[1] : null
  })
})

afterEach(() => {
  state.requestHandler = undefined
})

describe('asset-http-server unit branches', () => {
  it('rejects malformed URLs and continues serving later requests', async () => {
    const store = createStoreMock()
    await createAssetHttpServer(store).start()

    const invalid = createResponse()
    expect(() => state.requestHandler?.(createRequest({ url: 'http://[' }), invalid)).not.toThrow()
    expect(invalid.statusCode).toBe(400)
    expect(readJson(invalid)).toEqual({ error: 'Invalid URL' })
    expect(store.get).not.toHaveBeenCalled()

    const next = createResponse()
    state.requestHandler?.(createRequest({}), next)
    expect(next.statusCode).toBe(404)
    expect(readJson(next)).toEqual({ error: 'Asset Not Found' })
  })

  it('contains unexpected routing failures within the current response', async () => {
    const store = createStoreMock()
    store.get.mockImplementationOnce(() => {
      throw new Error('store unavailable')
    })
    await createAssetHttpServer(store).start()

    const failed = createResponse()
    expect(() => state.requestHandler?.(createRequest({}), failed)).not.toThrow()
    expect(failed.statusCode).toBe(500)
    expect(readJson(failed)).toEqual({ error: 'Internal Server Error' })

    const next = createResponse()
    state.requestHandler?.(createRequest({}), next)
    expect(next.statusCode).toBe(404)

    mocks.createReadStream.mockImplementationOnce(() => {
      throw new Error('cannot open stream')
    })
    store.get.mockReturnValue({ filePath: ASSET_FILE_PATH, mimeType: 'image/png' })
    const started = createResponse()
    expect(() => state.requestHandler?.(createRequest({}), started)).not.toThrow()
    expect(started.destroy).toHaveBeenCalledOnce()
    expect(started.end).not.toHaveBeenCalled()
  })

  it('treats stop as a no-op before start', () => {
    const store = createStoreMock()
    const server = createAssetHttpServer(store)
    expect(() => server.stop()).not.toThrow()
  })

  it('rejects start when listen fails or address is not an object', async () => {
    const store = createStoreMock()

    state.listenError = new Error('listen failed')
    await expect(createAssetHttpServer(store).start()).rejects.toThrow('listen failed')

    state.listenError = undefined
    state.address = 'pipe://mock'
    await expect(createAssetHttpServer(store).start()).rejects.toThrow(
      'Failed to determine HTTP server port.'
    )
  })

  it('handles routing guards for missing URL and non-asset paths', async () => {
    const store = createStoreMock()
    const server = createAssetHttpServer(store)
    await server.start()

    const missingUrlRes = createResponse()
    state.requestHandler?.(createRequest({ url: undefined }), missingUrlRes)
    expect(missingUrlRes.statusCode).toBe(400)
    expect(readJson(missingUrlRes)).toEqual({ error: 'Missing URL' })

    const badPathRes = createResponse()
    state.requestHandler?.(createRequest({ url: '/x/y' }), badPathRes)
    expect(badPathRes.statusCode).toBe(404)
    expect(readJson(badPathRes)).toEqual({ error: 'Not Found' })

    const badHashRes = createResponse()
    state.requestHandler?.(createRequest({ url: '/assets/not-a-hash.png' }), badHashRes)
    expect(badHashRes.statusCode).toBe(404)
    expect(readJson(badHashRes)).toEqual({ error: 'Not Found' })
  })

  it('bounds concurrent upload bodies and closes rejected connections', async () => {
    const store = createStoreMock()
    const server = createAssetHttpServerImpl(store, {
      accessToken: TEST_ACCESS_TOKEN,
      maxAssetStoreBytes: 256 * 1024 * 1024,
      maxConcurrentUploads: 1
    })
    await server.start()

    let finishFirst: ((error?: Error) => void) | undefined
    mocks.pipeline.mockImplementationOnce(
      (_req: unknown, _monitor: unknown, _writeStream: unknown, done: (error?: Error) => void) => {
        finishFirst = done
      }
    )
    state.requestHandler?.(
      createRequest({ method: 'POST', headers: { 'content-length': '1' } }),
      createResponse()
    )

    const rejectedRequest = createRequest({
      method: 'POST',
      headers: { 'content-length': '1' }
    })
    const rejectedResponse = createResponse()
    state.requestHandler?.(rejectedRequest, rejectedResponse)

    expect(rejectedRequest.resume).toHaveBeenCalled()
    expect(rejectedResponse.statusCode).toBe(429)
    expect(rejectedResponse.headers.Connection).toBe('close')
    expect(readJson(rejectedResponse)).toEqual({ error: 'Too Many Concurrent Uploads' })

    finishFirst?.(new Error('test cleanup'))
  })

  it('reserves aggregate quota across concurrent uploads', async () => {
    const store = createStoreMock()
    const server = createAssetHttpServerImpl(store, {
      accessToken: TEST_ACCESS_TOKEN,
      maxAssetSizeBytes: 8,
      maxAssetStoreBytes: 6,
      maxConcurrentUploads: 4
    })
    await server.start()

    let finishFirst: ((error?: Error) => void) | undefined
    mocks.pipeline.mockImplementationOnce(
      (_req: unknown, _monitor: unknown, _writeStream: unknown, done: (error?: Error) => void) => {
        finishFirst = done
      }
    )
    state.requestHandler?.(
      createRequest({
        method: 'POST',
        url: `/assets/${ASSET_FILENAME}`,
        headers: { 'content-length': '4' }
      }),
      createResponse()
    )

    const rejectedRequest = createRequest({
      method: 'POST',
      url: `/assets/${OTHER_ASSET_HASH}.png`,
      headers: { 'content-length': '4' }
    })
    const rejectedResponse = createResponse()
    state.requestHandler?.(rejectedRequest, rejectedResponse)

    expect(rejectedRequest.resume).toHaveBeenCalled()
    expect(rejectedResponse.statusCode).toBe(507)
    expect(readJson(rejectedResponse)).toEqual({
      error: 'Asset Store Quota Exceeded',
      storedBytes: 0,
      reservedBytes: 4,
      incomingBytes: 4,
      limitBytes: 6
    })
    expect(mocks.pipeline).toHaveBeenCalledOnce()

    await expect(
      server.importImage('data:image/png;base64,Zm91cg==', new AbortController().signal)
    ).rejects.toThrow('Quota Exceeded')
    expect(mocks.pipeline).toHaveBeenCalledOnce()
    finishFirst?.(new Error('test cleanup'))
  })

  it('covers download stat failures and stream error handling branches', async () => {
    const store = createStoreMock()
    store.get.mockReturnValue({
      hash: ASSET_HASH,
      filePath: ASSET_FILE_PATH,
      mimeType: 'image/png',
      size: 10,
      uploadedAt: 1,
      lastAccess: 1
    })

    const server = createAssetHttpServer(store)
    await server.start()

    state.statError = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const statErrorRes = createResponse()
    state.requestHandler?.(createRequest({ url: `/assets/${ASSET_FILENAME}` }), statErrorRes)
    expect(statErrorRes.statusCode).toBe(500)
    expect(readJson(statErrorRes)).toEqual({ error: 'Internal Server Error' })

    state.statError = undefined
    state.readMode = 'error'
    const sentRes = createResponse()
    state.requestHandler?.(createRequest({ url: `/assets/${ASSET_FILENAME}` }), sentRes)
    expect(sentRes.statusCode).toBe(200)
    expect(sentRes.destroy).toHaveBeenCalledOnce()
    expect(sentRes.end).not.toHaveBeenCalled()
    expect(mocks.log.warn).toHaveBeenCalledWith(
      { error: expect.any(Error), hash: ASSET_HASH },
      'Failed to stream asset file.'
    )
  })

  it('bounds concurrent downloads and times out stalled responses', async () => {
    const store = createStoreMock()
    store.get.mockReturnValue({
      hash: ASSET_HASH,
      filePath: ASSET_FILE_PATH,
      mimeType: 'image/png',
      size: 10,
      uploadedAt: 1,
      lastAccess: 1
    })
    const server = createAssetHttpServer(store)
    await server.start()

    const responses = Array.from({ length: 129 }, () => createResponse())
    responses.forEach((response) => {
      state.requestHandler?.(createRequest({ url: `/assets/${ASSET_FILENAME}` }), response)
    })

    const firstResponse = responses[0]!
    expect(responses.slice(0, 128).every(({ statusCode }) => statusCode === 200)).toBe(true)
    expect(firstResponse.setTimeout).toHaveBeenCalledWith(15_000, expect.any(Function))

    const rejectedResponse = responses[128]!
    expect(rejectedResponse.statusCode).toBe(429)
    expect(rejectedResponse.headers.Connection).toBe('close')
    expect(readJson(rejectedResponse)).toEqual({ error: 'Too Many Concurrent Downloads' })

    const timeout = firstResponse.setTimeout.mock.calls[0]?.[1] as (() => void) | undefined
    timeout?.()
    expect(firstResponse.destroy).toHaveBeenCalledOnce()

    const recoveredResponse = createResponse()
    state.requestHandler?.(createRequest({ url: `/assets/${ASSET_FILENAME}` }), recoveredResponse)
    expect(recoveredResponse.statusCode).toBe(200)
  })

  it('protects an accepted download from expiry before its file stream opens', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const store = createStoreMock()
      const record = {
        hash: ASSET_HASH,
        filePath: ASSET_FILE_PATH,
        mimeType: 'image/png',
        size: 10,
        uploadedAt: 100,
        lastAccess: 100
      }
      store.get.mockReturnValue(record)
      store.touch.mockImplementation(() => {
        record.lastAccess = Date.now()
        return record
      })
      // Delay opening the source until after a cleanup tick could run.
      mocks.pipeline.mockImplementationOnce(() => {})
      await createAssetHttpServer(store).start()
      const response = createResponse()
      state.requestHandler?.(createRequest({}), response)
      if (Date.now() - record.lastAccess > 500) store.remove(record.hash)
      expect(store.remove).not.toHaveBeenCalled()
      expect(response.statusCode).toBe(200)
      const source = mocks.createReadStream.mock.results[0]!.value as EventEmitter
      source.emit('open')
      expect(store.touch).toHaveBeenCalledExactlyOnceWith(ASSET_HASH)
    } finally {
      now.mockRestore()
    }
  })

  it('preserves existing upload paths and handles headers-sent responses', async () => {
    const store = createStoreMock()
    const existing = {
      hash: ASSET_HASH,
      filePath: '/tmp/mock-assets/legacy.bin',
      mimeType: 'application/octet-stream',
      size: 10,
      uploadedAt: 1,
      lastAccess: 1
    }
    store.get.mockReturnValue(existing)

    const server = createAssetHttpServer(store)
    await server.start()

    state.exists.set('/tmp/mock-assets/legacy.bin', false)
    state.exists.set(ASSET_FILE_PATH, true)
    const fallbackPathReq = createRequest({
      method: 'POST',
      url: `/assets/${ASSET_FILENAME}`,
      headers: {
        'content-type': ['image/png'],
        'x-asset-width': '320',
        'x-asset-height': '240',
        'x-asset-themeable': 'true'
      }
    })
    const fallbackPathRes = createResponse()
    state.requestHandler?.(fallbackPathReq, fallbackPathRes)
    expect(fallbackPathReq.resume).toHaveBeenCalled()
    expect(fallbackPathRes.statusCode).toBe(200)
    expect(store.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: ASSET_FILE_PATH,
        mimeType: 'image/png',
        metadata: { width: 320, height: 240, themeable: true }
      })
    )

    existing.filePath = '/tmp/mock-assets/legacy-noext'
    state.exists.set('/tmp/mock-assets/legacy-noext', true)
    state.exists.set(ASSET_FILE_PATH, false)
    const headersSentRes = createResponse({ headersSent: true })
    state.requestHandler?.(
      createRequest({
        method: 'POST',
        url: `/assets/${ASSET_FILENAME}`,
        headers: { 'content-type': 'image/png' }
      }),
      headersSentRes
    )
    expect(existing.filePath).toBe('/tmp/mock-assets/legacy-noext')
    expect(headersSentRes.writeHead).not.toHaveBeenCalled()
  })

  it('falls back to upload pipeline when existing record paths are both missing', async () => {
    const store = createStoreMock()
    store.get.mockReturnValue({
      hash: ASSET_HASH,
      filePath: '/tmp/mock-assets/missing-legacy',
      mimeType: 'application/octet-stream',
      size: 1,
      uploadedAt: 1,
      lastAccess: 1
    })
    state.exists.set('/tmp/mock-assets/missing-legacy', false)
    state.exists.set(ASSET_FILE_PATH, false)
    state.pipelineError = new Error('boom')

    const server = createAssetHttpServer(store)
    await server.start()

    const res = createResponse()
    state.requestHandler?.(
      createRequest({
        method: 'POST',
        url: `/assets/${ASSET_FILENAME}`,
        headers: { 'content-type': 'image/png' }
      }),
      res
    )
    expect(mocks.createWriteStream).toHaveBeenCalled()
    expect(res.statusCode).toBe(500)
  })

  it('covers upload pipeline errors and rename failure after successful hashing', async () => {
    const store = createStoreMock()
    store.get.mockReturnValue(undefined)
    const server = createAssetHttpServer(store)
    await server.start()

    state.pipelineError = new Error('PayloadTooLarge')
    state.exists.set(`${ASSET_FILE_PATH}.tmp.n1`, true)
    state.unlinkError = new Error('unlink failed')
    const tooLargeRes = createResponse()
    state.requestHandler?.(
      createRequest({
        method: 'POST',
        url: `/assets/${ASSET_FILENAME}`,
        headers: { 'content-type': '' }
      }),
      tooLargeRes
    )
    expect(tooLargeRes.statusCode).toBe(413)
    expect(readJson(tooLargeRes)).toEqual({ error: 'Payload Too Large' })

    state.pipelineError = Object.assign(new Error('closed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    state.unlinkError = undefined
    const prematureRes = createResponse()
    state.requestHandler?.(
      createRequest({ method: 'POST', url: `/assets/${ASSET_FILENAME}` }),
      prematureRes
    )
    expect(prematureRes.statusCode).toBe(400)
    expect(readJson(prematureRes)).toEqual({ error: 'Upload Incomplete' })

    state.pipelineError = new Error('boom')
    const genericRes = createResponse()
    state.requestHandler?.(
      createRequest({ method: 'POST', url: `/assets/${ASSET_FILENAME}` }),
      genericRes
    )
    expect(genericRes.statusCode).toBe(500)
    expect(readJson(genericRes)).toEqual({ error: 'Internal Server Error' })

    const genericSentRes = createResponse({ headersSent: true })
    state.requestHandler?.(
      createRequest({
        method: 'POST',
        url: `/assets/${ASSET_FILENAME}`,
        headers: { 'content-type': 'image/png' }
      }),
      genericSentRes
    )
    expect(genericSentRes.writeHead).not.toHaveBeenCalled()

    state.pipelineError = undefined
    state.digest = ASSET_HASH
    state.renameError = new Error('rename temp failed')
    const renameRes = createResponse()
    state.requestHandler?.(
      createRequest({ method: 'POST', url: `/assets/${ASSET_FILENAME}` }),
      renameRes
    )
    expect(renameRes.statusCode).toBe(500)
    expect(readJson(renameRes)).toEqual({ error: 'Internal Server Error' })
  })

  it('sends JSON error without rewriting headers when response is already committed', async () => {
    const store = createStoreMock()
    const server = createAssetHttpServer(store)
    await server.start()

    const res = createResponse({ headersSent: true })
    state.requestHandler?.(createRequest({ url: undefined }), res)
    expect(res.writeHead).not.toHaveBeenCalled()
    expect(readJson(res)).toEqual({ error: 'Missing URL' })
  })
})
