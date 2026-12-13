# MCP context strategy

This document records the current context-control strategy for TemPad Dev MCP outputs.

## Goals

- Reduce tool outputs that trigger upstream client/model truncation.
- Keep the model-visible tool count and call flow stable; prefer compact additive metadata on
  existing read tools over new retrieval tools.
- Prefer lightweight metadata in MCP responses; avoid shipping large image payloads through context.

## Decisions

1. Always-on context contains only universal routing and safety rules.
   - Server instructions establish file-scoped evidence, declarative writes, exact identity, and
     asset-access semantics without embedding a canvas-design workflow.
   - Tool descriptions explain selection and the essential contract; field descriptions explain
     only local shape, identity, omission, and removal semantics.
   - Task-specific workflows, resource policy, design judgment, syntax, examples, and advanced
     native features live in triggered skills and their progressive references.
   - Tool results carry factual recovery instructions only when that condition occurs.
   - Unscoped read tools resolve `figma.currentPage.selection` at invocation time rather than a
     reactive UI cache, so navigating to another page cannot silently reuse the previous page's
     selection.
   - Independent read tools may pass an exact `sessionId` returned by `list_design_sessions` to
     target a connected Figma tab without changing the active badge. Omitting it preserves the
     existing badge-selected default. A task-bound read cannot override its task's session.
     Independent node reads return their routed `sessionId` for follow-ups. Preserve it alongside
     exact node IDs even if the active badge changes. A legacy extension may leave no room for
     that field, so pin a known session up front when working across files.
2. `get_code` supports independent node-set reads with a shared inline budget guard.
   - `get_code`, `get_structure`, and `get_screenshot` accept mutually exclusive `nodeId`/`nodeIds`;
     omitting both snapshots the current selection. Exact duplicate IDs are read once in input order;
     overlapping ancestor/descendant targets are preserved.
   - Code and screenshots retain flat single-node results and identify an implicit selection
     with its captured `nodeId`. Explicit `nodeIds` and multi-selection
     return keyed per-node success/error entries. Continue `remainingNodeIds` with exact `nodeIds`
     and unchanged options. No combined parent, cross-root token map, or composite image is invented.
   - Code/screenshot batches run sequentially for at most eight roots and stop starting roots after
     ten seconds. Pending IDs remain explicit when the byte or work budget ends a batch.
   - Budget is computed on the final `CallToolResult` UTF-8 bytes (`64 KiB` default).
   - If over budget, prefer a shell response that preserves the current node wrapper and omits direct children.
   - Warnings stay lightweight (`type + message` only); shell continuation lives in the inline omitted-child comment, and depth-cap recovery relies on returned `data-hint-id` values.
   - Unresolved-token full responses may add bounded `literalClusters` metadata for repeated unbound
     colors, with concrete sampled consumer nodes and properties plus one lightweight warning. The
     evidence makes missing coordination observable without claiming that equal colors share one
     semantic owner; resolved-token and shell responses omit it.
   - A bounded descendant-text preflight enters a root-only shell path when UTF-8 text alone proves
     the response cannot fit, avoiding descendant variables, plugins, collection, assets, and full
     rendering. Other overflow causes still reuse full-tree context for correctness.
   - Only fail fast when a usable shell cannot be generated.
   - Hub-added local asset paths are optional; if they alone would exceed the final inline budget,
     the Hub returns the code and its asset URLs without those paths.
   - `tokens` always carries definitions, modes, and aliases. `resolveTokens` only
     inlines code values for each consumer. Root-local token warnings preserve unresolved
     references and report missing/ambiguous metadata within the same response budget.
3. `get_structure` returns exact roots and compacts output by default.
   - When node and page identity are omitted, accept one or more visible roots from the current selection.
   - Preserve actual root identity, including wrappers. Both construction and byte compaction visit
     roots before descendants, then proceed by level; the first subtree cannot displace later roots.
     `options.depth: 0` reads roots only. Invalid explicit/selected peers appear in `errors`, and
     omitted roots appear in `remainingNodeIds`; `truncated` also covers omitted descendants.
   - For a wide frame, read one parent with `options.depth: 1`. Follow `nextChildPage` with
     the same session or task until absent. Each request uses ordinary exact node IDs at depth
     zero. The first root repeats the parent and the remaining roots are its next visible
     children in document order. The extension sizes each continuation for both the current
     ID list and the next response, including native properties and room to continue.
     For an exact selection, follow only `remainingNodeIds` and ignore sibling suggestions.
     Older extensions may defer roots during traversal. Read those IDs before continuing
     with the original page's `nextChildPage`. If children change, restart from the parent.
   - Bound outline construction to the nodes needed for the node limit and truncation signal;
     automatic depth selection also stops counting once it can determine the cap.
   - Normalize/trim long names.
   - Round geometry values.
   - Include `authoringKey` only on TemPad-managed nodes, allowing later sessions to resume updates
     without retaining an earlier apply response.
   - Iteratively reduce node cap until the formatted result, including exact page context when
     supplied, enters the shared inline budget.
   - The byte check can select fewer nodes than the initial bounded candidate. Construction is
     bounded, but may include nodes omitted by byte-budget fallback. Preserve the existing cap
     steps and exact formatted-byte check when changing this path.
4. `get_screenshot` is visible but selective.
   - It returns one bounded PNG per root through MCP `resource_link` blocks to existing capability URLs.
   - When the local Hub owns the bytes, the descriptor also exposes the same ephemeral file through
     `asset.localPath`, avoiding a loopback download from sandboxed local clients.
   - Normally use one final check for a new composition or material visual change; skip mechanical
     text, token, prop, and hierarchy-only edits.
5. Image/SVG bytes do not enter tool JSON.
   - Read-tool outputs expose a temporary `asset.localPath` when local bytes are available and retain
     `asset.url` as the capability-bearing fallback; asset resources are not exposed via MCP
     `resources/read`.
   - Canvas inputs use small inline SVG or a full Hub SHA-256 hash. Hash-addressed bytes cross only
     the bounded extension bridge.
6. `get_design_system` separates resource definitions from environment font availability.
   - Resource discovery returns a deterministic immutable catalog only when existing-resource reuse is permitted and relevant; direct or new local
     resource authoring does not require it.
   - Normal discovery targets 16 KiB and uses short catalog-scoped refs.
     A single verbose entry may exceed that target but must fit the final 64 KiB response.
     Component option/property summaries are reduced with omission counts before rejecting
     an oversized entry; the immutable catalog retains the complete property definitions.
   - It reads definitions only and performs no canvas-usage, text, semantic, or relevance retrieval.
   - Components, variables, and styles are interleaved before advanced collections and shaders.
   - Component discovery uses optimized type-filtered queries on already-accessible pages and never
     loads a page by default; variables, styles, and shaders use their file-level definition APIs.
     Optional `scope: "pages"` lists page IDs without a component scan, and a `pageId` discovery
     loads and scans only that explicitly selected page. Page listing fails explicitly if the page
     index is unavailable. Default discovery warns when it can inspect only the current page, or
     when other-page component scans may be incomplete even if a query succeeds without loading.
   - Omitted counts and a cursor expose the remaining immutable catalog without another read.
   - Variable `cssName` and TEXT-style `className` aliases refer to exact catalog identities;
     collisions are disambiguated, never matched by equal values or first occurrence.
   - `scope: "fonts"` reads only `listAvailableFontsAsync()`, including for independent designs.
     Search returns family names; up to eight exact families return native faces and explicit
     missing families. Each page is capped at 32 entries and 12 KiB of structured data; cursors
     repeat the same filters against current environment availability. Names are never truncated
     into unusable font identities. Availability does not imply glyph coverage.
   - An exact component ref returns a bounded usage contract with valid variants, default layout,
     semantic anatomy, and a node id for selective visual inspection; every exact result remains
     under the shared 64 KiB limit.
7. `apply_canvas` always performs structural verification without adding a read call.
   - The public schema exposes stable outer object boundaries but keeps the full native schema out of
     always-on context.
   - Complete, executable variable/style and component recipes live in matching progressive skill
     references and are contract-tested against the public and resolved schemas.
   - Call-scoped `theme` maps CSS names and `type-*` classes to existing catalog refs or local
     authoring keys. The markup compiler lowers these to the same native bindings as explicit
     attributes/sidecars. New systems can define and consume resources in one call; later calls
     reuse stable keys without sending definitions. No persistent implicit theme registry is added.
   - Visual verification is one explicit `get_screenshot` call after new or materially changed
     visual work, not an automatic response payload or iterative loop.
   - Resolved native-schema failures return at most four actionable field paths and bounded
     messages.
8. Every tool declares MCP read-only, destructive, idempotence, and open-world hints.
   - The hints improve client planning but never replace deterministic write controls.

## Why

- Different agent clients apply their own MCP/tool output limits before model context limits.
- Repeating task workflows in server instructions, tool descriptions, skills, and every response
  spends attention without adding evidence.
- Leaving advanced fields completely untyped gives a private dialect no usable model prior; fully
  expanding the native schema overwhelms the task. Stable outer types plus on-demand executable
  examples preserve both callability and attention.
- Partial/truncated code increases hallucination risk in downstream agents.
- Shell responses preserve parent composition facts without relying on arbitrary string truncation.
- Character-only truncation does not map well to tool response byte budgets.
- Image and SVG payloads are high-context-cost and do not need to be embedded in model input.
- An unreliable relevance heuristic is worse than explicit deterministic paging because it can hide
  valid design-system facts while presenting its output as task-specific.
- Style is contextual judgment rather than protocol state. Keeping its evidence and synthesis in a
  progressive skill reference avoids a permanent style taxonomy while preventing an unspecified
  request from collapsing to the model's highest-probability visual defaults. The reference frames
  requirements before candidate names, creates contrast when a salient default could materially
  fixate the result, and keeps coherence after selection; it does not prescribe a rotating catalog
  of aesthetics or mandatory research ceremony.

## Non-goals

- No chunked `get_code` protocol.
- No artifact manifests or additional retrieval abstractions.
- No separate style-definition or pagination tools; continuation and exact-ref lookup reuse the
  same immutable catalog and tool.
- No `style` field, fixed domain-to-aesthetic map, or automatic reference payload in MCP.
