import { useResizeObserver } from '@vueuse/core'
import { onScopeDispose, shallowRef, watch, type Ref } from 'vue'

import {
  canvasClipStyle,
  canvasRectsOverlap,
  observeCanvasOverlay,
  placeCanvasPopover,
  projectCanvasAnchor,
  selectionActionBounds,
  type CanvasOverlayFrame
} from '@/mcp/canvas-overlay'

type Marker = {
  node: SceneNode
  nodeId: string
  number: number | null
  x: number
  y: number
  occluded: boolean
  lightIcon: boolean
}
type Editor = { node: SceneNode; nodeId: string }
type FeedbackCanvasState = {
  enabled: boolean
  taskId: string
  reviewAnchors: ReadonlyMap<string, string | null>
  fileKey?: string
  canDraft: boolean
  canAdd: boolean
  drafts: readonly { node: SceneNode | null; item: { nodeId: string } }[]
  editor: Editor | null
  batchOpen: boolean
}
type FeedbackCanvasElements = {
  editor: Readonly<Ref<HTMLElement | null>>
  editorInput: Readonly<Ref<HTMLTextAreaElement | null>>
  batch: Readonly<Ref<HTMLElement | null>>
  commentInput: Readonly<Ref<HTMLTextAreaElement | null>>
  batchTrigger: () => Element | null | undefined
}

function linear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function fillsAt(layer: BaseNode, x: number, y: number): readonly Paint[] {
  if (layer.type === 'PAGE') return layer.backgrounds ?? []
  if (!('fills' in layer)) return []
  const box = layer.absoluteBoundingBox
  if (!box || x < box.x || x > box.x + box.width || y < box.y || y > box.y + box.height) return []
  const paints = layer.fills
  return Array.isArray(paints) ? paints : []
}

// Composite solid ancestor fills at the action row without reading back Figma's GPU canvas.
function prefersLightIcon(node: SceneNode, x: number, y: number): boolean {
  let r = 0,
    g = 0,
    b = 0,
    remaining = 1
  for (let layer = node.parent; layer; layer = layer.parent) {
    const paints = remaining ? fillsAt(layer, x, y) : []
    for (let i = paints.length - 1; i >= 0 && remaining; i--) {
      const paint = paints[i]!
      if (paint.type !== 'SOLID' || paint.visible === false) continue
      const alpha = remaining * (paint.opacity ?? 1)
      r += paint.color.r * alpha
      g += paint.color.g * alpha
      b += paint.color.b * alpha
      remaining -= alpha
    }
    // Layer opacity applies to the combined contents, including nested frames.
    const opacity = 'opacity' in layer ? layer.opacity : 1
    if (opacity < 1) {
      r *= opacity
      g *= opacity
      b *= opacity
      remaining = 1 - (1 - remaining) * opacity
    }
  }
  const luminance =
    0.2126 * linear(r + remaining) + 0.7152 * linear(g + remaining) + 0.0722 * linear(b + remaining)
  // The two Agent blues (#007be5 and #80caff) have equal contrast at this luminance.
  return luminance < 0.33286
}

// Canvas interaction owns no draft storage or delivery state.
export function useFeedbackCanvas(
  readState: () => FeedbackCanvasState,
  elements: FeedbackCanvasElements,
  onPageChange: () => void
) {
  const editorMultiline = shallowRef(false)
  const commentMultiline = shallowRef(false)
  const editorHeight = shallowRef(220)
  const batchHeight = shallowRef(320)
  useResizeObserver(elements.editor, () => {
    editorHeight.value = elements.editor.value?.offsetHeight ?? 220
  })
  useResizeObserver(elements.batch, () => {
    batchHeight.value = elements.batch.value?.offsetHeight ?? 320
  })

  const projection = shallowRef<{
    clip: ReturnType<typeof canvasClipStyle>
    markers: Marker[]
    editor: { left: string; top: string; width: string; maxHeight: string } | null
    batch: { left: string; top: string; width: string; maxHeight: string } | null
  } | null>(null)
  let previousProjection = ''
  let previousPage = ''
  let editorAnchor: { editor: Editor; readyForDev: boolean; dx: number; dy: number } | null = null
  function updateProjection(frame: CanvasOverlayFrame | null): void {
    const state = readState()
    if (!state.enabled || !frame || (frame.fileKey && frame.fileKey !== state.fileKey)) {
      projection.value = null
      previousProjection = ''
      return
    }
    const pageKey = `${frame.fileKey}/${frame.pageId}`
    if (previousPage !== pageKey) {
      previousPage = pageKey
      onPageChange()
    }
    editorMultiline.value = (elements.editorInput.value?.offsetHeight ?? 28) > 28
    commentMultiline.value = (elements.commentInput.value?.offsetHeight ?? 28) > 28
    const { canvas, pageId, bounds, zoom, hasReadyForDevAction, tooltips } = frame
    const selected = frame.selectedNode
    let selectionOwner: string | null | undefined
    function project(node: SceneNode) {
      try {
        if (node.removed) return null
        let current: BaseNode | null = node
        while (current && current.type !== 'PAGE') {
          if ('visible' in current && !current.visible) return null
          if (node === selected) {
            // A shared anchor or multiple enclosing reviews leave the choice unresolved.
            const owner = state.reviewAnchors.get(current.id)
            if (owner !== undefined) selectionOwner = selectionOwner === undefined ? owner : null
          }
          current = current.parent
        }
        if (current?.id !== pageId) return null
        const box = node.absoluteBoundingBox
        return box && projectCanvasAnchor(box, bounds, zoom)
      } catch {
        return null
      }
    }
    const selectionRect = selected && project(selected)
    const nativeControls =
      selectionRect && selectionActionBounds(selectionRect, hasReadyForDevAction)
    const { editor } = state
    const editorRect =
      editor && (editor.nodeId === selected?.id ? selectionRect : project(editor.node))
    if (editorAnchor && editorAnchor.editor !== editor) editorAnchor = null
    const markers: Marker[] = []
    const size = 16
    function markerPoint(actions: { x: number; y: number }) {
      return {
        x: Math.max(8, Math.min(actions.x - 18, canvas.width - size - 8)),
        y: Math.max(8, Math.min(actions.y, canvas.height - size - 8))
      }
    }
    function add(node: SceneNode, number: number | null): void {
      const isSelected = node.id === selected?.id
      const editing = node.id === editor?.nodeId
      const rect = isSelected ? selectionRect : editing ? editorRect : project(node)
      if (
        !rect ||
        rect.x + rect.width < 0 ||
        rect.y + rect.height < 0 ||
        rect.x > canvas.width ||
        rect.y > canvas.height
      )
        return
      const actions = isSelected && nativeControls ? nativeControls : selectionActionBounds(rect)
      const point = markerPoint(actions)
      const { x, y } = point
      // Nested elements can share a corner. Keep their numbered targets independently clickable.
      while (
        (nativeControls &&
          canvasRectsOverlap({ ...point, width: size, height: size }, nativeControls)) ||
        markers.some(
          (marker) => Math.abs(marker.x - point.x) < 30 && Math.abs(marker.y - point.y) < 30
        )
      ) {
        if (point.y + size + 40 <= canvas.height) point.y += 32
        else if (point.x >= 40) {
          point.x -= 32
          point.y = Math.max(8, point.y - 32)
        } else return
      }
      // The selection and its native actions can disappear while a draft stays open.
      if (editing && !editorAnchor) {
        editorAnchor = {
          editor,
          readyForDev: isSelected && !!hasReadyForDevAction,
          dx: point.x - x,
          dy: point.y - y
        }
      }
      const occluded = (tooltips ?? []).some((tooltip) =>
        canvasRectsOverlap(
          { x: canvas.left + point.x, y: canvas.top + point.y, width: size, height: size },
          tooltip
        )
      )
      const lightIcon =
        number === null &&
        !occluded &&
        prefersLightIcon(
          node,
          bounds.x + (point.x + size / 2) / zoom,
          bounds.y + (point.y + size / 2) / zoom
        )
      markers.push({ node, nodeId: node.id, number, ...point, occluded, lightIcon })
    }
    state.drafts.forEach((draft, index) => {
      if (draft.node) add(draft.node, index + 1)
    })
    if (
      state.canAdd &&
      selected &&
      selectionRect &&
      selectionOwner === state.taskId &&
      !state.drafts.some((draft) => draft.item.nodeId === selected.id)
    )
      add(selected, null)
    const target =
      editorRect && markerPoint(selectionActionBounds(editorRect, editorAnchor?.readyForDev))
    if (target && editorAnchor) {
      target.x += editorAnchor.dx
      target.y += editorAnchor.dy
    }
    const width = Math.max(0, Math.min(300, canvas.width - 16))
    const popup =
      target &&
      placeCanvasPopover(
        { ...target, width: size, height: size },
        { width, height: Math.min(editorHeight.value, Math.max(0, canvas.height - 16)) },
        canvas
      )
    const editorPosition = popup
      ? {
          left: `${popup.x}px`,
          top: `${popup.y}px`,
          width: `${width}px`,
          maxHeight: `${canvas.height - 16}px`
        }
      : null
    const trigger = state.batchOpen ? elements.batchTrigger() : null
    const anchor = (trigger?.closest('.tp-design-feedback') ?? trigger)?.getBoundingClientRect()
    const below = (anchor?.bottom ?? 0) - canvas.top + 8
    const above = (anchor?.top ?? 0) - canvas.top - batchHeight.value - 8
    const batchPosition = anchor?.width
      ? {
          left: `${Math.max(8, Math.min(anchor.right - canvas.left - width, canvas.width - width - 8))}px`,
          top: `${Math.max(8, Math.min(below + batchHeight.value <= canvas.height - 8 ? below : above, canvas.height - batchHeight.value - 8))}px`,
          width: `${width}px`,
          maxHeight: `${canvas.height - 16}px`
        }
      : null
    const next = {
      clip: canvasClipStyle(canvas),
      markers,
      editor: editorPosition,
      batch: batchPosition
    }
    const serialized = JSON.stringify({
      ...next,
      markers: markers.map(({ node: _node, ...marker }) => marker)
    })
    if (serialized !== previousProjection) {
      projection.value = next
      previousProjection = serialized
    }
  }

  let stopObserving: (() => void) | undefined
  watch(
    () => {
      const state = readState()
      return (
        state.enabled &&
        (state.canDraft || state.drafts.length > 0 || !!state.editor || state.batchOpen)
      )
    },
    (observe) => {
      stopObserving?.()
      stopObserving = observe ? observeCanvasOverlay(updateProjection) : undefined
      previousProjection = ''
      if (!observe) projection.value = null
    },
    { immediate: true }
  )

  function reset(): void {
    previousProjection = ''
    previousPage = ''
    projection.value = null
  }

  function syncDraftMarkers(): void {
    if (!projection.value) return
    const drafts = readState().drafts
    // Remove sent markers before releasing their fade, even between idle canvas measurements.
    projection.value = {
      ...projection.value,
      markers: projection.value.markers.flatMap((marker) => {
        if (marker.number === null) return marker
        const index = drafts.findIndex((draft) => draft.item.nodeId === marker.nodeId)
        return index < 0 ? [] : { ...marker, number: index + 1 }
      })
    }
    previousProjection = ''
  }

  onScopeDispose(() => stopObserving?.())

  return {
    projection,
    editorMultiline,
    commentMultiline,
    reset,
    syncDraftMarkers
  }
}
