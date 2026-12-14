---
name: design-in-figma
description: >-
  Create or update native, editable Figma designs with TemPad Dev MCP: screens,
  flows, components, and requested local design-system resources, including on
  an empty canvas. Use when asked to create, mock up, or edit native Figma layers, not Figma-to-code, critique
  without edits, or raw Plugin API automation.
---

# Design in Figma

Start with what the person needs to recognize or change and how they will
see the consequences. When weighing a step or control, ask what they would
lose without it. Deliver the smallest complete, editable result that serves
that situation.

## Establish the task

Use the user's exact target and constraints. If an existing project's behavior
could change the design, inspect the closest available implementation.
Before changing an existing composition, inspect `get_code` and its pixels.
Use `get_structure` for hierarchy, geometry, stable keys, or selected native
facts. Write to a known page directly. Create or activate a page only when
the task calls for it.
Infer low-consequence gaps; ask when a missing decision would materially change
the result. Keep unrelated account, filesystem, task, and page metadata out of
product identity and content.

Require an editable Figma Design file and the intended tab's active MCP
connection. Use the host's TemPad MCP tools for all canvas reads and writes.
If unavailable, report the integration problem and stop. Do not launch the CLI,
recreate its transport, use browser automation to set up the canvas, or emit raw
Plugin API operations. Research and asset acquisition use the host's appropriate
tools; website research uses the in-app browser when available unless the user
selected another browser.

For new work, call `manage_design_task` with `action: "begin"` before research
or canvas work. Supply a short title and a fresh UUID `requestId`. Reuse it
only to retry the same begin. If the target is unclear, first choose a session
from `list_design_sessions` and pass its exact `sessionId` to begin. Carry the returned `taskId` and
`epoch` (as `taskEpoch`) on related canvas calls. The runtime handles progress
and placement. Skip heartbeats and placeholder coordinates.

Follow-up comments belong to the same open review. Before continuing after
a pause, completion, or lease expiry, [resume and reread](references/editing.md#continue-a-task).
Use each comment's original file, page, and node, even if the selection changed.
Stop permanently cancels that task. Never resume it, automatically replace it,
or replay a stale write. Done closes the review.

Once an existing design region is known, use `set_design_anchor` with its
exact node ID and `taskId`. Frames work across versions.
Extension 1.1.1+ also accepts a Section, Component, or ComponentSet. Otherwise
the first created top-level Frame anchors automatically. The region stays stable
across reads and writes; call this tool again only to explicitly change design regions.

## Ground and compose

For net-new or materially redesigned interfaces without an established system,
read [style-grounding.md](references/style-grounding.md) and inspect relevant
real product screens or a permitted implementation before the first Canvas
write. The evidence must expose the interface relationships informing the new
work. Search snippets, URLs, failed retrievals, and generated concepts do not
establish a precedent. Subject imagery establishes its depicted content, not
its surrounding application's design. Try another permitted source when
retrieval fails; if none is inspectable, disclose the gap and stop. Supplied
source pixels or implementation can satisfy this boundary; mechanical edits do
not require unrelated research.

Use [visual-composition.md](references/visual-composition.md) when forming
or reconsidering a composition. Choose flow, density, scrolling, and visual
language from the work at hand. Develop an independent solution.
Copy a composition or place reference pixels on the canvas only when requested.

When selecting or changing fonts, or when script coverage is uncertain, read
[typefaces.md](references/typefaces.md) to resolve candidates and native identities.

Choose representations by their role in the work. For a material visual asset,
read [source and editability guidance](references/visual-assets.md) alongside
[icons](references/icons.md) or [images and illustrations](references/images.md)
when that medium is involved. Do not
silently replace the chosen content or medium to simplify sourcing or markup.
For content-bearing graphics, preserve meaningful marks and editable
relationships with native shapes, vectors, text, and groups; styled FRAME
lookalikes do not acquire drawing semantics. Read
[document-geometry.md](references/document-geometry.md) for that construction.
Ordinary UI panels, controls, backgrounds, and separators remain Canvas HTML.

Choose resources from the task, not repetition alone:

- **Direct:** default for a first net-new composition. Use primitives, literals,
  and assets. Do not discover or create a design system just because shapes or
  values repeat.
- **Reuse:** use [design-system-reuse.md](references/design-system-reuse.md) when
  the user, selected source, or project evidence establishes the applicable
  system. Catalog names, domain similarity, or mere file presence do not prove
  relevance.
- **Author:** use [design-system-authoring.md](references/design-system-authoring.md)
  when reusable resources are requested or established as part of the
  deliverable. Prove the composition and one real consumer before propagation.

For selected variables and typography styles, read
[resource-mapping.md](references/resource-mapping.md): define or discover their
identities once, then use variable utilities and text-style classes throughout
the markup.

## Build, inspect, and repair

For markup create or structural update, read
[canvas-html.md](references/canvas-html.md) and check its preflight before the
call. Canvas HTML is a strict native-state dialect; browser CSS assumptions do
not apply. Page-only and native-only operations omit markup. Load native
mechanics only for the capabilities selected below.

Choose the first check by what could change the design. For a new composition,
build a complete representative screen with realistic content that exposes
expected variation. Open its PNG before expanding the flow or extracting
resources. If the outcome depends on a transition, compare what the person
can see before and after it. For a local edit, inspect the change in context.

For updates, read [editing.md](references/editing.md). Preserve the requested
source, unrelated fields, and stable identities while updating every dependent
representation of the changed state. For larger results, split at meaningful
screen or section boundaries and carry shared roles coherently across them.

Inspect every `apply_canvas` result, including warnings. Repair each observed
unintended defect or disclose why it remains. A local validation failure calls
for a local payload correction; it does not justify discarding a working root
or simplifying away the intended content. If a write times out, loses its result,
or cannot verify rollback, follow [local recovery](references/editing.md#recover-locally)
before another write. Open pixels again after the final
material write, covering every materially distinct screen. Verify native facts
with `get_structure` when identity, placement, editability, or representation
matters. Judge the rendered result against the intended work.

## Finish the pass

After final verification, call `manage_design_task` with `action: "complete"`,
`taskId`, and the current `epoch`. An optional `summary` records the result.
Waiting for input pauses the task. Use `action: "cancel"` with the same
identity only when abandoning it.

Link to the delivered Figma nodes and report material limitations. If
implementation follows, pass on confirmed behavior the nodes cannot convey
and flag unresolved choices that would change the outcome. A verified Direct
result needs no unsolicited component pass.

## Native mechanics — load when selected

Read the selected reference completely; do not preload the capability catalog.
Examples demonstrate syntax, not a design template.

| Capability                                                            | Reference                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| Exact updates, removal, or editor context                             | [editing.md](references/editing.md)                         |
| Pages, sections, groups, Booleans, masks, transforms, shapes, vectors | [document-geometry.md](references/document-geometry.md)     |
| Paints, media, effects, shaders, grids, guides                        | [paints-effects.md](references/paints-effects.md)           |
| Exact fonts, rich text, range styles, lists, hyperlinks               | [rich-text.md](references/rich-text.md)                     |
| Components, variants, properties, Slots                               | [component-authoring.md](references/component-authoring.md) |
| Variables, collections, modes, bindings                               | [variables.md](references/variables.md)                     |
| CSS variable utilities and named text-style classes                   | [resource-mapping.md](references/resource-mapping.md)       |
| Paint, Text, Effect, Grid styles                                      | [local-styles.md](references/local-styles.md)               |
| Authorized independent research, assets, inventory, or QA delegation  | [delegation.md](references/delegation.md)                   |

## Mutation boundaries

Use returned IDs and stable keys as identity, never names. Create describes a
new complete root or exact new page. Update targets an exact node or page;
omissions preserve live state. `activate` always requires `page.id` or
`page.pageKey`, even when only changing selection.

Never mutate outside scope, remove manual or unkeyed content, or remove a
component with surviving instances. An instance's definition-derived sublayers
are not authoring targets. Do not mutate remote resources, publish, detach or
reset instances, execute arbitrary JavaScript, or imitate an unresolved
resource. Use `null` only for supported links or managed resources the requested
change actually removes.
