import { expect, it } from 'vitest'
import { nextTick } from 'vue'

import { ui } from '@/ui/figma'

it('restores preferences field by field and never enables tools from malformed flags', async () => {
  const key = 'tempad-dev'
  const previous = localStorage.getItem(key)
  const saved = {
    mcpOn: 'false',
    deepSelectOn: '0',
    measureOn: {},
    prefOpen: true,
    minimized: [],
    cssUnit: 'rem',
    rootFontSize: 20,
    scale: -1,
    panelPosition: { left: 'NaN', top: 40, width: 10_000 },
    activePluginSource: ['example'],
    variableDisplay: 'unknown',
    futureSetting: 'preserve'
  }
  localStorage.setItem(key, JSON.stringify(saved))
  try {
    const { options } = await import('@/ui/state')
    expect(options.value).toMatchObject({
      mcpOn: false,
      deepSelectOn: false,
      measureOn: false,
      minimized: false,
      prefOpen: true,
      cssUnit: 'rem',
      rootFontSize: 20,
      scale: 1,
      panelPosition: {
        left: window.innerWidth - ui.nativePanelWidth - ui.tempadPanelWidth,
        top: 40,
        width: ui.tempadPanelMaxWidth
      },
      activePluginSource: null,
      variableDisplay: 'reference'
    })
    // A local edit must not overwrite a valid preference another tab saved after startup.
    localStorage.setItem(key, JSON.stringify({ ...saved, mcpOn: true }))
    options.value.prefOpen = false
    await nextTick()
    await navigator.locks.request('tempad-dev-plugins', () => undefined)
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      ...saved,
      mcpOn: true,
      prefOpen: false
    })
  } finally {
    if (previous === null) localStorage.removeItem(key)
    else localStorage.setItem(key, previous)
  }
})
