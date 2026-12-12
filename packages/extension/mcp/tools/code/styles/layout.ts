import { toDecimalPlace } from '@/utils/number'

import type { GetCodeCacheContext } from '../cache'
import type { AutoLayoutLike, StyleMap } from './types'

import { getNodeSemanticsCached } from '../cache'
import { getInferredAutoLayout, resolveParentLayoutMode } from '../layout-parent'

export function mergeInferredAutoLayout(
  expandedStyle: StyleMap,
  node?: SceneNode,
  ctx?: GetCodeCacheContext
): StyleMap {
  if (!node) return expandedStyle
  // Respect explicit grid layout from Figma; don't overwrite with inferred flex.
  const display = expandedStyle.display
  if (display === 'grid' || display === 'inline-grid') {
    return expandedStyle
  }

  const source = getAutoLayoutSource(node, ctx)
  if (!source || source.layoutMode === 'NONE' || !source.layoutMode) {
    return expandedStyle
  }

  const merged: StyleMap = expandedStyle

  if (!merged.display?.includes('flex')) {
    merged.display = 'flex'
  }
  if (!merged['flex-direction']) {
    merged['flex-direction'] = source.layoutMode === 'HORIZONTAL' ? 'row' : 'column'
  }

  if (typeof source.itemSpacing === 'number' && !hasGap(merged)) {
    merged.gap = `${toDecimalPlace(source.itemSpacing)}px`
  }

  const justify = mapAxisAlignToCss(source.primaryAxisAlignItems)
  if (justify && !merged['justify-content']) {
    merged['justify-content'] = justify
  }

  const align = mapAxisAlignToCss(source.counterAxisAlignItems)
  if (align && !merged['align-items']) {
    merged['align-items'] = align
  }

  if (hasPadding(merged)) {
    return merged
  }

  if (typeof source.paddingTop === 'number') {
    merged['padding-top'] = `${toDecimalPlace(source.paddingTop)}px`
  }
  if (typeof source.paddingRight === 'number') {
    merged['padding-right'] = `${toDecimalPlace(source.paddingRight)}px`
  }
  if (typeof source.paddingBottom === 'number') {
    merged['padding-bottom'] = `${toDecimalPlace(source.paddingBottom)}px`
  }
  if (typeof source.paddingLeft === 'number') {
    merged['padding-left'] = `${toDecimalPlace(source.paddingLeft)}px`
  }

  return merged
}

export function inferResizingStyles(
  style: StyleMap,
  node?: SceneNode,
  parent?: SceneNode,
  ctx?: GetCodeCacheContext
): StyleMap {
  if (!node) return style

  const layout = ctx ? getNodeSemanticsCached(node, ctx).layout : node
  const horizontal = 'layoutSizingHorizontal' in layout && layout.layoutSizingHorizontal
  const vertical = 'layoutSizingVertical' in layout && layout.layoutSizingVertical
  if (!horizontal && !vertical) return style

  const mode = resolveParentLayoutMode(parent, ctx)
  const row = mode === 'HORIZONTAL'
  if (
    ('layoutAlign' in layout && layout.layoutAlign === 'STRETCH') ||
    (mode && (row ? vertical : horizontal) === 'FILL')
  ) {
    style['align-self'] ||= 'stretch'
  }
  if (horizontal === 'HUG') style.width = 'max-content'
  if (vertical === 'HUG') style.height = 'max-content'

  if (
    (!row && mode !== 'VERTICAL') ||
    style.position === 'absolute' ||
    ('layoutPositioning' in layout && layout.layoutPositioning === 'ABSOLUTE')
  ) {
    return style
  }

  // A flex item's automatic minimum can exceed the space allocated by FILL.
  if ((row ? horizontal : vertical) === 'FILL') {
    style[row ? 'min-width' : 'min-height'] ||= '0'
  }
  // max-content needs a finite line box for ellipsis or clamping to take effect.
  if (
    horizontal === 'HUG' &&
    node.type === 'TEXT' &&
    (style['text-overflow'] === 'ellipsis' || Number(style['-webkit-line-clamp']) > 0)
  ) {
    style['max-width'] ||= '100%'
  }
  return style
}

function getAutoLayoutSource(
  node: SceneNode,
  ctx?: GetCodeCacheContext
): AutoLayoutLike | undefined {
  const semantics = ctx ? getNodeSemanticsCached(node, ctx) : null
  const layoutMode =
    semantics?.layout.layoutMode ?? ('layoutMode' in node ? node.layoutMode : undefined)

  if (layoutMode && layoutMode !== 'NONE') {
    return semantics
      ? buildAutoLayoutSource(layoutMode, semantics)
      : readLiveAutoLayoutSource(node, layoutMode)
  }

  return getInferredAutoLayout(node, ctx) ?? undefined
}

function buildAutoLayoutSource(
  layoutMode: AutoLayoutLike['layoutMode'],
  semantics: ReturnType<typeof getNodeSemanticsCached>
): AutoLayoutLike {
  return {
    layoutMode: layoutMode ?? undefined,
    itemSpacing: semantics.layout.itemSpacing ?? undefined,
    primaryAxisAlignItems: semantics.layout.primaryAxisAlignItems ?? undefined,
    counterAxisAlignItems: semantics.layout.counterAxisAlignItems ?? undefined,
    paddingTop: semantics.layout.paddingTop ?? undefined,
    paddingRight: semantics.layout.paddingRight ?? undefined,
    paddingBottom: semantics.layout.paddingBottom ?? undefined,
    paddingLeft: semantics.layout.paddingLeft ?? undefined
  }
}

function readLiveAutoLayoutSource(
  node: SceneNode,
  layoutMode?: AutoLayoutLike['layoutMode'] | null
): AutoLayoutLike {
  return {
    layoutMode: layoutMode ?? undefined,
    itemSpacing: 'itemSpacing' in node ? node.itemSpacing : undefined,
    primaryAxisAlignItems: 'primaryAxisAlignItems' in node ? node.primaryAxisAlignItems : undefined,
    counterAxisAlignItems: 'counterAxisAlignItems' in node ? node.counterAxisAlignItems : undefined,
    paddingTop: 'paddingTop' in node ? node.paddingTop : undefined,
    paddingRight: 'paddingRight' in node ? node.paddingRight : undefined,
    paddingBottom: 'paddingBottom' in node ? node.paddingBottom : undefined,
    paddingLeft: 'paddingLeft' in node ? node.paddingLeft : undefined
  }
}

function mapAxisAlignToCss(value?: string): string | undefined {
  const map: Record<string, string> = {
    MIN: 'flex-start',
    MAX: 'flex-end',
    CENTER: 'center',
    SPACE_BETWEEN: 'space-between',
    STRETCH: 'stretch'
  }
  return value ? map[value] : undefined
}

function hasGap(s: StyleMap) {
  return !!(s.gap || s['row-gap'] || s['column-gap'])
}

function hasPadding(s: StyleMap) {
  return !!(
    s.padding ||
    s['padding-top'] ||
    s['padding-right'] ||
    s['padding-bottom'] ||
    s['padding-left']
  )
}
