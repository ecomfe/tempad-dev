# MCP get_code - requirements

This document records the requirements and hard constraints for the MCP `get_code` tool in `packages/extension/mcp/tools/code`.

## Non-negotiables

- Accept one or more visible roots, keeping each root's code, language, tokens, assets, and warnings independent.
- Never emit empty optional fields (`assets`, `tokens`, `literalClusters`, `warnings`).
- Do not use `renderBounds` diffs for positioning.
- Structural GROUP nodes under an auto-layout container retain layout boxes: direct flow groups
  are relative, while nested groups and explicitly absolute groups are positioned within their
  nearest box. Freeform structural GROUP/BOOLEAN nodes remain transparent to positioning. When exported as one
  SVG, position the resulting asset as a single layout item.
- Keep `getCSSAsync()` at most once per node.
- Do not persist Figma-derived cache state across requests.
- If a plugin returns component/code for an instance, do not collect or render its descendants.

## Scope

- Applies to MCP `get_code` only (not the UI codegen pipeline).
- Output is markup + Tailwind classes + optional assets/tokens metadata.
- UI codegen may intentionally prefer exact `WEB codeSyntax` and is allowed to differ from MCP output semantics.

## Input constraints

- Accept `nodeId` or a nonempty `nodeIds` array, never both; omit both to snapshot the current live selection once.
- Preserve input order and remove duplicate IDs only. An explicitly selected ancestor and descendant remain separate targets.
- Each root must be a visible scene node. Empty selection is a call error; invalid roots in a batch return per-node errors without discarding successful peers.
- `vectorMode` is optional:
  - `smart` (default): emit `<svg data-src="...">` placeholders in code and preserve themeable instance color on the emitted `svg` root markup for downstream adaptation. If asset upload fails after export, inline the SVG as a fallback to preserve source of truth.
  - `snapshot`: preserve vector assets for fidelity, even if a vector would otherwise be themeable.
- Tree traversal retains complete levels within a 2,000-visible-node work budget. If the next
  level would exceed that budget, omit its descendants before CSS collection and emit hints on
  the retained frontier. Keep a hard traversal guard if the native tree changes during the read.
- If depth is capped, emit a `depth-cap` warning telling agents to continue with narrower
  `get_code` calls using returned `data-hint-id` values. When only the selected root fits, use
  `get_structure` to choose its children; this root context is not a shell claiming complete child IDs.

## Output contract (GetCodeResult)

- `nodeId` and a single implicit selection preserve the existing flat `GetCodeResult`.
  Include the captured `nodeId` for an implicit selection. Reuse the returned `sessionId` for
  independent follow-up reads. Task-bound reads continue using their original task.
- Explicit `nodeIds` (including one ID) and implicit multi-selection return
  `{ results: [{ nodeId, result } | { nodeId, error }], remainingNodeIds? }`.
  Each success contains a complete `GetCodeResult`; never concatenate root markup or merge token maps across roots.
- `remainingNodeIds` identifies deferred roots. Continue with those exact `nodeIds` and the same options; do not reread the live selection to rediscover pending work.
- Required fields:
  - `lang`: resolved language for output markup.
  - `code`: string markup.
  - `codegen`: `{ plugin: string, config: CodegenConfig }`.
- Optional fields (omit when empty):
  - `assets`: array of exported assets (image/vector).
  - `tokens`: one-layer map of token entries keyed by canonical token name.
  - `literalClusters`: bounded repeated unbound color evidence for unresolved-token full responses.
    Each entry carries a normalized literal, occurrence count, and sampled concrete consumer node
    ids, names, and properties. Equal values are classification evidence, not proof that consumers
    share one semantic variable.
  - `warnings`: lightweight `type + message` guidance for inferred auto layout, depth-cap, repeated
    unbound color evidence, or shell fallback.
- SVG assets may include `themeable: true` when the vector can safely adopt a single contextual color channel.
- Exact native-byte image assets include their current-file `figmaImageHash`. When any native bytes
  are unavailable, the rendered-node fallback instead includes ordered unique
  `figmaImageHashes` for every visible image fill.

## Size and budget guard

- Tool transport is still constrained by `MCP_MAX_PAYLOAD_BYTES`, but inline response budgeting is separate.
- The default inline budget for `get_code` is `64 KiB`, measured on the final `CallToolResult` UTF-8 bytes.
- The entire batch shares that budget, including summaries, failures, asset metadata, and continuation IDs.
- Read roots sequentially, up to eight per call; stop starting new roots after ten seconds.
  The Hub allows the batch work window plus the normal per-root deadline for calls that may read multiple roots.
- Defer later roots intact when they cannot fit after earlier results. Only a root with its own full response budget uses shell fallback; batching alone must not force a later root into a shell.
- If output exceeds the inline budget, prefer returning a shell response for the current node.
- A byte-budget shell retains the full result's resolved language, including language detected
  from a plugin child that the shell omits.
- A shell response:
  - preserves the current node wrapper/layout markup,
  - omits all direct children for that node,
  - lists omitted child ids in an inline code comment in render order,
  - emits a lightweight `shell` warning that points agents to that inline comment.
- Before variable scanning or collection, a bounded preflight checks the minimum bytes required
  by retained text and block markup. Exclude text that may become vector artwork. Text alone can
  prove overflow before asset planning. A markup proof must account for vector consolidation.
  For proven overflow, collect only the root and skip export and full rendering. Plugin and
  unbounded calls still require full processing.
- Other overflow causes still use the correctness-first fallback after normal collection. The
  preflight is deliberately a proof, not an output-size guess, so it must not discard work for trees
  that may still fit.
- Only throw a user-facing budget error when a usable shell cannot be generated.
- For splittable roots, an in-progress full read that reaches 20 seconds falls back to the same shell contract.
  Allow up to 5 seconds for the shell so it can return before the Hub's default 30-second timeout.
  Preserve a completed full or shell result if it finishes before an overdue timer runs; do not
  discard it or schedule another attempt solely because the elapsed budget has passed.
  Reuse request-scoped CSS reads and stop scheduling descendant work after the deadline. Actual leaf and
  vector roots get up to 27 seconds for a full read without a shell. Explicit unbounded debug
  reads remain exempt. Containers planned as a single vector
  asset must not fall back to a shell, which could break masks or compositing across children.
  A depth-capped root with no retained children still obeys the deadline; it is not an actual leaf.

## Layout and positioning

### Layout parent

Figma `relativeTransform` is relative to the native container parent, not to a GROUP/BOOLEAN
parent. The emitted layout parent is the nearest boxed GROUP in an auto-layout subtree or the
nearest non-GROUP/BOOLEAN ancestor. Rebase offsets by the boxed group's native origin.

### Positioning rules

- If parent has explicit `layoutMode` (auto layout):
  - Children with `layoutPositioning === 'ABSOLUTE'` use absolute positioning.
  - Other children stay in flow (flex layout).
- If parent has inferred auto layout:
  - Treat it as a layout parent (see “Inferred auto layout”).
  - Do not apply constraint-based absolute positioning for its children.
- If parent has no auto layout:
  - Compute absolute positioning from `constraints` + `relativeTransform`.

### Flex/grid sibling ordering

- When a node renders as `flex/inline-flex` or `grid/inline-grid`, sibling order is meaningful.
- Explicit auto-layout children retain authored order, including wrapped and absolute children.
- Inferred-layout flow siblings are sorted by position using `absoluteBoundingBox` only;
  absolute siblings retain their original slots:
  - Flex: sort by primary axis (`x` for row, `y` for column).
  - Grid: row-major (`y` then `x`).
  - Use stable ordering within ~0.5px to preserve original order.
- If any child lacks `absoluteBoundingBox`, keep the original order.

### Group/boolean

- GROUP and BOOLEAN_OPERATION nodes are kept in the tree for structure and hints.
- A GROUP occupying a flow slot becomes a relative container, with child offsets rebased from
  the native container coordinate system to that group's origin. Nested GROUP boxes use absolute
  positioning within that container; a direct `ABSOLUTE` GROUP keeps its authored offset in the
  auto-layout parent. Freeform structural wrappers remain transparent to positioning. An atomic SVG export keeps the
  original node's placement; its internal descendants no longer participate in HTML layout.

### Relative containers for absolute children

- When any node is absolutely positioned, the layout parent is ensured to be `position: relative`.
- Do not add `left/top` to the container during this step.

### Constraint calculation

- Use `relativeTransform` translation plus node/parent sizes to compute `left/top/right/bottom`.
- Respect constraints (`MIN|MAX|CENTER|STRETCH|SCALE`).
- If no constraints exist, fall back to `left/top`.
- All numeric outputs are rounded to at most 3 decimals.

## Inferred auto layout

- Inferred auto layout remains a hint in the raw Figma model, but once `get_code` emits flex/gap/padding for that node, the emitted auto-layout becomes the authoritative flow model for non-absolute children in this response.
- Inferred layouts are flagged with `data-hint-auto-layout="inferred"` for downstream interpretation.
- A freeform clipping frame with geometrically overflowing children must retain its native size
  and child offsets instead of inferred flex/padding, which cannot represent the crop.
- Children under inferred layout must not be constraint-positioned, unless `layoutPositioning === 'ABSOLUTE'`.
- Any fixed/hug/fill cleanup must preserve that emitted flow model and only remove redundant size/padding expressions.

## SVG and assets

- Vector-only nodes or containers are classified before render as either:
  - themeable single-color vectors, which preserve one contextual color channel on the emitted placeholder `svg` root markup.
  - fixed-color vectors, which keep their internal palette in the exported SVG asset.
- Image fills are exported from their exact native bytes when available.
- Native image fills retain current-file identities as `figmaImageHash` on exact native-byte assets
  or ordered unique `figmaImageHashes` on a composited fallback; preview bytes do not replace those
  separately reported identities.
- Video fills use one composited PNG node preview because the Plugin API has no video-byte reader.
  Its asset descriptor retains ordered unique current-file identities as `figmaVideoHashes`; those
  hashes describe the native fills, not the preview bytes.
- Vector placeholders use `<svg data-src="...">` with matching asset and markup viewports.
  Export nondegenerate geometry with full node bounds, normalize Figma's rounded viewport and baked absolute transform,
  and keep path data intact. Union the node box with native render bounds to retain visible strokes
  and effects; ancestor-clipped render bounds must never shrink the geometry viewport. A zero-size
  axis, such as a stroked LINE, requires a render-bounds export and its corresponding origin.
  Do not derive placement from path bounds.
  A transformed export that needs extra local space uses a node-sized layout wrapper and an
  offset SVG viewport so external images and inline fallback preserve rotated edge strokes.
- Themeable vector placeholders preserve the instance color on the emitted `svg` root markup, preferring token/class output when available.
- Themeable-vector eligibility and single-channel color detection must share the same paint/effect visibility semantics used elsewhere in the asset pipeline; do not maintain a separate vector-only interpretation of visible paints, effects, or variable-backed solid colors.
- `themeable` means one safe contextual color channel. The authoritative color evidence is the emitted `svg` root markup for that instance, not asset metadata. It does not imply multi-slot SVG theming.
- The emitted markup is the tool's default delivery for the current response, not a mandatory final integration format. Clients may adapt vector delivery to repo policy, such as:
  - existing icon/component primitives,
  - import-time SVG transforms in the dev server or bundler,
  - inline SVG,
  - asset-backed SVG usage.
- Any such adaptation must preserve the vector semantics:
  - `themeable` vectors stay single-channel and context-color-driven,
  - fixed-color vectors keep their internal palette.
- Snapshot-preserved SVG assets may include `themeable: true` when the underlying vector is safe to adapt to a single contextual color channel, even if the current delivery stays asset-backed.
- Public asset metadata does not carry per-instance theme color; that remains a markup concern.
- Layout size comes from node geometry (rounded), not export metadata. SVG asset size and origin
  come from the expanded export rectangle mapped into node-local coordinates; consumer units and
  scale affect markup, not intrinsic asset dimensions.
- If the SVG export succeeded but asset upload failed, inline the SVG fallback rather than dropping the vector structure.
- When vector export fails or assets are unavailable, preserve layout using a placeholder SVG with node size.
- Omit `assets` when empty.

## Plugin output

- If a plugin returns component/code for an instance, the instance subtree is not collected or exported as vector assets.
- Plugin output is preferred over fallback rendering for that instance.
- `codegen.plugin` names the plugin when it contributes a component replacement or rewrites a token name. UI-only code blocks leave it as `none`.

## Token handling

- Token detection starts from styling values in the rendered component tree, including classes,
  inline styles, and SVG presentation attributes. Names may be transformed/re-written, and final
  used names are derived from the rewrite map (no second scan).
- Font-face variable bindings also contribute definitions for text actually rendered. Omitted
  descendants and text replaced by plugin output must not contribute these bindings.
- Token detection strips `var(..., fallback)` from these styling values before matching to avoid
  false positives. Literal text, labels, and other non-style props must not be detected or rewritten
  as tokens. Preserve quoted CSS strings and URLs, including Tailwind content literals. Native inline
  SVG must preserve XML text, entities, and whitespace without interpreting text or CDATA as template
  expressions. Explicit plugin `raw()` output is authored
  code and retains code-level processing.
- `get_code` code output intentionally does not use inline `var(..., fallback)` values as the token value source; values, aliases, and modes belong in the `tokens` payload.
- `get_code` emits canonical CSS variable IR for supported variable-backed properties when `resolveTokens` is `false`.
- Canonical token identity is derived from variable identity and must stay stable across property families such as paint-derived channels, typography/text output, and future supported layout/effect properties.
- Variable names are normalized consistently across Figma variable names, `codeSyntax`, and plugin transforms.
- `codeSyntax` may be used as source metadata and alias input for detection/rewrite steps, but it must not directly dictate the final emitted MCP style value.
- Figma `{Paint,Text,Effect}Style` names are not token identities for MCP. Only Figma Variables produce `tokens` entries.
- Variables bound inside styles, paints, text fields, or effects should be discovered and emitted according to the variable rules above.
- Style-name CSS variables are allowed only in UI/plugin codegen paths when a single CSS value can safely represent the applied style; they must not be promoted to MCP tokens.
- `tokens` is a single map keyed by canonical token name. Each entry:
  - `kind`: token kind.
  - `value`:
    - string for single-mode value or alias.
    - map for multi-mode, keyed by `${collectionName}:${modeName}`.
- `tokens` includes both directly used tokens and any alias-chain tokens.
- `resolveTokens` controls code only. `tokens` always preserves definitions, every mode, and alias dependencies; it does not describe a particular consumer's resolved value.
- When `resolveTokens` is `true`, use Figma's native `Variable.resolveForConsumer(node)` for each actual consuming node, including text runs and themeable vector-placeholder presentation styles.
- A themeable SVG may carry a descendant token on its root only when their effective mode maps match. Different variable identities or differing modes must retain native vector colors instead of collapsing into one color channel.
- Cache raw native values by consumer node ID and variable ID within the current call. CSS serialization remains separate and follows the request's fixed codegen configuration.
- Native opacity variables use 0–100 percentages. Normalize only the opacity consumer to CSS's
  0–1 scale; preserve the shared token definition and other consumers such as spacing. Unresolved
  output retains the canonical reference in a dimensionally compatible `calc()` expression.
  Structural PASS_THROUGH groups must retain sibling paint order and descendant blending when
  that variable changes between partial and full opacity, including through nested groups.
- Font-weight consumers also normalize length-valued shared tokens to unitless numbers, including
  text runs, without changing spacing consumers or token definitions.
- Figma `fontStyle` variables contain font-face names such as `Bold Italic`, not CSS `font-style`
  keywords. Use native font weight and style in code, while retaining the original variable
  definitions, modes, and aliases in `tokens` for both values of `resolveTokens`.
- Known length consumers such as width, gap, padding and font-size override token-name unit
  heuristics. Unresolved unitless definitions are converted at consumption without changing the
  definition; the renderer applies the request's length scale and units once.
- Wrapped layouts preserve the main gap variable on a synchronized cross axis only with explicit
  native synchronization or the authored sync marker and matching current gap values. Independent
  cross-axis bindings take precedence; equal numeric gaps alone do not establish synchronization.
- If an opacity or font-weight token's modes or aliases have mixed or unknown dimensions, preserve
  the reference and emit a `token-resolution` warning identifying the incomplete normalization.
- Length-valued opacity and font-weight tokens require CSS typed arithmetic when left unresolved.
  Emit a bounded `token-resolution` compatibility warning and suggest `resolveTokens:true` for
  portable literal output. Unitless division does not need this warning.
- Failed consumer resolution preserves the reference and emits a bounded `token-resolution` warning. Never choose a collection default as a substitute for failed native resolution.
- Missing definitions, ambiguous names, and unavailable mode labels emit bounded `token-definition` warnings. Do not fabricate empty values or pick one variable from a name collision.
- Collection and mode IDs carry identity. Duplicate collection names make definition labels ambiguous and emit a warning; mode hints use collection IDs in that case.
- Omit `tokens` when empty.

### Repeated unbound color diagnostics

- Only unresolved-token full responses may include `literalClusters`; resolved-token and shell
  responses omit the field.
- Consider exact literal colors on color-bearing properties after canonical variable output. Values
  containing `var(...)`, gradients, images, shadows, non-color values, and repeats confined to one
  node are excluded.
- Normalize equivalent supported hex and rgb/rgba forms, require consumers on at least two concrete
  nodes, sort deterministically, and cap both clusters and sampled consumers.
- Emit one `literal-cluster` warning that points to the structured evidence. The diagnostic asks the
  agent to classify ownership; it must not infer semantic equivalence from visual equality.
- Include the additive metadata in the existing final `CallToolResult` byte-budget check.

### Token pipeline guards

- If no source names exist, skip the token pipeline entirely.
- If neither code references nor rendered font-face bindings use tokens, skip plugin
  transform/rewrites and token defs.
- If rewrites produce no valid bridge entries, skip token defs.

### Variable mode overrides

- Export roots include effective modes inherited from outside the exported subtree; descendants include explicit overrides. Limit hints to collections reachable from the root's variable candidates, including aliases:
  - `data-hint-variable-mode="Collection=Mode;Collection=Mode"`.
- This hint is for agents only and must be stripped from final output.

## Text

- Use `getStyledTextSegments` where available; failures are logged (not fatal).
- Use fill data when Figma CSS omits visible text paints.
- Preserve each run's font weight and style, including normal values needed to override inherited
  bold or italic text. A dominant run must not change the typography of its siblings.

## Logging

- Emit `warnings` for inferred auto layout, depth-cap, repeated unbound color evidence, shell guidance, and token definition/resolution failures.
- Token warnings are deduplicated per node result, with at most three bounded samples per warning type. Include warnings in the final byte-budget check.
- Emit `depth-cap` warnings when tree depth is capped.
- Other degradations should be logged via the shared `logger` (prefix is automatic).
- The tool may log high-level timing info via `logger.debug` for performance diagnostics.
- Dev timing logs may include cache hit/miss counters and vector export result counters. These diagnostics are not part of the MCP response contract.

## Performance

- Call `getCSSAsync` at most once per node. Bound concurrent descendant reads and process their
  results in tree order. Do not start another read after cancellation or the deadline.
- `getStyledTextSegments` only for text nodes.
- Repeated node/style/variable/text-range/vector-analysis reads should go through one request-scoped cache context instead of pass-local ad hoc caches.
- Text-segment rendering should use that same lookup context and resolve only variable fields
  that contribute to the emitted text run.
- Shared style helpers must depend only on injected lookup readers or pure paint inputs; they must not depend on an extension-local cache type.
- Paint-style cache entries must store raw paints and size-independent facts only. Any gradient string still has to be resolved with the current node size.
- Avoid repeated vector export calls; plan and export once per tree.
- Bound parallel vector export work and merge results in source order; completion timing must not
  make the agent-facing SVG or asset order nondeterministic.
- Prepare plugin inputs at four concurrent nodes, batch at most 32 jobs per sandbox request, keep at
  most four batch Workers active, and resolve each visible instance at most once per request.
- Skip style collection for vector-root descendants (they are not rendered).
- Variable candidate scanning uses bound variables and paint references; inferred variables are not required.
- Variable candidate scanning is limited to the bounded visible tree, or the root alone for an
  early shell. Preserve native variable and style lookup semantics for each visited node without
  traversing depth-capped descendants again.
- Performance regressions should be gated with deterministic operation counts—collected/skipped CSS
  reads, semantic-cache hit/miss counts, plugin preparation/batch concurrency, and vector-export
  concurrency/order—not wall-clock thresholds.
