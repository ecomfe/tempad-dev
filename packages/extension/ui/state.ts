import { useStorage, computedAsync, useEventListener } from '@vueuse/core'
import { computed, shallowRef } from 'vue'

import { getTemPadComponent } from '@/utils'
import { logger } from '@/utils/log'

import { clampPanelWidth, ui } from './figma'
import {
  CorruptPluginStorageError,
  createPluginStorage,
  PLUGIN_STORAGE_KEY,
  type PluginData
} from './plugin-storage'
import { createPreferenceStorage } from './preference-storage'

export type Options = {
  minimized: boolean
  panelPosition: {
    left: number
    top: number
    width?: number
  }
  prefOpen: boolean
  deepSelectOn: boolean
  measureOn: boolean
  cssUnit: 'px' | 'rem'
  rootFontSize: number
  scale: number
  variableDisplay: 'reference' | 'resolved' | 'both'
  mcpOn: boolean
  activePluginSource: string | null
}

const defaultOptions: Options = {
  minimized: false,
  panelPosition: {
    left: window.innerWidth - ui.nativePanelWidth - ui.tempadPanelWidth,
    top: ui.topBoundary,
    width: ui.tempadPanelWidth
  },
  prefOpen: false,
  deepSelectOn: false,
  measureOn: false,
  cssUnit: 'px',
  rootFontSize: 16,
  scale: 1,
  variableDisplay: 'reference',
  mcpOn: false,
  activePluginSource: null
}

function restorePreferences(saved: Record<string, unknown>): Options {
  const position = saved.panelPosition as Partial<Options['panelPosition']> | null
  const { variableDisplay } = saved
  const finite = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  const positive = (value: unknown, fallback: number) => {
    const number = finite(value, fallback)
    return number > 0 ? number : fallback
  }
  return {
    ...saved,
    minimized: saved.minimized === true,
    prefOpen: saved.prefOpen === true,
    deepSelectOn: saved.deepSelectOn === true,
    measureOn: saved.measureOn === true,
    mcpOn: saved.mcpOn === true,
    panelPosition: {
      left: finite(position?.left, defaultOptions.panelPosition.left),
      top: finite(position?.top, defaultOptions.panelPosition.top),
      width: clampPanelWidth(finite(position?.width, ui.tempadPanelWidth))
    },
    cssUnit: saved.cssUnit === 'rem' ? 'rem' : defaultOptions.cssUnit,
    rootFontSize: positive(saved.rootFontSize, defaultOptions.rootFontSize),
    scale: positive(saved.scale, defaultOptions.scale),
    variableDisplay:
      variableDisplay === 'resolved' || variableDisplay === 'both'
        ? variableDisplay
        : defaultOptions.variableDisplay,
    activePluginSource:
      typeof saved.activePluginSource === 'string' ? saved.activePluginSource : null
  }
}

export const options = useStorage<Options>(
  'tempad-dev',
  defaultOptions,
  createPreferenceStorage(
    localStorage,
    navigator.locks,
    defaultOptions,
    (error) => {
      logger.error('Failed to persist preferences:', error)
    },
    restorePreferences
  ),
  { listenToStorageChanges: false }
)

const pluginStorage = createPluginStorage(localStorage, navigator.locks)
export const plugins = shallowRef<Record<string, PluginData>>({})
export const pluginStorageCorrupted = shallowRef(false)

function publishPlugins(current: ReturnType<typeof pluginStorage.read>) {
  plugins.value = current.plugins
  pluginStorageCorrupted.value = false
  const preferences = options.value as Options & { plugins?: typeof plugins.value }
  if (!current.legacy) delete preferences.plugins
}

function refreshPlugins() {
  try {
    publishPlugins(pluginStorage.read())
  } catch (error) {
    if (error instanceof CorruptPluginStorageError) pluginStorageCorrupted.value = true
    logger.error('Failed to read plugin storage:', error)
  }
}

refreshPlugins()
void pluginStorage
  .migrate()
  .then(refreshPlugins)
  .catch((error) => {
    logger.error('Failed to migrate plugin storage:', error)
  })
useEventListener(window, 'storage', (event) => {
  if (
    event.storageArea === localStorage &&
    (event.key === null ||
      event.key === PLUGIN_STORAGE_KEY ||
      (event.key === 'tempad-dev' && localStorage.getItem(PLUGIN_STORAGE_KEY) === null))
  ) {
    // Events can arrive after a newer write. Read the durable state, not newValue.
    refreshPlugins()
  }
})

export async function savePlugin(source: string, plugin: PluginData | null): Promise<void> {
  try {
    await pluginStorage.save(source, plugin)
    publishPlugins(pluginStorage.read())
  } catch (error) {
    if (error instanceof CorruptPluginStorageError) pluginStorageCorrupted.value = true
    throw error
  }
}

export async function resetPlugins(): Promise<void> {
  const reset = await pluginStorage.resetCorruptRecord()
  publishPlugins(pluginStorage.read())
  if (reset) options.value.activePluginSource = null
}

export const runtimeMode = shallowRef<'standard' | 'unavailable'>('standard')
export const layoutReady = shallowRef(false)
export const selection = shallowRef<readonly SceneNode[]>([])
export const selectionRevision = shallowRef(0)
export const selectionDirty = shallowRef(false)
// A selection can have many layers, but code, library and links describe just one.
export const selectedNode = computed(() =>
  selection.value.length === 1 ? selection.value[0]! : null
)
export const selectedTemPadComponent = computed(() => {
  // Native nodes are mutable even while the selected IDs stay unchanged.
  void selectionRevision.value
  const node = selectedNode.value
  return node ? getTemPadComponent(node) : null
})

export const activePlugin = computedAsync(async () => {
  if (!options.value.activePluginSource) {
    return null
  }

  return plugins.value[options.value.activePluginSource]
}, null)
