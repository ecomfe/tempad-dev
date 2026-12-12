import type {
  CanvasFigmaEffect,
  CanvasFigmaLayoutGrid,
  CanvasFigmaPaint,
  CanvasFigmaShaderPropertyValue,
  CanvasVariableValue,
  DesignSystemCatalogCollection,
  DesignSystemCatalogComponent,
  DesignSystemCatalogShader,
  DesignSystemCatalogStyle,
  DesignSystemCatalogVariable,
  GetDesignSystemParametersInput,
  DesignSystemResourcesResult,
  DesignSystemFontsResult,
  DesignSystemPagesResult,
  GetDesignSystemResult
} from '@tempad-dev/shared'

import {
  MCP_GET_DESIGN_SYSTEM_TIMEOUT_MS,
  MCP_TOOL_INLINE_BUDGET_BYTES,
  MCP_TOOL_TIMEOUT_MS,
  buildGetDesignSystemToolResult,
  measureToolResultBudgetBytes,
  utf8Bytes
} from '@tempad-dev/shared'

import { compareText } from '@/utils/string'

import {
  getContainingPage,
  getLocalStyles,
  getLocalVariableCollections,
  getLocalVariables,
  getNodeById,
  getVariableById,
  getVariableCollectionById
} from '../local-resources'
import { withNativeReadDeadline } from '../read-deadline'
import { collectVariableAliasIds } from '../variable-references'
import {
  CANVAS_KEY_NAMESPACE,
  CANVAS_STYLE_KEY_NAME,
  CANVAS_VARIABLE_COLLECTION_KEY_NAME,
  CANVAS_VARIABLE_KEY_NAME,
  CANVAS_VARIABLE_MODE_KEYS_NAME,
  parseVariableModeKeys,
  readAuthoringKey
} from './canvas/identity'
import {
  readCatalogScope,
  registerDesignSystemCatalog,
  requireDesignSystemCatalog,
  type CatalogCollection,
  type CatalogComponent,
  type CatalogComponentProperty,
  type CatalogEntry,
  type DesignSystemCatalog
} from './design-system-catalog'
import { queryAvailableFonts } from './fonts'

const TARGET_BYTES = 16 * 1024
const MAX_SUMMARY_LENGTH = 240
const MAX_DETAIL_TEXT_LENGTH = 2_000
const MAX_CATALOG_PROPERTIES = 32
const MAX_CATALOG_OPTIONS = 32
const MAX_DETAIL_OPTIONS = 128
const MAX_COMPONENT_VARIANTS = 128
const MAX_ANATOMY_NODES = 64
const MAX_ANATOMY_VISITS = 512

function boundedText(value: string | undefined, maxLength = MAX_DETAIL_TEXT_LENGTH) {
  const text = value?.replaceAll(/\s+/g, ' ').trim()
  if (!text || text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 1).trimEnd()}…`
}

function sortByName<T extends { name: string }>(items: T[]): T[] {
  return items.toSorted((left, right) => compareText(left.name, right.name))
}

function modeAuthoringKeys(
  collection: VariableCollection,
  warnings: string[]
): Map<string, string> {
  if (typeof collection.getSharedPluginData !== 'function') return new Map()
  const raw = collection.getSharedPluginData(CANVAS_KEY_NAMESPACE, CANVAS_VARIABLE_MODE_KEYS_NAME)
  const keys = parseVariableModeKeys(raw, collection.modes)
  if (!keys) {
    if (!warnings.includes('Some variable authoring identities could not be read.')) {
      warnings.push('Some variable authoring identities could not be read.')
    }
    return new Map()
  }
  return new Map([...keys].map(([key, id]) => [id, key]))
}

async function readOrNull<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

function describeVariableAlias(alias: VariableAlias): { id: string } {
  return { id: alias.id }
}

function isSupportedVariable(variable: Variable): variable is Variable & {
  resolvedType: Extract<CatalogEntry, { kind: 'variable' }>['resolvedType']
} {
  return (
    variable.resolvedType === 'BOOLEAN' ||
    variable.resolvedType === 'COLOR' ||
    variable.resolvedType === 'FLOAT' ||
    variable.resolvedType === 'STRING'
  )
}

function describeVariableValue(value: VariableValue): CanvasVariableValue | undefined {
  if (typeof value === 'object' && 'color' in value) return undefined
  if (typeof value !== 'object' || !('type' in value)) return value
  return value.type === 'VARIABLE_ALIAS' ? { variable: describeVariableAlias(value) } : undefined
}

function describeVariableValues(
  values: Record<string, VariableValue>,
  warnings: string[]
): Record<string, CanvasVariableValue> {
  return Object.fromEntries(
    Object.entries(values).flatMap(([modeId, value]) => {
      const described = describeVariableValue(value)
      if (described === undefined) {
        const warning = 'Unsupported variable values were omitted from mode definitions.'
        if (!warnings.includes(warning)) warnings.push(warning)
      }
      return described === undefined ? [] : [[modeId, described]]
    })
  )
}

function componentProperties(definitions: ComponentPropertyDefinitions) {
  const entries = Object.entries(definitions).map(([name, definition]) => {
    const options =
      definition.type === 'VARIANT'
        ? definition.variantOptions
        : definition.preferredValues?.map((value) => value.key)
    const defaultVariableId = definition.boundVariables?.defaultValue?.id
    const description = boundedText(definition.description)
    return [
      name,
      {
        type: definition.type,
        defaultValue: definition.defaultValue,
        ...(options?.length ? { options } : {}),
        ...(definition.preferredValues?.length
          ? { preferredValues: definition.preferredValues.slice(0, MAX_DETAIL_OPTIONS) }
          : {}),
        ...(description ? { description } : {}),
        ...(definition.slotSettings ? { slotSettings: definition.slotSettings } : {}),
        ...(defaultVariableId ? { defaultVariableId } : {})
      }
    ] as const
  })
  return entries.length ? Object.fromEntries(entries) : undefined
}

function documentationUris(
  resource: Pick<PublishableMixin, 'documentationLinks'>
): string[] | undefined {
  const uris = resource.documentationLinks.map(({ uri }) => uri)
  return uris.length ? uris : undefined
}

function describeComponent(component: ComponentNode, page: Pick<PageNode, 'id' | 'name'>) {
  const componentSet = component.parent?.type === 'COMPONENT_SET' ? component.parent : null
  const definitions =
    componentSet?.componentPropertyDefinitions ?? component.componentPropertyDefinitions
  const properties = componentProperties(definitions)
  const description = boundedText(component.description)
  const descriptionMarkdown = boundedText(component.descriptionMarkdown)
  const documentationLinks = documentationUris(component)
  const componentSetDescription = boundedText(componentSet?.description)
  const componentSetDescriptionMarkdown = boundedText(componentSet?.descriptionMarkdown)
  const componentSetDocumentationLinks = componentSet ? documentationUris(componentSet) : undefined
  const variantValues = component.variantProperties
  return {
    id: component.id,
    key: component.key,
    name: component.name,
    pageId: page.id,
    pageName: page.name,
    ...(description ? { description } : {}),
    ...(descriptionMarkdown ? { descriptionMarkdown } : {}),
    ...(documentationLinks ? { documentationLinks } : {}),
    width: component.width,
    height: component.height,
    ...(componentSet
      ? {
          componentSetId: componentSet.id,
          componentSetKey: componentSet.key,
          componentSetName: componentSet.name,
          ...(componentSetDescription ? { componentSetDescription } : {}),
          ...(componentSetDescriptionMarkdown ? { componentSetDescriptionMarkdown } : {}),
          ...(componentSetDocumentationLinks ? { componentSetDocumentationLinks } : {}),
          ...(componentSet.defaultVariant.id === component.id ? { isDefaultVariant: true } : {}),
          ...(variantValues ? { variantValues } : {})
        }
      : {}),
    ...(properties ? { properties } : {}),
    remote: component.remote
  }
}

async function collectComponents(warnings: string[], checkpoint: () => void, pageId?: string) {
  const components: ReturnType<typeof describeComponent>[] = []
  let unreadablePages = 0
  let unreadableComponents = 0
  const readComponents = (page: PageNode) => {
    const nodes = page.findAllWithCriteria({ types: ['COMPONENT'] })
    for (const component of nodes) {
      checkpoint()
      try {
        components.push(describeComponent(component, page))
      } catch {
        unreadableComponents++
      }
    }
  }
  const reportUnreadableComponents = () => {
    if (unreadableComponents)
      warnings.push(
        `${unreadableComponents} component definitions could not be read and were skipped.`
      )
  }
  let pages: readonly PageNode[]
  try {
    pages = figma.root.children
  } catch {
    if (pageId && pageId !== figma.currentPage.id) {
      throw new Error('Figma page list could not be read in the current context.')
    }
    pages = [figma.currentPage]
    if (!pageId) {
      warnings.push(
        'Page list could not be read; component discovery was limited to the current page.'
      )
    }
  }
  if (pageId) {
    const page = pages.find((candidate) => candidate.id === pageId)
    if (!page) throw new Error(`Page "${pageId}" does not exist in this file.`)
    if (page.id !== figma.currentPage.id) await page.loadAsync()
    checkpoint()
    readComponents(page)
    reportUnreadableComponents()
    return components
  }
  for (const page of pages) {
    checkpoint()
    try {
      readComponents(page)
    } catch {
      checkpoint()
      unreadablePages += 1
    }
  }
  reportUnreadableComponents()
  if (unreadablePages) {
    const loadedPages = pages.length - unreadablePages
    warnings.push(
      `Component definitions were read from ${loadedPages} accessible ${loadedPages === 1 ? 'page' : 'pages'}; ${unreadablePages} ${unreadablePages === 1 ? 'page was' : 'pages were'} skipped rather than loaded.`
    )
  }
  if (pages.some((page) => page.id !== figma.currentPage.id)) {
    warnings.push(
      'Component discovery on other pages may be incomplete; pass pageId to load and scan a page exactly.'
    )
  }
  return components
}

function queryPages(cursor = 0): DesignSystemPagesResult {
  let pages: readonly PageNode[]
  try {
    pages = figma.root.children
  } catch {
    throw new Error('Figma page list could not be read in the current context.')
  }
  if (cursor && cursor >= pages.length) throw new Error(`Unknown page cursor ${cursor}.`)
  const nextCursor = cursor + 32
  return {
    scope: 'pages',
    pages: pages.slice(cursor, nextCursor).map((page, index) => ({
      id: page.id,
      name: boundedText(page.name, 120) ?? '',
      index: cursor + index,
      active: page.id === figma.currentPage.id
    })),
    ...(nextCursor < pages.length ? { nextCursor } : {})
  }
}

async function collectVariables(
  referencedDefinitionIds: Set<string>,
  warnings: string[],
  checkpoint: () => void
) {
  try {
    const [localVariables, localCollections] = await Promise.all([
      getLocalVariables(),
      getLocalVariableCollections()
    ])
    checkpoint()
    const variablesById = new Map(localVariables.map((variable) => [variable.id, variable]))
    const referencedVariableIds = new Set([
      ...referencedDefinitionIds,
      ...localCollections.flatMap((collection) => collection.variableIds)
    ])
    for (const variable of localVariables) {
      collectVariableAliasIds(variable.valuesByMode, referencedVariableIds)
    }
    for (const collection of localCollections) {
      if (collection.isExtension) {
        collectVariableAliasIds(
          (collection as unknown as ExtendedVariableCollection).variableOverrides,
          referencedVariableIds
        )
      }
    }

    const attemptedVariableIds = new Set(variablesById.keys())
    let pendingVariableIds = [...referencedVariableIds].filter(
      (id) => !attemptedVariableIds.has(id)
    )
    let unreadableVariable = false
    while (pendingVariableIds.length) {
      checkpoint()
      pendingVariableIds.forEach((id) => attemptedVariableIds.add(id))
      const remoteVariables = await Promise.all(
        pendingVariableIds.map((id) => readOrNull(() => getVariableById(id)))
      )
      checkpoint()
      const aliasIds = new Set<string>()
      for (const variable of remoteVariables) {
        if (!variable) {
          unreadableVariable = true
          continue
        }
        variablesById.set(variable.id, variable)
        collectVariableAliasIds(variable.valuesByMode, aliasIds)
      }
      pendingVariableIds = [...aliasIds].filter((id) => !attemptedVariableIds.has(id))
    }
    if (unreadableVariable) {
      warnings.push('Some referenced variables could not be read.')
    }

    const variables = [...variablesById.values()]
    const supportedVariables = variables.filter(isSupportedVariable)
    if (supportedVariables.length !== variables.length) {
      warnings.push(
        'Variables with unsupported types were skipped; only BOOLEAN, COLOR, FLOAT, and STRING are supported.'
      )
    }
    const collectionsById = new Map(
      localCollections.map((collection) => [collection.id, collection])
    )
    const remoteCollectionIds = [
      ...new Set(
        variables
          .map((variable) => variable.variableCollectionId)
          .filter((id) => !collectionsById.has(id))
      )
    ]
    checkpoint()
    const remoteCollections = await Promise.all(
      remoteCollectionIds.map((id) => readOrNull(() => getVariableCollectionById(id)))
    )
    checkpoint()
    for (const collection of remoteCollections) {
      if (collection) collectionsById.set(collection.id, collection)
    }

    return {
      variables: supportedVariables.map((variable) => {
        const description = boundedText(variable.description)
        const scopes = variable.scopes?.map(String)
        const variableAuthoringKey = readAuthoringKey(variable, CANVAS_VARIABLE_KEY_NAME)
        const valuesByMode = describeVariableValues(variable.valuesByMode, warnings)
        return {
          id: variable.id,
          key: variable.key,
          ...(variableAuthoringKey ? { authoringKey: variableAuthoringKey } : {}),
          name: variable.name,
          collectionId: variable.variableCollectionId,
          collectionName:
            collectionsById.get(variable.variableCollectionId)?.name ?? 'Unknown collection',
          ...(description ? { description } : {}),
          remote: variable.remote,
          resolvedType: variable.resolvedType,
          ...(variable.codeSyntax?.WEB ? { codeSyntax: { WEB: variable.codeSyntax.WEB } } : {}),
          ...(scopes?.length ? { scopes } : {}),
          ...(Object.keys(valuesByMode).length ? { valuesByMode } : {})
        }
      }),
      collections: [...collectionsById.values()].map((collection) => {
        const collectionAuthoringKey = readAuthoringKey(
          collection,
          CANVAS_VARIABLE_COLLECTION_KEY_NAME
        )
        const modeKeys = modeAuthoringKeys(collection, warnings)
        const extended = collection.isExtension
          ? (collection as unknown as ExtendedVariableCollection)
          : undefined
        const variableOverrides = extended
          ? Object.fromEntries(
              Object.entries(extended.variableOverrides)
                .filter(([variableId]) => {
                  const variable = variablesById.get(variableId)
                  return !variable || isSupportedVariable(variable)
                })
                .map(([variableId, values]) => [
                  variableId,
                  describeVariableValues(values, warnings)
                ])
            )
          : {}
        return {
          id: collection.id,
          ...(collection.key ? { key: collection.key } : {}),
          ...(collectionAuthoringKey ? { authoringKey: collectionAuthoringKey } : {}),
          name: collection.name,
          remote: collection.remote,
          ...(extended
            ? {
                isExtension: true as const,
                parentVariableCollectionId: extended.parentVariableCollectionId,
                rootVariableCollectionId: extended.rootVariableCollectionId
              }
            : {}),
          modes: collection.modes.map((mode) => ({
            id: mode.modeId,
            ...(modeKeys.get(mode.modeId) ? { authoringKey: modeKeys.get(mode.modeId) } : {}),
            name: mode.name,
            ...(extended
              ? {
                  parentModeId: extended.modes.find(
                    (candidate) => candidate.modeId === mode.modeId
                  )!.parentModeId
                }
              : {})
          })),
          defaultModeId: collection.defaultModeId,
          ...(Object.keys(variableOverrides).length ? { variableOverrides } : {})
        }
      })
    }
  } catch {
    checkpoint()
    warnings.push('Variables could not be read in the current Figma context.')
    return { variables: [], collections: [] }
  }
}

function describeBindings<Field extends string>(
  bindings: Partial<Record<Field, VariableAlias>> | undefined
): Partial<Record<Field, { id: string }>> | undefined {
  const entries = Object.entries(bindings ?? {}).map(([field, alias]) => [
    field,
    describeVariableAlias(alias as VariableAlias)
  ])
  return entries.length
    ? (Object.fromEntries(entries) as Partial<Record<Field, { id: string }>>)
    : undefined
}

function describeTransform(
  transform: Transform
): [[number, number, number], [number, number, number]] {
  return [
    [transform[0][0], transform[0][1], transform[0][2]],
    [transform[1][0], transform[1][1], transform[1][2]]
  ]
}

function describeShaderProperties(
  properties: Record<string, ShaderPropertyValue> | undefined
): Record<string, CanvasFigmaShaderPropertyValue> | undefined {
  const entries = Object.entries(properties ?? {}).map(([id, value]) => [
    id,
    describeShaderValue(value)
  ])
  return entries.length ? Object.fromEntries(entries) : undefined
}

function describePaint(paint: Paint): CanvasFigmaPaint {
  switch (paint.type) {
    case 'SOLID': {
      const { boundVariables, ...fields } = paint
      const variable = boundVariables?.color
      return {
        ...fields,
        ...(variable ? { variables: { color: describeVariableAlias(variable) } } : {})
      }
    }
    case 'GRADIENT_LINEAR':
    case 'GRADIENT_RADIAL':
    case 'GRADIENT_ANGULAR':
    case 'GRADIENT_DIAMOND':
      return {
        ...paint,
        gradientTransform: describeTransform(paint.gradientTransform),
        gradientStops: paint.gradientStops.map(({ boundVariables, ...stop }) => {
          const variable = boundVariables?.color
          return {
            ...stop,
            ...(variable ? { variables: { color: describeVariableAlias(variable) } } : {})
          }
        })
      }
    case 'IMAGE':
      return {
        ...paint,
        ...(paint.imageTransform ? { imageTransform: describeTransform(paint.imageTransform) } : {})
      }
    case 'VIDEO':
      return {
        ...paint,
        ...(paint.videoTransform ? { videoTransform: describeTransform(paint.videoTransform) } : {})
      }
    case 'PATTERN':
      return { ...paint }
    case 'SHADER': {
      const { properties: nativeProperties, ...fields } = paint
      const properties = describeShaderProperties(nativeProperties)
      return {
        ...fields,
        ...(properties ? { properties } : {})
      }
    }
  }
}

function describeEffect(effect: Effect): CanvasFigmaEffect {
  switch (effect.type) {
    case 'DROP_SHADOW':
    case 'INNER_SHADOW': {
      const { boundVariables, ...fields } = effect
      const variables = describeBindings(boundVariables)
      return { ...fields, ...(variables ? { variables } : {}) }
    }
    case 'LAYER_BLUR':
    case 'BACKGROUND_BLUR': {
      const { boundVariables, ...fields } = effect
      const variable = boundVariables?.radius
      return {
        ...fields,
        ...(variable ? { variables: { radius: describeVariableAlias(variable) } } : {})
      }
    }
    case 'NOISE':
    case 'TEXTURE':
    case 'GLASS': {
      const { boundVariables: _boundVariables, ...fields } = effect
      return fields
    }
    case 'SHADER': {
      const { properties: nativeProperties, ...fields } = effect
      const properties = describeShaderProperties(nativeProperties)
      return {
        ...fields,
        ...(properties ? { properties } : {})
      }
    }
  }
}

function describeLayoutGrid(grid: LayoutGrid): CanvasFigmaLayoutGrid {
  if (grid.pattern === 'GRID') {
    const { boundVariables, ...fields } = grid
    const variable = boundVariables?.sectionSize
    return {
      ...fields,
      ...(variable ? { variables: { sectionSize: describeVariableAlias(variable) } } : {})
    }
  }
  const { boundVariables, ...fields } = grid
  const variables = describeBindings(boundVariables)
  return {
    ...fields,
    count: grid.count === Infinity ? 'AUTO' : grid.count,
    ...(variables ? { variables } : {})
  }
}

type LocalStyle = Awaited<ReturnType<typeof getLocalStyles>>[number]

function describeStyle(style: LocalStyle) {
  const description = boundedText(style.description)
  const descriptionMarkdown = boundedText(style.descriptionMarkdown)
  const documentationLinks = documentationUris(style)
  const styleAuthoringKey = readAuthoringKey(style, CANVAS_STYLE_KEY_NAME)
  const metadata = {
    id: style.id,
    key: style.key,
    ...(styleAuthoringKey ? { authoringKey: styleAuthoringKey } : {}),
    name: style.name,
    ...(description ? { description } : {}),
    ...(descriptionMarkdown ? { descriptionMarkdown } : {}),
    ...(documentationLinks ? { documentationLinks } : {}),
    remote: style.remote
  }
  switch (style.type) {
    case 'PAINT':
      return { ...metadata, type: style.type, paints: style.paints.map(describePaint) }
    case 'TEXT': {
      const variables = describeBindings(style.boundVariables)
      return {
        ...metadata,
        type: style.type,
        fontName: style.fontName,
        fontSize: style.fontSize,
        textDecoration: style.textDecoration,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight,
        leadingTrim: style.leadingTrim,
        paragraphIndent: style.paragraphIndent,
        paragraphSpacing: style.paragraphSpacing,
        listSpacing: style.listSpacing,
        hangingPunctuation: style.hangingPunctuation,
        hangingList: style.hangingList,
        textCase: style.textCase,
        ...(variables ? { variables } : {})
      }
    }
    case 'EFFECT':
      return { ...metadata, type: style.type, effects: style.effects.map(describeEffect) }
    case 'GRID':
      return {
        ...metadata,
        type: style.type,
        layoutGrids: style.layoutGrids.map(describeLayoutGrid)
      }
  }
}

async function collectStyles(warnings: string[]): Promise<LocalStyle[]> {
  try {
    return await getLocalStyles()
  } catch {
    warnings.push('Styles could not be read in the current Figma context.')
    return []
  }
}

function describeShaderColor(
  value: RGB | RGBA | VariableAlias
): RGB | RGBA | { variable: { id: string } } {
  if ('type' in value) return { variable: describeVariableAlias(value) }
  return value
}

function describeShaderValue(value: ShaderPropertyValue): CanvasFigmaShaderPropertyValue {
  if (typeof value !== 'object' || value === null) return value
  if ('type' in value && value.type === 'VARIABLE_ALIAS') {
    return { variable: describeVariableAlias(value) }
  }
  if ('color' in value) {
    return {
      ...value,
      color: describeShaderColor(value.color)
    }
  }
  if ('stops' in value) {
    return {
      stops: value.stops.map((stop) => ({
        position: stop.position,
        color: describeShaderColor(stop.color)
      }))
    }
  }
  return value as CanvasFigmaShaderPropertyValue
}

function describeShader(shader: Shader) {
  const propertyEntries = Object.entries(shader.propertyDefinitions ?? {}).map(
    ([id, definition]) => {
      const description = definition.description?.trim()
      return [
        id,
        {
          name: definition.name,
          type: definition.type,
          ...(description ? { description } : {}),
          ...(definition.defaultValue === undefined
            ? {}
            : { defaultValue: describeShaderValue(definition.defaultValue) })
        }
      ] as const
    }
  )
  return {
    id: shader.id,
    name: shader.name,
    type: shader.type,
    imported: shader.imported,
    ...(propertyEntries.length ? { propertyDefinitions: Object.fromEntries(propertyEntries) } : {})
  }
}

async function collectShaders(warnings: string[]): Promise<Shader[]> {
  try {
    const shaders = await figma.listAvailableShaders()
    return shaders
  } catch {
    warnings.push('Shaders could not be read in the current Figma context.')
    return []
  }
}

function collectStyleVariableIds(styles: LocalStyle[], ids: Set<string>): void {
  for (const style of styles) {
    collectVariableAliasIds(style.boundVariables, ids)
    switch (style.type) {
      case 'PAINT':
        collectVariableAliasIds(style.paints, ids)
        break
      case 'EFFECT':
        collectVariableAliasIds(style.effects, ids)
        break
      case 'GRID':
        collectVariableAliasIds(style.layoutGrids, ids)
        break
    }
  }
}

type DescribedComponent = Awaited<ReturnType<typeof collectComponents>>[number]
type DescribedVariable = Awaited<ReturnType<typeof collectVariables>>['variables'][number]
type DescribedStyle = ReturnType<typeof describeStyle>

function toIdentifier(value: string, fallback: string, upper: boolean): string {
  const words = value.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []
  const identifier = words
    .map((word, index) => {
      const normalized = word[0]!.toUpperCase() + word.slice(1)
      return upper || index > 0 ? normalized : normalized[0]!.toLowerCase() + normalized.slice(1)
    })
    .join('')
  return identifier || fallback
}

function uniqueName(base: string, nextSuffix: Map<string, number>): string {
  let suffix = nextSuffix.get(base)
  if (suffix === undefined) {
    nextSuffix.set(base, 2)
    return base
  }
  // Native names can themselves end in digits, so reserve generated names too.
  let name: string
  do name = `${base}${suffix++}`
  while (nextSuffix.has(name))
  nextSuffix.set(base, suffix)
  nextSuffix.set(name, 2)
  return name
}

function groupComponents(components: DescribedComponent[]): Array<{
  item: DescribedComponent
  name: string
  variantCount: number
  variants: DescribedComponent[]
}> {
  const groups = new Map<string, DescribedComponent[]>()
  for (const component of components) {
    const key = component.componentSetId ?? component.id
    const group = groups.get(key) ?? []
    group.push(component)
    groups.set(key, group)
  }
  return [...groups.values()].map((variants) => {
    const item = variants.reduce((current, candidate) =>
      !current.isDefaultVariant &&
      (candidate.isDefaultVariant || compareText(candidate.name, current.name) < 0)
        ? candidate
        : current
    )
    return {
      item,
      name: item.componentSetName ?? item.name,
      variantCount: variants.length,
      variants
    }
  })
}

function catalogComponentProperties(
  component: DescribedComponent
): Record<string, CatalogComponentProperty> {
  const properties: Record<string, CatalogComponentProperty> = {}
  const used = new Map([['class', 2]])
  let index = 1
  for (const [nativeName, definition] of Object.entries(component.properties ?? {})) {
    if (definition.type === 'SLOT') continue
    const name = uniqueName(
      toIdentifier(nativeName.split('#')[0]!, `property${index++}`, false),
      used
    )
    const type = {
      BOOLEAN: 'boolean',
      INSTANCE_SWAP: 'instance',
      TEXT: 'text',
      VARIANT: 'variant'
    }[definition.type] as CatalogComponentProperty['type']
    properties[name] = {
      name: nativeName,
      type,
      default: definition.defaultValue,
      ...(definition.options?.length ? { options: definition.options } : {})
    }
  }
  return properties
}

function compactColor(value: RGB | RGBA): string {
  const channel = (number: number): string =>
    Math.round(Math.max(0, Math.min(1, number)) * 255)
      .toString(16)
      .padStart(2, '0')
  const alpha = 'a' in value ? channel(value.a) : ''
  return `#${channel(value.r)}${channel(value.g)}${channel(value.b)}${alpha}`.toUpperCase()
}

function styleSignature(style: DescribedStyle): string {
  switch (style.type) {
    case 'PAINT':
      return style.paints.map((paint) => paint.type.toLowerCase()).join(' + ') || 'empty'
    case 'TEXT':
      return `${style.fontName.family} ${style.fontName.style}, ${style.fontSize}px`
    case 'EFFECT':
      return style.effects.map((effect) => effect.type.toLowerCase()).join(' + ') || 'empty'
    case 'GRID':
      return style.layoutGrids.map((grid) => grid.pattern.toLowerCase()).join(' + ') || 'empty'
  }
}

function compactEntry(
  entry: Exclude<CatalogEntry, { kind: 'mode' }>
):
  | DesignSystemCatalogCollection
  | DesignSystemCatalogComponent
  | DesignSystemCatalogShader
  | DesignSystemCatalogStyle
  | DesignSystemCatalogVariable {
  switch (entry.kind) {
    case 'component': {
      const definition = entry.definition as DescribedComponent
      const summary = boundedText(
        definition.componentSetDescription ??
          definition.componentSetDescriptionMarkdown ??
          definition.description ??
          definition.descriptionMarkdown,
        MAX_SUMMARY_LENGTH
      )
      const propertyEntries = Object.entries(entry.properties)
      return {
        ref: entry.ref,
        tag: entry.tag,
        name: entry.name,
        ...(summary ? { summary } : {}),
        page: entry.pageName,
        ...(entry.variantCount > 1 ? { variantCount: entry.variantCount } : {}),
        nativeSize: entry.nativeSize,
        props: Object.fromEntries(
          propertyEntries.slice(0, MAX_CATALOG_PROPERTIES).map(([name, property]) => {
            const label = property.name.split('#')[0]!.trim()
            const needsLabel = toIdentifier(label, '', false) !== name
            const defaultValue =
              typeof property.default === 'string'
                ? boundedText(property.default, 120)
                : property.default
            const omittedOptions =
              (property.omittedOptions ?? 0) +
              Math.max(0, (property.options?.length ?? 0) - MAX_CATALOG_OPTIONS)
            return [
              name,
              {
                type: property.type,
                ...(needsLabel ? { label } : {}),
                ...(defaultValue === undefined ? {} : { default: defaultValue }),
                ...(property.options?.length
                  ? { options: property.options.slice(0, MAX_CATALOG_OPTIONS) }
                  : {}),
                ...(omittedOptions ? { omittedOptions } : {})
              }
            ]
          })
        ),
        ...(propertyEntries.length > MAX_CATALOG_PROPERTIES
          ? { omittedProps: propertyEntries.length - MAX_CATALOG_PROPERTIES }
          : {})
      }
    }
    case 'variable': {
      const definition = entry.definition as DescribedVariable
      let defaultValue: string | number | boolean | undefined
      if (entry.defaultValue === undefined || typeof entry.defaultValue !== 'object') {
        defaultValue = entry.defaultValue
      } else if (!('variable' in entry.defaultValue)) {
        defaultValue = compactColor(entry.defaultValue)
      }
      return {
        ref: entry.ref,
        name: entry.name,
        ...(entry.cssName ? { cssName: entry.cssName } : {}),
        collection:
          'collectionName' in definition ? definition.collectionName : 'Unknown collection',
        type: {
          BOOLEAN: 'boolean',
          COLOR: 'color',
          FLOAT: 'number',
          STRING: 'string'
        }[entry.resolvedType] as DesignSystemCatalogVariable['type'],
        ...('scopes' in definition && definition.scopes?.length
          ? { scopes: definition.scopes }
          : {}),
        ...(defaultValue === undefined ? {} : { defaultValue })
      }
    }
    case 'collection':
      return {
        ref: entry.ref,
        name: entry.name,
        modes: entry.modes.map(({ ref, name }) => ({ ref, name })),
        defaultModeRef:
          entry.modes.find((mode) => mode.id === entry.defaultModeId)?.ref ??
          entry.modes[0]?.ref ??
          ''
      }
    case 'style': {
      const definition = entry.definition as DescribedStyle
      const summary = boundedText(
        definition.description || definition.descriptionMarkdown,
        MAX_SUMMARY_LENGTH
      )
      return {
        ref: entry.ref,
        name: entry.name,
        type: entry.styleType.toLowerCase() as DesignSystemCatalogStyle['type'],
        signature: styleSignature(definition),
        ...(entry.className ? { className: entry.className } : {}),
        ...(summary ? { summary } : {})
      }
    }
    case 'shader':
      return {
        ref: entry.ref,
        name: entry.name,
        type: entry.shaderType
      }
  }
}

async function resolveCatalogComponent(entry: CatalogComponent): Promise<ComponentNode> {
  const node = entry.reference.id ? await readOrNull(() => getNodeById(entry.reference.id!)) : null
  if (node?.type === 'COMPONENT') return node
  if (node?.type === 'COMPONENT_SET') return node.defaultVariant
  throw new Error(`Component definition "${entry.ref}" is no longer available.`)
}

function describeComponentLayout(component: ComponentNode) {
  if (component.layoutMode === 'NONE') return undefined
  return {
    mode: component.layoutMode,
    wrap: component.layoutWrap,
    primaryAxisAlignItems: component.primaryAxisAlignItems,
    counterAxisAlignItems: component.counterAxisAlignItems,
    primaryAxisSizingMode: component.primaryAxisSizingMode,
    counterAxisSizingMode: component.counterAxisSizingMode,
    itemSpacing: component.itemSpacing,
    counterAxisSpacing: component.counterAxisSpacing,
    paddingTop: component.paddingTop,
    paddingRight: component.paddingRight,
    paddingBottom: component.paddingBottom,
    paddingLeft: component.paddingLeft
  }
}

function anatomyPath(parent: string, node: SceneNode): string {
  const name = boundedText(node.name, 80) || node.type
  return parent ? `${parent} / ${name}` : name
}

async function describeComponentAnatomy(component: ComponentNode) {
  const stack = [{ children: component.children, index: 0, path: '' }]
  const candidates: Array<{ node: InstanceNode | SlotNode | TextNode; path: string }> = []
  let visited = 0
  let omitted = 0

  while (stack.length && visited < MAX_ANATOMY_VISITS) {
    const frame = stack[stack.length - 1]!
    if (frame.index >= frame.children.length) {
      stack.pop()
      continue
    }
    const node = frame.children[frame.index++]!
    const path = anatomyPath(frame.path, node)
    visited += 1
    if (node.type === 'TEXT' || node.type === 'INSTANCE' || node.type === 'SLOT') {
      if (candidates.length < MAX_ANATOMY_NODES) candidates.push({ node, path })
      else omitted += 1
    }
    // A nested instance is already a semantic unit; its private subtree belongs to its own component.
    if ('children' in node && node.type !== 'INSTANCE') {
      stack.push({ children: node.children, index: 0, path })
    }
  }

  const nodes = await Promise.all(
    candidates.map(async ({ node, path }): Promise<Record<string, unknown>> => {
      const propertyReferences = node.componentPropertyReferences ?? undefined
      if (node.type === 'TEXT') {
        return {
          type: 'text',
          path,
          text: boundedText(node.characters, 160),
          ...(propertyReferences ? { propertyReferences } : {})
        }
      }
      if (node.type === 'SLOT') {
        return {
          type: 'slot',
          path,
          ...(propertyReferences ? { propertyReferences } : {})
        }
      }
      const mainComponent = await readOrNull(() => node.getMainComponentAsync())
      return {
        type: 'instance',
        path,
        ...(mainComponent
          ? {
              component: {
                name:
                  mainComponent.parent?.type === 'COMPONENT_SET'
                    ? mainComponent.parent.name
                    : mainComponent.name,
                key: mainComponent.key
              }
            }
          : {}),
        ...(node.isExposedInstance ? { exposed: true } : {}),
        ...(propertyReferences ? { propertyReferences } : {})
      }
    })
  )

  return {
    nodes,
    ...(omitted ? { omitted } : {}),
    ...(stack.some((frame) => frame.index < frame.children.length) ? { truncated: true } : {})
  }
}

async function describeComponentDetail(entry: CatalogComponent, checkpoint: () => void) {
  const component = await resolveCatalogComponent(entry)
  checkpoint()
  const page = getContainingPage(component) ?? {
    id: (entry.definition as DescribedComponent).pageId,
    name: entry.pageName
  }
  const definition = describeComponent(component, page)
  const parent = component.parent
  const componentSet = parent?.type === 'COMPONENT_SET' ? parent : null
  const defaultId = componentSet?.defaultVariant.id
  const allVariants = componentSet
    ? componentSet.children
        .filter((node): node is ComponentNode => node.type === 'COMPONENT')
        .sort((left, right) => {
          if (left.id === defaultId) return -1
          if (right.id === defaultId) return 1
          return compareText(left.name, right.name)
        })
    : [component]
  const variants = allVariants.slice(0, MAX_COMPONENT_VARIANTS).map((variant) => ({
    id: variant.id,
    key: variant.key,
    name: variant.name,
    width: variant.width,
    height: variant.height,
    ...(variant.variantProperties ? { properties: variant.variantProperties } : {}),
    ...(variant.id === defaultId ? { default: true } : {})
  }))
  checkpoint()
  const anatomy = await describeComponentAnatomy(component)
  checkpoint()
  const layout = describeComponentLayout(component)
  return {
    ...definition,
    ...(layout ? { layout } : {}),
    variantCount: allVariants.length,
    variants,
    ...(allVariants.length > variants.length
      ? { omittedVariants: allVariants.length - variants.length }
      : {}),
    anatomy,
    previewNodeId: component.id
  }
}

type ComponentDetail = Awaited<ReturnType<typeof describeComponentDetail>>
type ComponentDetailProperty = NonNullable<ComponentDetail['properties']>[string]
type MutableComponentDetailProperty = Omit<
  ComponentDetailProperty,
  'description' | 'omittedOptions' | 'options' | 'preferredValues'
> & {
  description?: string
  omittedOptions?: number
  options?: string[]
  preferredValues?: Array<NonNullable<ComponentDetailProperty['preferredValues']>[number]>
}
type CompactComponentDetail = ComponentDetail & {
  detailTruncated?: true
  omittedProperties?: number
}

function exactCatalogPayload(
  catalogId: string,
  entry: CatalogEntry,
  definition: unknown
): DesignSystemResourcesResult {
  return {
    catalogId,
    components: [],
    variables: [],
    collections: [],
    styles: [],
    details: {
      ref: entry.ref,
      kind: entry.kind,
      definition
    }
  }
}

function resultFits(result: DesignSystemResourcesResult): boolean {
  return (
    measureToolResultBudgetBytes(buildGetDesignSystemToolResult(result)) <=
    MCP_TOOL_INLINE_BUDGET_BYTES
  )
}

function removeTailHalf<T>(items: T[]): T[] {
  return items.splice(Math.floor(items.length / 2))
}

function reducePropertyOptions(
  properties: Record<string, { options?: string[]; omittedOptions?: number }> | undefined
): number {
  let removed = 0
  for (const property of Object.values(properties ?? {})) {
    if (!property.options?.length) continue
    const count = removeTailHalf(property.options).length
    property.omittedOptions = (property.omittedOptions ?? 0) + count
    removed += count
  }
  return removed
}

function compactComponentDetailResult(
  catalogId: string,
  entry: CatalogComponent,
  source: ComponentDetail
): DesignSystemResourcesResult {
  const mutableProperties = source.properties
    ? (Object.fromEntries(
        Object.entries(source.properties).map(([name, property]) => [
          name,
          {
            ...property,
            ...(property.options ? { options: [...property.options] } : {}),
            ...(property.preferredValues ? { preferredValues: [...property.preferredValues] } : {})
          }
        ])
      ) as Record<string, MutableComponentDetailProperty>)
    : undefined
  const detail: CompactComponentDetail = {
    ...source,
    ...(mutableProperties ? { properties: mutableProperties } : {}),
    variants: source.variants.map((variant) => ({
      ...variant,
      ...(variant.properties ? { properties: { ...variant.properties } } : {})
    })),
    anatomy: { ...source.anatomy, nodes: [...source.anatomy.nodes] }
  }
  const originalAnatomyCount = source.anatomy.nodes.length + (source.anatomy.omitted ?? 0)
  const result = () => exactCatalogPayload(catalogId, entry, detail)
  const fits = () => resultFits(result())

  while (!fits() && detail.anatomy.nodes.length) {
    removeTailHalf(detail.anatomy.nodes)
    detail.anatomy.omitted = originalAnatomyCount - detail.anatomy.nodes.length
    detail.anatomy.truncated = true
    detail.detailTruncated = true
  }
  while (!fits() && detail.variants.length) {
    removeTailHalf(detail.variants)
    detail.omittedVariants = detail.variantCount - detail.variants.length
    detail.detailTruncated = true
  }

  const verboseFields = [
    'descriptionMarkdown',
    'componentSetDescriptionMarkdown',
    'documentationLinks',
    'componentSetDocumentationLinks',
    'description',
    'componentSetDescription'
  ] as const
  for (const field of verboseFields) {
    if (fits()) break
    delete detail[field]
    detail.detailTruncated = true
  }

  if (!fits()) {
    for (const property of Object.values(mutableProperties ?? {})) {
      delete property.description
      delete property.preferredValues
    }
    detail.detailTruncated = true
  }
  while (!fits()) {
    if (!reducePropertyOptions(mutableProperties)) break
    detail.detailTruncated = true
  }
  const propertyNames = Object.keys(mutableProperties ?? {})
  while (!fits() && propertyNames.length) {
    const removedNames = removeTailHalf(propertyNames)
    for (const name of removedNames) {
      delete mutableProperties?.[name]
    }
    detail.omittedProperties = (detail.omittedProperties ?? 0) + removedNames.length
    detail.detailTruncated = true
  }
  if (fits()) return result()

  const minimalDefinition = {
    id: source.id,
    key: source.key,
    name: boundedText(source.name, MAX_SUMMARY_LENGTH) ?? source.name,
    pageId: source.pageId,
    pageName: boundedText(source.pageName, MAX_SUMMARY_LENGTH) ?? source.pageName,
    width: source.width,
    height: source.height,
    remote: source.remote,
    ...('componentSetId' in source
      ? {
          componentSetId: source.componentSetId,
          componentSetKey: source.componentSetKey,
          componentSetName:
            boundedText(source.componentSetName, MAX_SUMMARY_LENGTH) ?? source.componentSetName
        }
      : {}),
    variantCount: source.variantCount,
    variants: [],
    ...(source.variantCount ? { omittedVariants: source.variantCount } : {}),
    anatomy: {
      nodes: [],
      ...(originalAnatomyCount ? { omitted: originalAnatomyCount } : {}),
      truncated: true as const
    },
    previewNodeId: source.previewNodeId,
    detailTruncated: true as const,
    ...(source.properties ? { omittedProperties: Object.keys(source.properties).length } : {})
  }
  const minimalResult = exactCatalogPayload(catalogId, entry, minimalDefinition)
  if (!resultFits(minimalResult)) {
    throw new Error(`Design-system component identity "${entry.ref}" exceeds the inline budget.`)
  }
  return minimalResult
}

async function exactCatalogResult(
  catalog: DesignSystemCatalog,
  ref: string
): Promise<DesignSystemResourcesResult> {
  const { id: catalogId } = catalog
  const entry = catalog.entries.get(ref)
  if (!entry) throw new Error(`Unknown design-system ref ${ref} in catalog ${catalogId}`)
  const definition =
    entry.kind === 'component'
      ? await withNativeReadDeadline(MCP_TOOL_TIMEOUT_MS, 'Component lookup', (checkpoint) =>
          describeComponentDetail(entry, checkpoint)
        )
      : entry.definition
  if (catalog.scope !== readCatalogScope()) {
    throw new Error('Figma file changed while reading the design-system catalog.')
  }
  const result = exactCatalogPayload(catalogId, entry, definition)
  if (resultFits(result)) return result
  if (entry.kind === 'component') {
    return compactComponentDetailResult(catalogId, entry, definition as ComponentDetail)
  }
  throw new Error(`Design-system definition "${ref}" exceeds the 64 KiB inline result budget.`)
}

type CatalogDisplayKind = Exclude<CatalogEntry['kind'], 'mode'>

function boundCompactResult(result: DesignSystemResourcesResult): DesignSystemResourcesResult {
  if (resultFits(result)) return result
  for (const component of result.components) {
    while (!resultFits(result)) {
      if (!reducePropertyOptions(component.props)) break
    }
    const propertyNames = Object.keys(component.props)
    while (!resultFits(result) && propertyNames.length) {
      const removed = removeTailHalf(propertyNames)
      for (const name of removed) delete component.props[name]
      component.omittedProps = (component.omittedProps ?? 0) + removed.length
    }
  }
  if (!resultFits(result)) {
    throw new Error('Design-system catalog entry exceeds the 64 KiB inline result budget.')
  }
  return result
}

function orderEntries(entries: CatalogEntry[]): CatalogEntry[] {
  const interleave = (kinds: ReadonlyArray<CatalogDisplayKind>): CatalogEntry[] => {
    const groups = kinds.map((kind) => entries.filter((entry) => entry.kind === kind))
    const ordered: CatalogEntry[] = []
    for (let index = 0; ; index += 1) {
      let added = false
      for (const group of groups) {
        const entry = group[index]
        if (!entry) continue
        ordered.push(entry)
        added = true
      }
      if (!added) return ordered
    }
  }
  return [
    ...interleave(['component', 'variable', 'style']),
    ...interleave(['collection', 'shader'])
  ]
}

const catalogFields = {
  component: 'components',
  variable: 'variables',
  collection: 'collections',
  style: 'styles',
  shader: 'shaders'
} as const

function countRemaining(positions: number[], cursor: number): number {
  if (!cursor) return positions.length
  let low = 0
  let high = positions.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (positions[mid]! < cursor) low = mid + 1
    else high = mid
  }
  return positions.length - low
}

function buildCompactResult(catalog: DesignSystemCatalog, cursor = 0): DesignSystemResourcesResult {
  const { id: catalogId, orderedEntries: entries, warnings } = catalog
  const emptyPage = (): DesignSystemResourcesResult => ({
    catalogId,
    components: [],
    variables: [],
    collections: [],
    styles: []
  })
  const result = emptyPage()
  const shaders: DesignSystemCatalogShader[] = []
  const groups = { ...result, shaders }

  function omittedAt(index: number) {
    const omitted: Record<string, number> = {}
    for (const kind of Object.keys(catalogFields) as CatalogDisplayKind[]) {
      const count = countRemaining(catalog.positions.get(kind) ?? [], index)
      if (count) omitted[catalogFields[kind]] = count
    }
    return omitted
  }
  const metadata = (next: number) => ({
    ...(next < entries.length ? { nextCursor: next, omitted: omittedAt(next) } : {}),
    ...(warnings.length ? { warnings } : {})
  })

  // Reserve the largest possible envelope. Counts only shrink and the cursor
  // never exceeds the catalog length. Measure the exact envelope near the limit.
  const reserved = utf8Bytes({
    ...emptyPage(),
    shaders: [],
    nextCursor: entries.length,
    omitted: omittedAt(cursor),
    warnings
  })
  let itemBytes = 0
  let next = cursor
  for (; next < entries.length; next++) {
    const entry = entries[next]!
    if (entry.kind === 'mode') continue
    const field = catalogFields[entry.kind]
    const group: ReturnType<typeof compactEntry>[] = groups[field]
    const item = compactEntry(entry)
    // Each non-first element contributes one comma inside its own JSON array.
    itemBytes += utf8Bytes(item) + (group.length ? 1 : 0)
    if (itemBytes + reserved > TARGET_BYTES) {
      const envelope = {
        ...emptyPage(),
        ...(shaders.length || field === 'shaders' ? { shaders: [] } : {}),
        ...metadata(next + 1)
      }
      if (itemBytes + utf8Bytes(envelope) > TARGET_BYTES) {
        // A single verbose entry still gets the full delivery budget below.
        if (next === cursor) {
          group.push(item)
          next++
        }
        break
      }
    }
    group.push(item)
  }
  if (shaders.length) result.shaders = shaders
  return boundCompactResult(Object.assign(result, metadata(next)))
}

function continueCatalog(
  catalog: DesignSystemCatalog,
  cursor: number
): DesignSystemResourcesResult {
  if (cursor >= catalog.orderedEntries.length) {
    throw new Error(`Unknown design-system cursor ${cursor} in catalog ${catalog.id}`)
  }
  return buildCompactResult(catalog, cursor)
}

async function createCatalog(
  scope: DesignSystemCatalog['scope'],
  checkpoint: () => void,
  pageId?: string
): Promise<DesignSystemResourcesResult> {
  const componentWarnings: string[] = pageId
    ? [`Component discovery was limited to page "${pageId}"; other pages were not scanned.`]
    : []
  const variableWarnings: string[] = []
  const styleWarnings: string[] = []
  const shaderWarnings: string[] = []
  const [components, styles, availableShaders] = await Promise.all([
    collectComponents(componentWarnings, checkpoint, pageId),
    collectStyles(styleWarnings),
    collectShaders(shaderWarnings)
  ])
  checkpoint()
  const referencedVariableIds = new Set<string>()
  for (const component of components) {
    for (const property of Object.values(component.properties ?? {})) {
      if (property.defaultVariableId) referencedVariableIds.add(property.defaultVariableId)
    }
  }
  collectStyleVariableIds(styles, referencedVariableIds)
  for (const shader of availableShaders) {
    collectVariableAliasIds(shader.propertyDefinitions, referencedVariableIds)
  }
  checkpoint()
  const variableData = await collectVariables(referencedVariableIds, variableWarnings, checkpoint)
  checkpoint()
  const variables = variableData.variables
  const shaders = availableShaders.map(describeShader)
  const warnings = [...componentWarnings, ...variableWarnings, ...styleWarnings, ...shaderWarnings]
  const orderedComponents = sortByName(groupComponents(components))
  const orderedVariables = sortByName(variables)
  const orderedCollections = sortByName(variableData.collections)
  const orderedStyles = sortByName(styles.map(describeStyle))
  const orderedShaders = sortByName(shaders)
  const entries: CatalogEntry[] = []
  const componentTags = new Map<string, number>()
  for (const [index, family] of orderedComponents.entries()) {
    const component = family.item
    const baseTag = toIdentifier(
      component.componentSetName ?? component.name,
      `Component${index + 1}`,
      true
    )
    if (/^(div|span|br)$/i.test(baseTag) && !componentTags.has(baseTag))
      componentTags.set(baseTag, 2)
    const tag = uniqueName(baseTag, componentTags)
    entries.push({
      kind: 'component',
      ref: `c${index + 1}`,
      tag,
      name: component.componentSetName ?? component.name,
      reference: { id: component.id, key: component.key },
      nativeReferences: family.variants.map((variant) => ({
        id: variant.id,
        key: variant.key
      })),
      nativeSize: { width: component.width, height: component.height },
      pageName: component.pageName,
      variantCount: family.variantCount,
      properties: catalogComponentProperties(component),
      definition: component
    })
  }

  for (const [index, collection] of orderedCollections.entries()) {
    const ref = `k${index + 1}`
    const modes = collection.modes.map((mode, modeIndex) => ({
      ref: `m${index + 1}_${modeIndex + 1}`,
      id: mode.id,
      name: mode.name
    }))
    const entry: CatalogCollection = {
      kind: 'collection',
      ref,
      name: collection.name,
      reference: { id: collection.id, ...(collection.key ? { key: collection.key } : {}) },
      modes,
      defaultModeId: collection.defaultModeId,
      definition: collection
    }
    entries.push(
      entry,
      ...modes.map((mode): CatalogEntry => ({
        kind: 'mode',
        ref: mode.ref,
        name: mode.name,
        id: mode.id,
        collectionRef: ref,
        definition: { id: mode.id, name: mode.name }
      }))
    )
  }

  const collectionById = new Map(variableData.collections.map((item) => [item.id, item]))
  for (const [index, variable] of orderedVariables.entries()) {
    const collection = collectionById.get(variable.collectionId)
    const modeId = collection?.defaultModeId
    entries.push({
      kind: 'variable',
      ref: `v${index + 1}`,
      name: variable.name,
      reference: { id: variable.id, key: variable.key },
      resolvedType: variable.resolvedType,
      ...(modeId ? { defaultValue: variable.valuesByMode?.[modeId] } : {}),
      definition: variable
    })
  }

  for (const [index, style] of orderedStyles.entries()) {
    entries.push({
      kind: 'style',
      ref: `s${index + 1}`,
      name: style.name,
      reference: { id: style.id, key: style.key },
      styleType: style.type,
      definition: style
    })
  }
  for (const [index, shader] of orderedShaders.entries()) {
    entries.push({
      kind: 'shader',
      ref: `h${index + 1}`,
      name: shader.name,
      id: shader.id,
      shaderType: shader.type,
      definition: shader
    })
  }

  checkpoint()
  if (scope !== readCatalogScope()) {
    throw new Error('Figma file changed while creating the design-system catalog.')
  }
  const catalog = registerDesignSystemCatalog(entries, {
    orderedRefs: orderEntries(entries).map((entry) => entry.ref),
    warnings
  })
  return buildCompactResult(catalog)
}

const pendingCatalogs = new Map<
  string | undefined,
  { scope: DesignSystemCatalog['scope']; result: Promise<DesignSystemResourcesResult> }
>()

export function handleGetDesignSystem(
  args: GetDesignSystemParametersInput & { scope: 'fonts' }
): Promise<DesignSystemFontsResult>
export function handleGetDesignSystem(
  args: GetDesignSystemParametersInput & { scope: 'pages' }
): Promise<DesignSystemPagesResult>
export function handleGetDesignSystem(
  args?: GetDesignSystemParametersInput & { scope?: 'resources' }
): Promise<DesignSystemResourcesResult>
export function handleGetDesignSystem(
  args: GetDesignSystemParametersInput
): Promise<GetDesignSystemResult>
export async function handleGetDesignSystem(
  args: GetDesignSystemParametersInput = {}
): Promise<GetDesignSystemResult> {
  if (args.scope === 'fonts') {
    return withNativeReadDeadline(MCP_TOOL_TIMEOUT_MS, 'Font lookup', (checkpoint) =>
      queryAvailableFonts(args, checkpoint)
    )
  }
  if (args.scope === 'pages') return queryPages(args.cursor)
  if (args.catalogId) {
    const catalog = requireDesignSystemCatalog(args.catalogId)
    return args.ref ? exactCatalogResult(catalog, args.ref) : continueCatalog(catalog, args.cursor!)
  }
  const { pageId } = args
  const scope = readCatalogScope()
  const pending = pendingCatalogs.get(pageId)
  if (pending && pending.scope === scope) return pending.result
  // Share the bounded operation so a stalled native call cannot poison future discovery.
  const result = withNativeReadDeadline(
    MCP_GET_DESIGN_SYSTEM_TIMEOUT_MS,
    'Design system discovery',
    (checkpoint) => createCatalog(scope, checkpoint, pageId)
  ).finally(() => {
    if (pendingCatalogs.get(pageId)?.result === result) pendingCatalogs.delete(pageId)
  })
  pendingCatalogs.set(pageId, { scope, result })
  return result
}
