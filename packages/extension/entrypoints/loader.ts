import { isExtensionUrl } from '@/utils/extension-url'

async function readBundle(url: URL) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to load ${url.pathname}: ${response.status}`)
  return response.text()
}

async function buildSandboxSrcdoc(sandboxUrl: string): Promise<string> {
  const base = new URL(sandboxUrl)
  const html = await readBundle(base)
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const src = doc.querySelector('script[src]')?.getAttribute('src')
  if (!src) throw new Error('Plugin sandbox script is missing.')
  const script = new URL(src, base)
  if (script.protocol !== base.protocol || script.host !== base.host)
    throw new Error('Plugin sandbox script must belong to this extension.')

  // A srcdoc frame inherits the page policy. Restrict the broker and its blob Workers
  // independently, without allowing arbitrary inline scripts.
  const code = await readBundle(script)
  const nonce = crypto.randomUUID()
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' blob:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<script type="module" nonce="${nonce}">${code.replace(/<\/script/gi, '<\\/script')}</script>`
}

async function loadUi(): Promise<void> {
  const currentScript = document.currentScript
  if (!(currentScript instanceof HTMLScriptElement)) {
    console.error('Failed to resolve current script element.')
    return
  }

  const { dataset } = currentScript

  if (!dataset.entry) {
    console.error('No entry specified for UI script.')
    return
  }

  const entry = new URL(dataset.entry)
  if (!isExtensionUrl(entry)) {
    console.error('Invalid UI script entry URL.')
    return
  }

  const content = await readBundle(entry)
  const script = document.createElement('script')
  const sandboxUrl = new URL('/plugin-sandbox.html', entry).href
  const globals = {
    __TEMPAD_PLUGIN_SANDBOX_URL__: { value: sandboxUrl },
    __TEMPAD_PLUGIN_SANDBOX_SRCDOC__: {
      value: entry.protocol === 'moz-extension:' ? await buildSandboxSrcdoc(sandboxUrl) : undefined
    }
  }

  script.textContent = `Object.defineProperties(globalThis, ${JSON.stringify(globals)});\n${content}\n//# sourceURL=${location}\n`
  document.body.appendChild(script)
  script.remove()
}

export default defineUnlistedScript(() => {
  void loadUi().catch((error) => console.error('Failed to load TemPad Dev UI.', error))
})
