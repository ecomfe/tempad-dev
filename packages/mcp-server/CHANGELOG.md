# Changelog

## 2.2.0

**Restart required when upgrading from 2.1 or earlier.** Disconnect all TemPad Dev MCP
clients, wait for the local Hub and supervisor to exit, then reconnect with the 2.2 CLI.
Existing connections keep the earlier task rules until they close.

- With extension 1.2.0 or later, independent conversations can edit separate top-level
  regions in one Figma tab. Each review keeps its own feedback and cancellation controls.
  Extensions 1.0.x and 1.1.x continue to use one task per file.
- Support Queue on Codex App connections that can accept comments but cannot steer or
  interrupt an active reply. Stop still blocks further edits by that design task.
- Return the routed `sessionId` for independent node reads. With extension 1.2.0,
  single-selection code and screenshot reads include the selected `nodeId`, and
  `get_structure` returns `nextChildPage` for wide frames.
- Allow more time for screenshot exports and loading an exact page. Preserve pending
  write and readback requirements across disconnects. Read back the target before
  retrying a write with an unknown outcome.

## 2.1.0

- The 2.1 CLI returns the full tool payload in the first text block. Parse `result.content[0].text` as JSON. Screenshot links and canvas readback notices follow the payload. The CLI omits `outputSchema` from its tool list.
- A stable 2.0.1 Hub can switch to 2.1 while initialized clients stay connected. Each CLI keeps the result contract it exposed at initialization. Going forward the 2.1 updater checks the actual contracts and rollback compatibility across package version boundaries.

## 2.0.1

- Upgrade a managed 1.x Hub automatically when the stable 2.0.1 CLI starts after all
  previous clients and runtime processes have exited. Active sessions finish on 1.x.
  A rollback to a retained 1.x release performed with this CLI persists across restarts.

## 2.0.0

- Require the TemPad Dev browser extension 1.0.0 or later. Update older installations
  and reload Figma before migrating the Hub. New uploads use full SHA-256 identifiers;
  previously stored short identifiers remain readable through the active asset endpoint.
- Keep existing managed 1.x Hubs on their current generation. A disconnected installation
  can explicitly migrate to 2.0 or restore its retained 1.x release with `--migrate-runtime`.
- Let an ordinary MCP client resume its own design task after a Hub switch on the same
  running Edge. Tasks started on an older Hub still require their original host binding
  or a fresh task. Stop continues to fence the old task.
- Let tool calls admitted before a runtime handoff finish once. Keep new calls gated while
  the Hub drains, and preserve runtime state when process ownership cannot be determined.
- Deliver successful code, structure and design-system reads to OpenCode's text adapter,
  preserving structured results, the wire budget and outstanding readback notices.
- Confirm fast Claude lifecycle updates on the initial hook connection. Back off on
  unrecognized Codex streams and verify Linux process executables during discovery.
- Import local images directly through the same admission and storage checks as HTTP
  uploads. Report the current usage and reservation when an upload exceeds the quota.
- Reclaim expired assets before rejecting an upload for lack of space.
- Include node IDs in OpenCode write receipts when they fit the response budget.
- Avoid rereading verified cached modules to compute their launch fingerprint. Distribute
  source locations in the npm package and retain matching full source maps with release artifacts.

## 1.0.5

- Fixed Windows startup when the default runtime directory inherits access for another
  account, including a Codex CLI sandbox account. Eligible directories are preserved as
  `tempad-dev.legacy`, and MCP starts with a fresh private directory at the original path.

## 1.0.4

- Clarified that `get_structure` with `options.native` includes 3D transforms, origins, and
  scenes when the connected extension supports them, omitting default/empty fields while
  retaining configured disabled settings. Missing fields alone do not prove a successful clear.

## 1.0.3

- Recover the existing Hub connection when control is lost during a runtime update, without
  replaying the interrupted switch or replacing a live Hub.
- Publish supervisor status atomically so concurrent readers cannot see a partial JSON record.
- Stop background Hub recovery when the last client leaves, allowing isolated verification
  processes to shut down regardless of data/control connection close order.

## 1.0.2

- Bundled runtime dependencies and logging workers into split JavaScript files, reducing
  installation and first-run cache preparation without removing file integrity checks or durable writes.
- Added synchronous startup phase logs through first readiness, including verification,
  lock waits, cache writes, and failures. Interactive commands keep these diagnostics in files.

## 1.0.1

- Added environment overrides for writer lock expiry, control leases, automatic update idle
  windows, and incoming WebSocket payload limits. Production defaults remain unchanged;
  payload overrides cannot exceed the shared protocol ceiling.
- Shortened isolated runtime test intervals while retaining expiry, update admission, and
  payload boundary checks. Split runtime CI suites and removed duplicate test execution.

## 1.0.0

### Runtime updates

- Added verified automatic Hub updates on macOS, Linux and Windows. Compatible updates wait until
  connected clients are idle and support switching, keeping their MCP connections open.
- Added update status, `off` and `pinned` policies, explicit version switching with confirmation,
  and recovery if a replacement fails. Development checkouts never download releases.
- Preserved asset URLs and task protections across updates. Failed downloads leave the current Hub
  running; damaged unused downloads can be replaced.
- When upgrading from 0.11.0 or earlier, disconnect all TemPad MCP clients once before restarting
  their MCP servers to enable runtime updates.

### Tasks and feedback

- Fixed Claude task routing after reconnects and `/clear`, including sessions launched from Codex.
- Kept Codex queues, feedback and Stop tied to each agent's configuration when multiple clients share a Hub.
- Kept Stop effective across reconnects and restarts, including for completed, resumable tasks,
  without interrupting a later conversation turn.
- Prevented restored reviews from sending feedback to unrelated conversations, and retained
  uncertain feedback receipts instead of risking duplicate delivery.
- Refreshed completion summaries after resuming a design task.

### Canvas recovery

- Prevented overlapping canvas edits after a Hub restart when an earlier operation may still be
  running. Added `--resolve-runtime-block` for recovery that preserves Stop and requires readback.
- Blocked further canvas writes after an unknown result or unconfirmed rollback until the affected
  content is read back. This protection survives Stop, new tasks, and Hub restarts; insufficient
  reads explain what remains. Requests rejected before editing do not require an extra read.
- Added safe recovery for damaged task storage, keeping old tasks retired and recovery errors
  readable by MCP clients. Preserved saved records across version changes.

### Storage and connections

- Isolated development Hubs from installed releases with separate ports and storage.
- Added automatic cleanup of retired task details and confirmed feedback receipts after 30 days,
  retaining current open reviews, Stop protections, and feedback with uncertain delivery.
- Capped each process log at 10 MiB. Logs from exited processes are removed after seven days
  without updates.
- Tightened local file and Unix socket permissions and made storage failures actionable.
- Fixed concurrent uploads of identical assets, asset expiry during downloads, and storage
  accounting after failed cleanup.
- Prevented malformed asset requests from disconnecting agents and released resources after
  cancelled downloads.
- Prevented repeated disconnected reads from exhausting request capacity, and ignored trailing
  messages from rejected or replaced connections.
- Showed progress during longer Hub startup and prevented the agent connection process from
  hanging after startup fails.

## 0.11.0

- Fixed native Queue delivery with Codex desktop versions that bundle the CLI inside
  `codex-cli/CodexCLI.app`, while retaining discovery of older desktop layouts.
- Added `nodeIds` and multi-selection support to code, screenshot, and structure tools, including
  per-node errors, bounded batches, continuation IDs, and local asset paths for batch results.
- Extended code and screenshot batch deadlines to allow the last started root to finish, while
  retaining the shared inline response budget and existing single-node result shapes.
- Updated the token contract: `resolveTokens` changes code output while definitions retain every
  mode and alias. Legacy extensions receive upgrade guidance for resolved-token reads.
- Supports extension 0.23.0 and Agent Plugin 0.4.0 through protocol 15 while retaining protocol 13
  sessions, tasks, canvas writes, assets, and existing reads for extension 0.22.0. Unsupported new
  read options prompt an extension upgrade without disconnecting existing installations, and
  read results identify older selection/token semantics. The unversioned 0.20.0 read adapter remains.

## 0.10.0

- Replaced `begin_design`, `resume_design`, and `end_design` with `manage_design_task`
  actions `begin`, `resume`, `complete`, and `cancel`, reducing the public tool count from 12 to 10.
  Existing-task actions require the current `epoch`. Refresh the client's tool list and update
  the agent plugin together; existing extension task messages and bridge compatibility are unchanged.
- Use Agent Plugin 0.3.0 for the updated lifecycle guidance. Extension 0.22.0 remains compatible
  without an extension update.

## 0.9.0

- Added optional exact `sessionId` targeting to independent code, structure, screenshot,
  and design-system reads without changing the active MCP badge.
- Kept task-bound reads on their original extension connection, including when another connection
  reports the same session ID, and rejected attempts to override the task's target session.
- Exposed lightweight page listing and exact page-scoped component discovery with extension 0.22.0.
- Allowed initial design-system discovery and explicit page structure reads up to 45 seconds for
  cold-page loading, while preserving the shorter deadlines for ordinary reads and continuation.
- Preserved valid code and screenshot responses when optional local asset paths alone would
  exceed the inline budget, falling back to the existing asset URLs.
- Simplified always-on agent instructions and retained compatibility with released extension
  read/export paths. Use Agent Plugin 0.2.1 for the updated discovery and recovery guidance.

## 0.8.0

- Added native Codex server-queue admission and targeted cancellation through an
  automatically managed queue-only companion. Receipts retain the admitting backend
  across restarts, and uncertain writes are reconciled without duplicate submissions.

- Preserved extension 0.20.0 read/export compatibility through an unversioned wire adapter,
  separate legacy asset capability, full-content collision checks, and actionable upgrade
  errors for authoring and new read options. Task-bound calls never fall back to legacy tabs.

- Announced the extension bridge protocol versions the Hub serves, so a Hub upgrade can reach
  an extension that predates it instead of forcing both sides to ship together.
- Added design-task leases, pause/resume, anchored status, and permanent Stop cancellation.
  Codex App uses host MCP metadata and native IPC; Claude retains lifecycle and Stop hooks.
- Preserved native Codex turn identity across conversation-only MCP requests and recovered
  unambiguous active turns after reconnection, so Stop can retain its interruption target.
- Unified Codex Stop capability checks and target resolution, including after MCP disconnect.
  Missing targets now report local cancellation without implying host interruption; Stop logs
  record dispatch and outcome while exact-turn guards prevent stopping a later response.
- Added native Codex App Queue and Steer feedback with stable delivery identities, durable
  receipts, uncertain-admission reconciliation, and targeted removal of a task's queued comments.
  Queue confirms host admission independently of execution; unavailable native admission
  retains the bounded Hub waiting path when queue state is readable. Comments never fall back to hooks.

- BREAKING: supported Node.js versions are now 22.x, 24.x, or 26+, matching the upgraded runtime
  dependencies. Node.js 18 and 20 are no longer supported.
- Released declarative Figma canvas authoring as a stable MCP workflow, paired with extension
  0.21.0 and Agent Plugin 0.2.0. Release setup uses `@tempad-dev/mcp@latest`.
- Added bounded `get_design_system` catalogs, exact resource lookup, and environment-only queries
  for available font families and native styles.
- Expanded `apply_canvas` with typed native layout, text, paint/effect, variable/style, page,
  component/variant, instance, Slot, SVG, and raster-asset authoring. Variable utilities and named
  text-style classes can bind resources declared in the same call.
- Added exact page operations and native-only updates without markup, stable managed identities,
  omission preservation, deterministic placement, dependency-aware rollback, no-op convergence,
  and post-write structural verification.
- Added bounded screenshots, exact node/page structure queries, and local asset paths so desktop
  agents can inspect Hub-owned evidence. `upload_asset` stores generated raster images for canvas
  authoring without returning encoded bytes.
- Kept long-running canvas writes pending until a definitive result or extension disconnect,
  rejected stale Hub reuse, and clarified that the MCP badge selects the target Figma session.
- Paired the progressive `figma-canvas-authoring` skill with `figma-design-to-code` in the portable
  Agent Plugin and synchronized client compatibility packages.

## 0.8.0-alpha.0

- Added `get_design_system`, which builds a compact immutable catalog with deterministic cursor
  pages and short refs for component definitions on accessible pages plus local or directly
  referenced variable, collection/mode, native style, and shader definitions. It neither inspects
  canvas usage nor loads every page; exact-ref lookup returns one bounded definition only
  when needed.
- Added `apply_canvas`, a single declarative HTML + deterministic Tailwind utility write tool. The extension resolves
  catalog refs, validates the complete native result, diffs the latest canvas, applies one undoable
  patch, and performs structural verification.
- Exposed `get_screenshot` as a bounded, read-only visual validation tool.
- Added safe create and scoped incremental-update semantics with stable keys, omission preservation,
  explicit descendant/root removal, no-op convergence, dependency-aware rollback, and stable-key
  recovery through `get_structure`.
- Added typed Figma-only result state for native geometry, layout, text, paints/effects/media,
  variables, native styles, pages, authored components/variants, instances, and Slots without
  exposing Plugin API operations as tools.
- Added declarative SVG and local asset-backed image authoring without adding another model-visible
  tool. Asset identity now uses full SHA-256 digests end to end.
- Made `apply_canvas` available whenever MCP access is enabled in an editable Figma Design file;
  the extension rejects Dev Mode and native read-only files.
- Kept always-on guidance to user-priority routing and safety rules while moving authoring workflow,
  syntax, executable local-resource examples, and advanced native features into the progressive
  canvas-authoring skill. Design-system discovery is conditional rather than an authoring preflight,
  while visually inventive work grounds unspecified style through project evidence, applicable
  skills, or bounded domain research instead of generic model defaults.
- Added standard MCP annotations for read-only and mutating tool behavior.

## 0.7.1

- Aligned MCP server identity metadata around the stable `tempad-dev` name and human-readable
  `TemPad Dev` title.

## 0.7.0

- Hardened local WebSocket admission, active-extension routing, and connection-owned tool results
  while preserving the existing zero-configuration connection flow.
- Protected the asset HTTP server with capability URLs, extension-origin CORS checks, aggregate
  quotas, bounded concurrency, and request timeouts.
- Tightened browser-gateway result validation and expanded real-socket, abuse-limit, and lifecycle
  regression coverage.

## 0.6.3

- Improved the local browser-gateway connection flow so users do not see noisy failed WebSocket port probes while the MCP server is not running.

## 0.6.2

- Added support for the extension's browser gateway connection flow, including keepalive messages and streamlined active-session state.
- Improved MCP error handling when no active Figma session is available.

## 0.6.1

- Fixed duplicate Hub startup races by keeping a renewable lifecycle lock for the running Hub and probing stale sockets before removing them.
- Improved MCP connection troubleshooting text for the Agent integration preferences.

## 0.6.0

- BREAKING: the minimum supported Node.js version for `@tempad-dev/mcp` is now `18.20.0`.

## 0.5.1

- Unified MCP tool inline budget enforcement around `64 KiB` `CallToolResult` bytes and simplified `get_code` warning guidance to rely on shell inline comments and returned `data-hint-id` values.

## 0.5.0

- Added themeable SVG metadata persistence through the asset HTTP server, asset store, and `get_assets` responses.
- Updated MCP tool descriptions and instructions for smart vector delivery, Host app aware SVG integration, and single-channel `themeable` semantics.

## 0.4.5

- Updated `get_code` tool guidance and summaries for shell responses that list omitted child ids in inline comments.
- Blocked unsafe MIME-derived asset extensions in asset URL handling.

## 0.4.4

- Improved tool call stability when multiple MCP clients are connected to the same hub.

## 0.4.3

- Improved failed tool call reporting with explicit MCP error codes in responses.
- Improved troubleshooting for `get_code` and other tool failures with clearer diagnostics.

## 0.4.2

- Updated default tool exposure so `get_screenshot` is no longer listed in normal MCP tool discovery.
- Updated asset guidance to URL-first downloads via `asset.url` for image and SVG bytes.
- Removed asset retrieval through MCP `resources/read` and aligned tool summaries with the URL-first asset flow.

## 0.4.1

- Fixed deps for shared utils package and moved it to devDependencies.

## 0.4.0

- Minor version bump to align with TemPad Dev extension `0.17.0` release.
- No MCP server runtime behavior changes in this release.

## 0.3.13

- No longer bundle `zod` into the distribution to reduce size.

## 0.3.12

- Improved tool troubleshooting by propagating structured error codes end-to-end.
- Refined MCP instructions/tool guidance to reduce prompt bloat while keeping failure-path recovery actionable.

## 0.3.11

- Improved asset download compatibility: accept `/assets/{hash}.ext` while keeping `/assets/{hash}`.
- Normalized MIME types and derived image extensions for stored filenames and download URLs.

## 0.3.10

- Assets are tool-linked and ephemeral: `resources/list` intentionally returns an empty list to avoid cross-session pollution.
- Added asset cleanup TTL configuration and improved asset lifecycle handling.
- Improved `get_code` usage instructions and layout guidance.

## 0.3.9

- Improved asset HTTP server robustness (upload/download error handling and request logging).

## 0.3.8

- Improved Node.js ESM compatibility for `npx @tempad-dev/mcp` consumers.

## 0.3.7

- Updated package dependency classification: moved `@tempad-dev/mcp-shared` to devDependencies (bundled into `dist`).

## 0.3.6

- Updated build bundling to include workspace-internal deps in `dist` for more reliable installs/runs.

## 0.3.5

- Version bump only.

## 0.3.4

- Monorepo migration of the MCP server package (no behavior change intended).

## 0.3.3

- Version bump only.

## 0.3.2

- Improved server-side logging and operational stability.

## 0.3.1

- Version bump only.

## 0.3.0

- Added `resource_link` blocks to tool outputs to make assets easier to fetch via MCP resources/HTTP fallback.
- Hid `get_assets` from the default tool list (used internally for resolving asset descriptors).

## 0.2.1

- Improved error handling and diagnostics around socket closure, asset uploads, and token/variable resolution.

## 0.2.0

- Introduced an asset pipeline (HTTP upload/download + on-disk store) to avoid embedding large binaries in tool results.
- Standardized tool parameters around a single `nodeId` and added token resolution options.

## 0.1.0

- Initial MCP server release (stdio MCP + WebSocket hub) exposing `get_code`, `get_structure`, `get_screenshot`, and `get_token_defs`.
