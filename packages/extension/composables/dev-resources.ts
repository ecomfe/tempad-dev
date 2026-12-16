import type { MaybeRefOrGetter } from 'vue'

import { computed, reactive, toValue, watchEffect } from 'vue'

import { bytesToBase64 } from '@/mcp/encoding'
import { selectionRevision } from '@/ui/state'

const devResourcesCache = reactive(new WeakMap<SceneNode, DevResourceWithNodeId[]>())
const inflightDevResources = new WeakMap<SceneNode, number>()

const faviconCache = reactive<Map<string, string | null>>(new Map())
const inflightFavicons = new Map<string, Promise<void>>()

const FAVICON_PROXY_ENDPOINT = 'https://www.figma.com/api/favicon_for_url_proxy?url='

export type DevResourceLink = {
  name: string
  url: string
  favicon: string | null
  inherited: boolean
}

async function getFavicon(url: string) {
  try {
    const response = await fetch(FAVICON_PROXY_ENDPOINT + encodeURIComponent(url))
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const { meta } = await response.json()
    return `data:image/png;base64,${bytesToBase64(new Uint8Array(meta))}`
  } catch {
    return null
  }
}

export function useDevResourceLinks(nodeSource: MaybeRefOrGetter<SceneNode | null | undefined>) {
  const nodeRef = computed(() => toValue(nodeSource) ?? null)

  const links = computed<DevResourceLink[]>(() => {
    const node = nodeRef.value
    if (!node) {
      return []
    }

    void selectionRevision.value
    const documentationLinks = getDocumentationLinks(node)
    const resources = devResourcesCache.get(node) ?? []

    const docLinks = documentationLinks.map(({ uri }) => toLink('Documentation', uri))
    const resourceLinks = [...resources]
      .sort((a, b) => Number(Boolean(b.inheritedNodeId)) - Number(Boolean(a.inheritedNodeId)))
      .map(({ name, url, inheritedNodeId }) => toLink(name, url, inheritedNodeId != null))

    return [...docLinks, ...resourceLinks]
  })

  watchEffect(() => {
    const node = nodeRef.value
    if (!node) {
      return
    }

    void refreshDevResourceLinks(node, selectionRevision.value)
  })

  watchEffect(() => {
    const node = nodeRef.value
    if (!node) {
      return
    }

    for (const { url } of links.value) {
      if (url && !faviconCache.has(url)) {
        ensureFavicon(url)
      }
    }
  })

  return links
}

async function refreshDevResourceLinks(node: SceneNode, revision: number) {
  if (inflightDevResources.get(node) === revision) return
  inflightDevResources.set(node, revision)
  try {
    const resources = await node.getDevResourcesAsync()
    if (inflightDevResources.get(node) === revision) devResourcesCache.set(node, resources)
  } catch {
    // Keep the last successful links when a read fails.
  } finally {
    if (inflightDevResources.get(node) === revision) inflightDevResources.delete(node)
  }
}

function ensureFavicon(url: string) {
  if (faviconCache.has(url) || inflightFavicons.has(url)) {
    return
  }

  async function request() {
    try {
      const favicon = await getFavicon(url)
      faviconCache.set(url, favicon)
    } finally {
      inflightFavicons.delete(url)
    }
  }

  inflightFavicons.set(url, request())
}

function toLink(name: string, url: string, inherited: boolean = false): DevResourceLink {
  return {
    name,
    url,
    favicon: url ? (faviconCache.get(url) ?? null) : null,
    inherited
  }
}

function getDocumentationLinks(node: SceneNode): readonly DocumentationLink[] {
  if (node.type !== 'INSTANCE' && node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') {
    return []
  }
  if (node.type === 'COMPONENT_SET') return node.documentationLinks

  let currentNode = node

  if (currentNode.type === 'INSTANCE' && currentNode.mainComponent) {
    currentNode = currentNode.mainComponent
  }

  if (currentNode.type === 'COMPONENT') {
    if (currentNode.documentationLinks.length > 0) {
      return currentNode.documentationLinks
    } else if (currentNode.parent && currentNode.parent.type === 'COMPONENT_SET') {
      return currentNode.parent.documentationLinks
    }
  }

  return []
}
