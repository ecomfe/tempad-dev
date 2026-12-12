import { getVariableCssName, variableSyntaxNames } from '@/utils/figma-variables'

import { getVariableByIdCached } from '../../token/cache'

export function buildSourceNameIndex(
  candidateIds: Set<string>,
  cache: Map<string, Variable | null>,
  onAmbiguous?: (name: string) => void,
  checkpoint?: () => void,
  variableNames?: ReadonlyMap<string, string>
): Map<string, string> {
  const index = new Map<string, string>()
  const ambiguous = new Set<string>()

  const addName = (name: string, id: string) => {
    if (ambiguous.has(name)) return
    const previous = index.get(name)
    if (previous && previous !== id) {
      index.delete(name)
      ambiguous.add(name)
      onAmbiguous?.(name)
      return
    }
    index.set(name, id)
  }

  for (const id of candidateIds) {
    checkpoint?.()
    const v = getVariableByIdCached(id, cache)
    checkpoint?.()
    if (!v) continue

    const cs = v.codeSyntax?.WEB?.trim()
    if (cs) {
      // Literal codeSyntax can coincide with unrelated colors, lengths or classes.
      // Per-node projection has already converted bound values to CSS references.
      for (const name of variableSyntaxNames(cs)) addName(name, id)
    }

    addName(getVariableCssName(v), id)
    const distinct = variableNames?.get(id)
    if (distinct) addName(distinct, id)
  }

  checkpoint?.()
  return index
}
