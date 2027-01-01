import type { FigmaSession } from '@tempad-dev/shared'

/** A branch URL identifies the active document even when the API returns its parent file key. */
export function readFigmaFileKey(api: Pick<PluginAPI, 'fileKey'>): string | null {
  const pathname = globalThis.location?.pathname
  return (
    pathname?.match(/^\/(?:design|file)\/[^/]+\/branch\/([^/]+)/)?.[1] ||
    api.fileKey ||
    pathname?.match(/^\/(?:design|file)\/([^/]+)/)?.[1] ||
    null
  )
}

export function isDesignEditor(): boolean {
  if (typeof window === 'undefined' || !window.INITIAL_OPTIONS) return false
  const type = window.INITIAL_OPTIONS.editor_type
  if (type !== undefined) return type === 'design'

  // Same-document navigation from Files leaves the file browser's bootstrap in place.
  const api = window.figma
  const location = globalThis.location
  return (
    api?.editorType === 'figma' &&
    api.mode === 'default' &&
    !!api.currentPage &&
    !!api.fileKey &&
    location?.pathname.match(/^\/design\/([^/]+)/)?.[1] === api.fileKey &&
    new URLSearchParams(location.search).get('m') !== 'dev'
  )
}

export function readFigmaSession(sessionId: string, busy: boolean): FigmaSession | null {
  try {
    const api = window.figma
    if (!api?.currentPage) return null
    const fileKey = readFigmaFileKey(api)
    if (!fileKey) return null
    return {
      sessionId,
      fileKey,
      fileName: (api.root.name || document.title).slice(0, 256),
      pageId: api.currentPage.id,
      busy
    }
  } catch {
    return null
  }
}
