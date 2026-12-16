import { expect, it, vi } from 'vitest'

import { PluginSandboxClient } from '@/plugin-sandbox/client'
import {
  PLUGIN_SANDBOX_MESSAGE,
  PLUGIN_SANDBOX_PROTOCOL_VERSION,
  PLUGIN_SANDBOX_WORKER
} from '@/plugin-sandbox/protocol'

// Exercise opaque iframe messages and real transferred ports with a small echo broker.
const echoBroker = `<script>
  const message = ${JSON.stringify(PLUGIN_SANDBOX_MESSAGE)}
  const version = ${PLUGIN_SANDBOX_PROTOCOL_VERSION}
  window.addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== message.connect) return
    const [port] = event.ports
    port.onmessage = ({ data }) => {
      if (data.payload === 'pending') return
      port.postMessage({ type: message.response, id: data.id, payload: data.payload })
    }
    port.start()
    port.postMessage({ type: message.connected, version })
  })
  parent.postMessage({ type: message.ready, version }, '*')
</script>`

it('keeps the Firefox broker across page mutations and rejects a replaced srcdoc', async () => {
  vi.stubGlobal('__TEMPAD_PLUGIN_SANDBOX_SRCDOC__', echoBroker)
  const client = new PluginSandboxClient('moz-extension://fixture/plugin-sandbox.html')
  try {
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'ready')).resolves.toBe('ready')
    document.documentElement.append(document.createComment('unrelated change'))
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'next')).resolves.toBe('next')
    const pending = client.request(PLUGIN_SANDBOX_WORKER.codegen, 'pending')
    await client.request(PLUGIN_SANDBOX_WORKER.codegen, 'sent')
    document.querySelector('iframe[srcdoc]')!.removeAttribute('srcdoc')
    await expect(pending).rejects.toMatchObject({ code: 'protocol-error' })
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'retry')).resolves.toBe('retry')
  } finally {
    client.dispose()
    vi.unstubAllGlobals()
  }
})

function createSandboxClient(html = echoBroker) {
  const frames: HTMLIFrameElement[] = []
  const append = document.documentElement.append.bind(document.documentElement)
  vi.spyOn(document.documentElement, 'append').mockImplementation((...nodes) => {
    for (const node of nodes) {
      if (!(node instanceof HTMLIFrameElement)) continue
      frames.push(node)
      node.src = `data:text/html,${encodeURIComponent(html)}`
    }
    append(...nodes)
  })
  const client = new PluginSandboxClient(
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/plugin-sandbox.html'
  )
  return { client, frames }
}

it.each(['remove', 'reload'])(
  'drops a lost sandbox on %s without waiting for a request timeout',
  async (action) => {
    const { client, frames } = createSandboxClient()
    const request = (value: string) => client.request(PLUGIN_SANDBOX_WORKER.codegen, value)
    try {
      await expect(request('initial')).resolves.toBe('initial')
      const frame = frames[0]!
      const pending = request('pending').catch((error: unknown) => error)
      // A second round trip guarantees the pending request has been dispatched.
      await expect(request('second')).resolves.toBe('second')
      if (action === 'remove') frame.remove()
      else frame.src = 'data:text/html,New%20sandbox%20document'

      await expect(pending).resolves.toMatchObject({ message: 'Plugin sandbox was disconnected.' })
      await expect(request('replacement')).resolves.toBe('replacement')
      expect(frames).toHaveLength(2)
    } finally {
      client.dispose()
    }
  }
)

it('reconnects when a new request immediately follows frame removal', async () => {
  const { client, frames } = createSandboxClient()
  try {
    await client.request(PLUGIN_SANDBOX_WORKER.codegen, 'initial')
    frames[0]!.remove()
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'next')).resolves.toBe('next')
    expect(frames).toHaveLength(2)
  } finally {
    client.dispose()
  }
})

it('rejects a request interrupted after connection and preserves its replacement connection', async () => {
  const { client } = createSandboxClient()
  let interrupted: Promise<unknown> | undefined
  try {
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'initial')).resolves.toBe('initial')
    vi.useFakeTimers()
    let failure: unknown
    interrupted = client
      .request(PLUGIN_SANDBOX_WORKER.codegen, 'discard')
      .catch((error: unknown) => {
        failure = error
      })
    client.dispose()
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'replacement')).resolves.toBe(
      'replacement'
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(failure).toMatchObject({
      message: 'Plugin sandbox connection was reset before sending the request.'
    })
    expect(vi.getTimerCount()).toBe(0)
    await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'still connected')).resolves.toBe(
      'still connected'
    )
  } finally {
    client.dispose()
    await interrupted
    vi.useRealTimers()
  }
})

it.each(['', echoBroker])(
  'refuses an overridden sandbox document before dispatch (%#)',
  async (srcdoc) => {
    const { client, frames } = createSandboxClient()
    try {
      const request = client.request(PLUGIN_SANDBOX_WORKER.codegen, 'first')
      frames[0]!.srcdoc = srcdoc
      await expect(request).rejects.toMatchObject({
        message: 'Plugin sandbox document was replaced.'
      })
      await expect(client.request(PLUGIN_SANDBOX_WORKER.codegen, 'retry')).resolves.toBe('retry')
      expect(frames).toHaveLength(2)
    } finally {
      client.dispose()
    }
  }
)

it('disconnects an unanswered handshake when its iframe is removed', async () => {
  const { client, frames } = createSandboxClient('')
  try {
    const first = client.request(PLUGIN_SANDBOX_WORKER.codegen, {})
    const second = client.request(PLUGIN_SANDBOX_WORKER.codegen, {})
    expect(frames).toHaveLength(1)
    frames[0]!.remove()
    const results = await Promise.allSettled([first, second])
    for (const result of results) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { message: 'Plugin sandbox was disconnected.' }
      })
    }
  } finally {
    client.dispose()
  }
})

it('rejects connecting requests and clears the handshake when the client is disposed', async () => {
  vi.useFakeTimers()
  const { client, frames } = createSandboxClient('')
  let failure: unknown
  const pending = client.request(PLUGIN_SANDBOX_WORKER.codegen, {}).catch((error: unknown) => {
    failure = error
  })
  const retryFailures: unknown[] = []
  const retries: Promise<unknown>[] = []
  try {
    client.dispose()
    retries.push(
      client.request(PLUGIN_SANDBOX_WORKER.codegen, {}).catch((error: unknown) => {
        retryFailures.push(error)
      })
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(failure).toMatchObject({ message: 'Plugin sandbox client was disposed.' })
    retries.push(
      client.request(PLUGIN_SANDBOX_WORKER.codegen, {}).catch((error: unknown) => {
        retryFailures.push(error)
      })
    )
    expect(frames).toHaveLength(2)
    client.dispose()
    await vi.advanceTimersByTimeAsync(0)
    expect(retryFailures).toEqual([
      expect.objectContaining({ message: 'Plugin sandbox client was disposed.' }),
      expect.objectContaining({ message: 'Plugin sandbox client was disposed.' })
    ])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    client.dispose()
    await vi.runAllTimersAsync()
    await pending
    await Promise.all(retries)
    vi.useRealTimers()
  }
})
