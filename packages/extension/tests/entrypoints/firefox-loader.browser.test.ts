import { expect, it, vi } from 'vitest'

it('loads the packaged Firefox broker with an independent policy in an opaque frame', async () => {
  vi.stubGlobal('defineUnlistedScript', (main: () => void) => ({ main }))
  const loader = document.createElement('script')
  loader.dataset.entry = 'moz-extension://fixture/ui.js'
  vi.spyOn(document, 'currentScript', 'get').mockReturnValueOnce(loader)
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(''))
    .mockResolvedValueOnce(new Response('<script src="/chunks/broker.js"></script>'))
    .mockResolvedValueOnce(new Response('parent.postMessage("broker ready", "*")'))
  vi.stubGlobal('fetch', fetch)
  const frame = document.createElement('iframe')
  const ready = vi.fn()
  const onMessage = (event: MessageEvent) => {
    if (event.source === frame.contentWindow) ready(event.origin, event.data)
  }
  try {
    const entrypoint = await import('@/entrypoints/loader')
    entrypoint.default.main()
    await vi.waitFor(() => expect(window.__TEMPAD_PLUGIN_SANDBOX_SRCDOC__).toBeDefined())
    expect(fetch).toHaveBeenLastCalledWith(new URL('moz-extension://fixture/chunks/broker.js'))
    frame.sandbox.add('allow-scripts')
    frame.srcdoc = window.__TEMPAD_PLUGIN_SANDBOX_SRCDOC__!
    expect(frame.srcdoc).toContain("connect-src 'none'")
    expect(frame.srcdoc).toContain('worker-src blob:')
    expect(frame.srcdoc).not.toContain('unsafe-inline')
    window.addEventListener('message', onMessage)
    document.body.append(frame)
    await vi.waitFor(() => expect(ready).toHaveBeenCalledWith('null', 'broker ready'))
  } finally {
    window.removeEventListener('message', onMessage)
    frame.remove()
    vi.unstubAllGlobals()
  }
})
