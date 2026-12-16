import { isExtensionUrl } from '@/utils/extension-url'

import type { PluginSandboxErrorCode, PluginSandboxResponse, PluginSandboxWorker } from './protocol'

import { inspectSandboxValue, PLUGIN_SANDBOX_LIMITS } from './limits'
import {
  isPluginSandboxErrorCode,
  PLUGIN_SANDBOX_MESSAGE,
  PLUGIN_SANDBOX_PROTOCOL_VERSION
} from './protocol'

const CONNECT_TIMEOUT_MS = 5000
const RESPONSE_TIMEOUT_MS =
  PLUGIN_SANDBOX_LIMITS.requestTimeoutMs *
    (Math.ceil(
      PLUGIN_SANDBOX_LIMITS.maxQueuedRequests / PLUGIN_SANDBOX_LIMITS.maxConcurrentWorkers
    ) +
      1) +
  CONNECT_TIMEOUT_MS

type PendingRequest = {
  reject: (error: Error) => void
  resolve: (value: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

export class PluginSandboxError extends Error {
  readonly code: PluginSandboxErrorCode

  constructor(code: PluginSandboxErrorCode, message: string) {
    super(message)
    this.name = 'PluginSandboxError'
    this.code = code
  }
}

export class PluginSandboxClient {
  readonly #sandboxUrl: URL
  readonly #pending = new Map<number, PendingRequest>()

  #connectPromise: Promise<MessagePort> | null = null
  #frame: { element: HTMLIFrameElement; dispose: (error: Error) => void } | null = null
  #nextId = 0

  constructor(sandboxUrl: string) {
    this.#sandboxUrl = new URL(sandboxUrl)
    if (!isExtensionUrl(this.#sandboxUrl)) {
      throw new Error('Plugin sandbox URL must belong to a browser extension.')
    }
  }

  async request<T, U>(worker: PluginSandboxWorker, payload: T): Promise<U> {
    const inspection = inspectSandboxValue(payload)
    if (!inspection.ok) {
      throw new PluginSandboxError(
        inspection.reason,
        inspection.reason === 'payload-too-large'
          ? 'Plugin request exceeds the sandbox payload limit.'
          : 'Plugin request contains unsupported values.'
      )
    }

    if (this.#frame && !this.#frame.element.isConnected) this.#disconnect()
    const connection = (this.#connectPromise ??= this.#createConnection())
    const port = await connection
    if (connection !== this.#connectPromise) {
      throw new Error('Plugin sandbox connection was reset before sending the request.')
    }
    const id = this.#nextId
    this.#nextId += 1

    return await new Promise<U>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#reset(
          new PluginSandboxError(
            'timeout',
            `Plugin sandbox timed out after ${RESPONSE_TIMEOUT_MS}ms, including queue time.`
          )
        )
      }, RESPONSE_TIMEOUT_MS)

      this.#pending.set(id, {
        reject,
        resolve: (value) => resolve(value as U),
        timer
      })

      try {
        port.postMessage({
          id,
          type: PLUGIN_SANDBOX_MESSAGE.request,
          worker,
          payload
        })
      } catch (error) {
        this.#reset(normalizeError(error, 'Unable to send the plugin request.'))
      }
    })
  }

  dispose(): void {
    this.#reset(new Error('Plugin sandbox client was disposed.'))
  }

  #disconnect(): void {
    this.#reset(new PluginSandboxError('worker-message-error', 'Plugin sandbox was disconnected.'))
  }

  #createConnection(): Promise<MessagePort> {
    return new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe')
      iframe.hidden = true
      iframe.sandbox.add('allow-scripts')
      if (this.#sandboxUrl.protocol === 'moz-extension:') {
        const srcdoc = window.__TEMPAD_PLUGIN_SANDBOX_SRCDOC__
        if (!srcdoc) throw new Error('Firefox plugin sandbox document is missing.')
        iframe.srcdoc = srcdoc
      } else {
        iframe.src = this.#sandboxUrl.href
      }
      iframe.setAttribute('aria-hidden', 'true')

      let port: MessagePort | null = null
      const cleanupHandshake = () => {
        clearTimeout(timer)
        window.removeEventListener('message', onReady)
      }
      const timer = setTimeout(
        () =>
          this.#reset(
            new Error(`Plugin sandbox connection timed out after ${CONNECT_TIMEOUT_MS}ms.`)
          ),
        CONNECT_TIMEOUT_MS
      )
      const onReady = (event: MessageEvent) => {
        if (port || event.source !== iframe.contentWindow || event.origin !== 'null') return
        if (event.data?.type !== PLUGIN_SANDBOX_MESSAGE.ready) return
        if (event.data?.version !== PLUGIN_SANDBOX_PROTOCOL_VERSION) {
          this.#reset(new Error('Plugin sandbox protocol version mismatch.'))
          return
        }

        const channel = new MessageChannel()
        port = channel.port1
        port.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (isConnectedMessage(data)) {
            cleanupHandshake()
            resolve(channel.port1)
            return
          }
          this.#handleResponse(data)
        }
        port.onmessageerror = () => {
          this.#reset(
            new PluginSandboxError('worker-message-error', 'Sandbox message was unreadable.')
          )
        }
        port.start()
        iframe.contentWindow?.postMessage(
          {
            type: PLUGIN_SANDBOX_MESSAGE.connect,
            version: PLUGIN_SANDBOX_PROTOCOL_VERSION
          },
          '*',
          [channel.port2]
        )
      }

      // A port can silently lose its peer when the iframe is removed or navigates.
      const observer = new MutationObserver((records) => {
        if (!iframe.isConnected) return this.#disconnect()
        // Initial srcdoc assignment precedes observation. Any later edit replaces the broker.
        if (records.some((record) => record.attributeName === 'srcdoc')) {
          this.#reset(
            new PluginSandboxError('protocol-error', 'Plugin sandbox document was replaced.')
          )
        }
      })
      iframe.onload = () => {
        iframe.onload = () => this.#disconnect()
      }
      this.#frame = {
        element: iframe,
        dispose: (error) => {
          observer.disconnect()
          iframe.onload = null
          cleanupHandshake()
          if (port) {
            port.onmessage = port.onmessageerror = null
            port.close()
          }
          iframe.remove()
          reject(error)
        }
      }
      window.addEventListener('message', onReady)
      observer.observe(document.documentElement, { childList: true })
      observer.observe(iframe, { attributeFilter: ['srcdoc'] })
      document.documentElement.append(iframe)
    })
  }

  #handleResponse(data: unknown): void {
    if (!isPluginSandboxResponse(data)) {
      this.#reset(new PluginSandboxError('protocol-error', 'Invalid sandbox response envelope.'))
      return
    }

    const pending = this.#pending.get(data.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.#pending.delete(data.id)

    if (data.error) {
      pending.reject(new PluginSandboxError(data.error.code, data.error.message))
      return
    }

    pending.resolve(data.payload)
  }

  #reset(error: Error): void {
    this.#frame?.dispose(error)
    this.#frame = null
    this.#connectPromise = null

    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.#pending.clear()
  }
}

function isConnectedMessage(
  value: unknown
): value is { type: typeof PLUGIN_SANDBOX_MESSAGE.connected; version: number } {
  return (
    isRecord(value) &&
    value.type === PLUGIN_SANDBOX_MESSAGE.connected &&
    value.version === PLUGIN_SANDBOX_PROTOCOL_VERSION
  )
}

function isPluginSandboxResponse(value: unknown): value is PluginSandboxResponse {
  if (
    !isRecord(value) ||
    value.type !== PLUGIN_SANDBOX_MESSAGE.response ||
    typeof value.id !== 'number' ||
    !Number.isSafeInteger(value.id)
  ) {
    return false
  }

  if (Object.hasOwn(value, 'error')) {
    return (
      isRecord(value.error) &&
      isPluginSandboxErrorCode(value.error.code) &&
      typeof value.error.message === 'string'
    )
  }
  return Object.hasOwn(value, 'payload')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function normalizeError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback)
}
