# Design tasks, client integration, and feedback

Product terminology follows [Design comments](../product-description.md#design-comments).
A design task binds one agent conversation to an exact Figma file and runtime. A
turn ending pauses work; it does not complete the requested design or close its review.

## Ownership

| Layer                                                  | Responsibility                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------------- |
| `packages/shared/src/mcp/design-task.ts`               | Task, epoch, client, action, and draft contracts                 |
| `packages/mcp-server/src/design-tasks.ts`              | File leases, routing, operation draining, recovery, and results  |
| `packages/mcp-server/src/agent-clients/`               | Host identity, native lifecycle, capabilities, and delivery      |
| `packages/extension/mcp/design-task.ts`                | Final page execution fence and native anchor                     |
| `packages/extension/composables/mcp.ts`                | Tab state, restoration, and actions                              |
| `packages/extension/components/DesignTaskStatus.vue`   | Task status and anchored controls                                |
| `packages/extension/components/DesignTaskFeedback.vue` | Comment presentation, focus, and input events                    |
| `packages/extension/composables/feedback-state.ts`     | Comment edits, persistence, submission, and delivery receipts    |
| `packages/extension/composables/feedback-canvas.ts`    | Feedback canvas markers, scope, projection, and popover geometry |
| `packages/extension/mcp/broker/`                       | Registered page routing and durable drafts/reviews               |
| `agent-plugin/src/clients/`                            | Authored Claude lifecycle hooks and hook transport               |

The Hub owns task records and serializes file operations. The executing page
enforces edit scope. Protocol 16 allows distinct callers in the same Figma
session to keep independent reviews, each with its own status bar, anchor,
drafts, Stop and Done. The Hub includes the other current task IDs with each
state update. Protocol 15 keeps one current task per file.

Runtime metadata establishes conversation identity. Codex supplies thread/turn IDs
per request; the CLI handshake describes its own process, independently of the
process that started the shared Hub. Claude's exact `claude-code` client identity
and installed hooks identify Claude. That explicit client identity takes precedence over
inherited Codex environment or request metadata; only Claude hooks bind its conversation.
After a Hub reconnect without a client handshake, inherited Codex environment alone
cannot establish conversation identity; request metadata must identify that conversation.
Task titles, display names, and focused windows never determine routing.
Without a conversation identity, ownership stays with the MCP transport. After a Hub
switch, an ordinary MCP client can reclaim its task through the same running managed
edge. The Hub matches a digest of that edge's session ID and private registration token.
A new edge process or an older snapshot without this proof cannot reclaim the task.

`AGENT_CLIENTS` distinguishes integration support from live capabilities. Codex App and
host-reported Codex conversations retain comments and drafts while native delivery is
unavailable. Claude, Codex CLI, and other clients get status, Locate, and Stop/Done,
without mounting feedback UI or loading or deleting previously saved drafts.
The persisted `unknown` kind behaves like `other`. Old `continue` submissions remain
readable to preserve drafts; current delivery uses Queue or Steer.

## Task lifecycle

- Badge activation chooses the default Figma session. `list_design_sessions` exposes
  exact choices. `manage_design_task({ action: "begin", title, requestId, sessionId? })` binds a task
  and requires its page to acknowledge the session, file, page, and epoch. Reuse a
  request ID only for the same begin request; changing its title or explicit session
  returns `REQUEST_ID_CONFLICT` without changing the original task.
- Carry `taskId` and the returned lease epoch as `taskEpoch` on task work. Hub,
  broker, and page verify the route. Exact node/page operations can address another
  page in the file; implicit operations reject a changed current page. Explicit
  activation updates the task's page context.
- Only task work renews the five-minute idle lease. Pings, status reads, capability
  checks, and UI activity do not. `get_design_task` supplies recovery state without
  renewing ownership.
- `manage_design_task({ action: "resume", taskId, epoch })` resumes a paused, expired, interrupted, or
  completed task only while its review remains current and open. It
  repeats the page acknowledgement, increments the epoch, and requires a successful
  `get_structure` or `get_code` read before writing. A new pass clears the previous
  result snapshot while retaining accumulated result node IDs; its first completion
  captures a fresh summary and timestamp, and same-pass retries preserve that snapshot.
  Preserve the anchor and page
  binding; reconstruct changes from current native state instead of replaying writes.
- `manage_design_task({ action: "complete" | "cancel", taskId, epoch, summary? })` completes or abandons the
  design pass. Completion rejects while an operation is running, releases ownership, and
  leaves the same review open for comments. It does not act as the user's Done.
- This single public lifecycle tool replaces `begin_design`, `resume_design`, and `end_design`.
  All actions except `begin` require the current epoch. Reload client tools and update the agent
  plugin together; the extension bridge task messages and state machine are unchanged.
- Figma **Stop** immediately fences subsequent page operations and cancels pending
  feedback. A running transaction drains consistently through `stopping`, then the
  task becomes permanently `cancelled`. A delayed lifecycle event, reconnect,
  higher epoch, or taskless write cannot revive it. Applied changes remain.
- **Done** closes the review, persists its closure, and clears this round's saved
  comments and unsaved buffers before dismissing controls. It waits for pending
  storage/delivery work; a failed clear remains retryable. For a completed review
  with unsent content, it asks for confirmation before discarding that content.
  Neither elapsed time, refresh, disconnection, nor viewing the result counts as Done.

Respect Stop without automatically replacing its task. Further requested or necessary
work may explicitly begin a fresh task after the running operation drains; no separate
Figma unlock or additional user turn is required. A new task from the same caller
supersedes its previous inactive review. A different tab still requires an idle
file and takes over the previous reviews.

### Concurrent edits

Begin binds the conversation before research. An ordinary edit claims the
top-level page child containing its target. A new independent root is claimed
by its returned ID after native placement. This keeps edits beneath the same
Section or layout parent together. Page operations, removals, shared resources,
components and uncertain scopes require exclusive editing. An anchor controls
placement of the status bar and grants no write authority.

Claims last through verification and end with the active lease. A peer that
could have read an earlier state must reread the changed region before editing.
The page checks ancestry again after asynchronous preparation. This protects
cooperating tasks in the same document. Human edits and other runtimes do not
participate in these claims.

The Hub serializes operations per file across connected tabs. Independent reads can
run between operations; taskless writes still obey file occupancy and Stop fences.
A cancelled consumer wait, timeout, or lost socket is not proof that native execution stopped.
Occupancy remains until a definitive result arrives, a fresh same-browser tab inventory proves
closure, or a changed document ID proves reload. Idle snapshots and missing registry entries
alone are insufficient: reconnecting the same document must still await the result or a manual
reload. Disabling integration during execution keeps its result channel open until settlement. A stuck
runtime may require reloading that executing tab. This coordinates the Hub's sessions,
not human editing, other devices, or unrelated services.

## Persistence and recovery

The Hub atomically stores task identity, current-file ownership, results, Stop/Done
fences, and per-file readback markers under `~/.tempad-dev/state/`. Current, open reviews
have no idle eviction. Closed, cancelled, and replaced task details are retained for 30 days
from retirement; running operations must settle before their records can be removed. Existing records without a
retirement timestamp start their retention window when first loaded by a retention-aware
Hub. Lease expiry is not a history timestamp.

Begin and resume publish a new lease only after its snapshot is saved. If a resumed lease cannot
be saved, retain the previous status, epoch, result, and readiness; storage recovery can then retry
the same resume without having exposed an active lease that would disappear on restart.

Before dispatching a canvas write, the Hub saves the execution and its generation-scoped
readback marker in one snapshot.
If saving fails, no write is dispatched and the previous marker is retained. A definitive
success, rejected dispatch, or confirmed pre-write failure clears only that operation's
generation. A lost result or failed mutation attempt retains the marker across Hub restarts,
Stop, and new tasks. A qualifying read must start after the previous execution settles
and complete against the same file generation. A late receipt or document replacement
cannot qualify an already running read. A fresh `get_structure` or
`get_code` result with a surviving node, or an exact `get_structure` page snapshot, clears
the file marker. An empty page snapshot is valid; empty selection, failed-node-only
results, screenshots, and resource catalogs are not. Task resume/reconnection separately
requires a usable read by the current task owner; another task's read cannot satisfy that
lease's `needsRead` requirement.

Operator recovery saves the retired execution and its inactive task lease together.
If storage fails, the original lease and any pending Stop remain in force. The Hub
publishes the new revision only after the save succeeds.

Expired task IDs cannot be queried or resumed. The Hub retains a small fence per affected
file so an old tab cannot recreate a removed task or bypass a previous Stop with taskless
writes. A fresh task can still begin normally. Same-owner retries of a removed begin request
are rejected until that owner disconnects; historical request identities are not archived
indefinitely. Snapshot downgrade to a Hub without these retention fences is unsupported.

On restart the Hub restores
metadata with fresh epochs and inactive leases; it never restores transport authority,
running operations, or advertised capabilities. The original conversation or owning
managed edge must reconnect, resume explicitly, and reread before writing.

The original browser tab can recover its current task when browser identity, extension
origin, tab ID, and file match, the old session is absent, and a new document ID proves
replacement. An interrupted task receives a fresh epoch and acknowledgement; paused,
expired, and completed tasks retain their status. No alternative tab is selected by
elimination. A live original session wins over a copied or stale tab snapshot.

The tab keeps its reviews, acknowledged IDs, anchors, and toolbar offset in session storage.
An unacknowledged snapshot restores controls but never authorizes execution. Running
snapshots appear interrupted until confirmed by the Hub. Wrong-file, malformed, missing,
or unavailable storage cannot attach unrelated state. The page includes its saved reviews
in its enable handshake. The broker retains current reviews by task ID and synchronizes
matching claims through session inventory. A saved tab may recover a missing review with
an inactive lease only if no newer task owns the file and no retained cleanup fence exists.

Done persists a closure fence before clearing drafts. It propagates through reconnects
and worker restarts, and notifies other tabs locally even without a Hub. Late messages,
autosaves, and delivery receipts cannot reopen or clear a later round. Stop clears
unsent comments and dismisses cancelled controls after pending work and local saves
settle. If cleanup fails, cancellation remains in effect and Done retries cleanup
explicitly, without confirmation; task refreshes do not retry it automatically.
The panel retains that recovery action even without a usable anchor. This is local
persistence, not cross-device history.

## Host integration

Normal setup is the browser extension plus the agent host plugin and its trust prompts.
The runtime owns discovery, conversation binding, and reconnection. Manual control URLs,
environment edits, helper processes, and agent-driven connection setup do not establish
host support. Protocol tests verify mechanics; live claims require the installed plugin
against the actual host.

`pnpm agent-plugin:build` derives each installation channel from `agent-plugin/src/`.
Published targets carry only their own installer layout; the ignored local development
package carries both native host layouts and launches this checkout's MCP runtime. Only
Claude registers lifecycle hooks. The [agent plugin invariants](../../AGENTS.md#agent-plugin-invariants)
own the channel-to-target mapping and generated-payload rules.

### Claude lifecycle hooks

The hook client connects only to the existing TemPad Hub. Its versioned private requests
carry host session/turn identity and, after successful begin/resume, task identity.
Subagent events are excluded. Events are `PreToolUse`, `PostToolUse`,
`UserPromptSubmit`, `Stop`, and `SessionEnd`.

The CLI keeps Hub-confirmed Claude bindings in memory through a private subscription;
binding updates never reach the MCP host. After a Hub reconnect, the cached identity
requires a matching active lifecycle hook in that Hub before reclaiming a task.
For a new MCP process, `CLAUDE_CODE_SESSION_ID` is only a candidate: it requires both
the exact `claude-code` handshake and a matching lifecycle hook. SessionEnd clears
pending and confirmed candidates, and a cleared CLI never falls back to its startup
identity. An absent or mismatched identity leaves old tasks fenced. Claude documents
the startup variable for [explicit session resumes](https://code.claude.com/docs/en/env-vars);
`--continue` and interactive resume may retain a different startup identity and must
not be inferred from a task ID or the most recent hook.

Hooks carry lifecycle identity and one-time Figma Stop notices only. They never carry
comments, advertise feedback capabilities, block turn completion to deliver a review,
or acknowledge comment delivery. Updated plugin clients suppress comment batches offered by
older Hubs instead of emitting their context.

Host Stop and SessionEnd pause the matching design task. Turn IDs fence late
events. Figma Stop is permanent cancellation: its installed-hook notice is delivered once
at a tool boundary, independently of the immediate local write fence. Immediate host
interruption is not enabled for Claude.

### Native Codex lifecycle and Stop

Codex binds each MCP request using host-supplied thread/turn metadata. Old installed
Codex hook callbacks are ignored. Conversation-only requests retain the existing turn
binding; a reconnected binding without a turn ID can use the single active turn in the
native lifecycle snapshot. Explicit request turn metadata takes precedence. The Hub
follows the exact local conversation owner through `thread-stream-following-changed`
and versioned `thread-stream-state-changed` broadcasts. It retains only turn IDs and statuses from legacy or canonical history.
Content deltas are ignored after decoding. Lifecycle patches update a minimal projection
of turn IDs and statuses, publishing only after the whole batch succeeds. The native API
still sends a full initial snapshot; revision gaps, unsupported lifecycle patches, and
reconnection require a fresh snapshot. Unknown versions, timeouts, disconnection, and owner loss clear
the observed state and retry discovery. Reconnection never resumes a cancelled task.

Terminal turn states pause the matching design lease. A subsequent design turn must
resume and reread before writing. Other conversations and stale stream revisions cannot
pause it. Status subscription never loads or navigates an absent conversation.

Figma Stop cancels the task and pending comments locally before requesting
`thread-follower-interrupt-turn` with `expectedTurnId`. The owner checks that the exact
turn is still active; it cannot stop a newer turn. The response must identify the same
owner and interrupted turn, or confirm that the turn has ended. Failure to confirm host
interruption does not undo the local write fence. Capability reporting and Stop use
the same target resolver: an exact bound turn takes precedence; otherwise the single
active native turn can recover a target after MCP disconnection or delayed state
arrival. Missing or ambiguous targets disable the interruption capability and produce
an explicit local-only Stop result. The target is captured before cancellation callbacks;
an IPC no-op never retries against a newer turn. Hub logs distinguish missing targets,
dispatched interruptions, acknowledgements, and failures. There is no hook fallback.

### Codex feedback: native Queue and Steer

Each CLI registers its resolved host paths before forwarding MCP requests. The Hub scopes
queue readers, helper environments, availability caches and lifecycle subscriptions to that
context, independently of which client started it. Saved Hub tasks and delivery receipts retain
the context across reconnects and restarts; these paths are never included in public task data.
Task reconnection and delivery deduplication use the Codex home and SQLite home, not `HOME` or
temporary discovery paths. A verified reconnect refreshes those discovery inputs. Claude task
binding does not compare Codex paths. An older CLI must be updated and its MCP server restarted
in the host before native feedback is available; reconnecting the same old process is insufficient.
Canvas access and local Stop remain available. Context paths are
discovery inputs, not conversation ownership evidence; native verification is still required.

Where legacy admission is available, Queue admits comments into Codex's local native
queue and settles after the host acknowledges storage. The Hub serializes submissions per conversation, reads the
latest committed `queued-follow-ups` snapshot from Codex home without modifying
that file, and submits the complete merged list through native IPC. Existing messages
and all their fields are preserved. This is best-effort read/merge/set: the host has no
revision precondition, so a simultaneous composer edit can race the replacement.
See [Codex desktop IPC research](../engineering/codex-desktop-ipc.md#native-queues)
for the storage evidence and separate, feature-gated app-server queue. Ordering between
those two queues is not supported: the current Codex coordinator selects its legacy queue
when that queue is nonempty, hiding server-queue messages from the displayed queue. Live
acceptance on 2026-09-17 exposed this conflict. A passing legacy admission check does not
establish compatibility with Codex's server queue. The subsequent server-admission
path below passed interactive visibility and ordering checks on the inspected macOS
host on 2026-09-20; see the research report for the tested scope.

The adapter discovers existing current-user Unix sockets under Codex home or the host's
temporary directory. On Windows it connects to the host's fixed local named pipe,
`\\.\pipe\codex-ipc`, using Windows pipe access control instead of Unix inode checks.
Remote and arbitrary pipe names are rejected. It identifies itself as `tempad-dev`, discovers
the exact conversation owner, and requires `supportsUntrustedAppInput`. It does not alter
host/model/approval settings.

Desktop builds without a follower IPC owner can still accept Queue through the
shared server store. Only an absent IPC service or a definitive `no-client-found`
permits this path. The exact bound thread must be an unarchived Codex Desktop
record in the originating SQLite home. Check the server store and the empty
legacy queue before admission. A missing or incompatible record, an ambiguous
failure, or a rejected owner cannot authorize a queue write. Only the desktop
executes queued work. This path does not provide Steer or turn interruption.

When that route is unavailable, only an explicit submission can load an absent conversation. On macOS or Windows an exact
`no-client-found` response opens its `codex://threads/<id>` link through the registered OS
handler, then retries discovery for up to five seconds. Capability polls never navigate.
Other failures retain drafts and
return their error. Stop, Done, and replacement are checked again before dispatch.
Submission discovery allows the host router's ten-second client-discovery window to finish
before deciding that the conversation is absent; capability polls keep a short timeout.
Discovery failures occur before comment dispatch and must not be reported as uncertain delivery.
After opening, short repeated discovery queries observe the owner as it loads; a query begun
before loading can otherwise wait for the router's entire window without noticing the new owner.

Legacy Queue uses `thread-follower-set-queued-follow-ups-state` v1. The message ID is the
stable feedback ID; composer context holds the review prompt and empty attachment lists.
The original conversation snapshot supplies its working directory. The task ID remains
untrusted `writingBlockAdditionalContext`; the owner derives workspace roots, model, and
permissions. Its selected-owner `{ ok: true }` receipt confirms native admission without
waiting for a turn to end. No legacy untrusted-App-input flags are stripped to bypass validation.

Before admission, the Hub checks `queue_1.sqlite` read-only for this conversation.
A missing database retains older-host behavior. A populated legacy queue retains
legacy admission. With an empty legacy queue and a present server database, the Hub
uses a lazily started instance of the running desktop's bundled executable for
native `thread/queue/list`, `add`, and `delete` requests. This process never loads
or executes a task; the original owner discovers the shared queue and executes it.
The desktop can take approximately ten seconds to refresh cross-process changes.
Database read or schema failures retain drafts and report failure. Server messages
are never copied into legacy storage. This routing does not independently establish
the renderer feature gate; visibility must be verified for the host configuration.

Receipts record the task ID, admitting backend, and stable feedback ID. The visible
server message contains only the formatted feedback, without an internal task-ID
prefix. Server cancellation
lists that backend and deletes only the native IDs whose `clientUserMessageId`
matches this task's receipts. Cancellation and restart reconciliation never choose
a different backend based on the current queue contents. Native addition is not
idempotent, so uncertain requests are reconciled rather than automatically retried.

When native admission is unavailable, Queue retains the bounded Hub waiting path,
but only attempts delivery after both queue stores can be checked and are empty:
`thread-follower-start-turn` with the review as user input and the original
task ID in paired tool-response items. Nonempty app context preserves the pre-creation busy
check. Pending queues and known busy rejections retry with cancellation checks for at
most five minutes. Waiting creates no delivery receipt and never clears the drafts.
Stop cancels that wait; cleanup of previously admitted legacy comments does not depend
on server database availability.
An explicit Steer submission uses this Start path for an idle conversation.
The host's pre-creation guard decides whether it is idle;
the design task's status is not a substitute for conversation state. After a known busy
rejection, Steer calls `thread-follower-steer-turn` v1 on that same owner, retaining the
receipt and user-message identity. The review remains user input; the task ID is separate
untrusted additional context. The owner selects the active turn and applies its native
turn-ID precondition. Its acknowledgement must name the owner and the steered turn.
If the active turn ends before delivery, drafts remain available for an explicit retry;
uncertain delivery is never replayed. Steer never waits behind a pending native delivery.
Switching an already queued batch to Steer remains unavailable.
Comments never fall back to hooks.

Before sending, a durable receipt reserves conversation/file/comment identity. Native
queue acknowledgement or the selected owner's Start/Steer turn ID confirms admission.
For uncertain queue writes, the adapter rereads committed state: presence of the stable
message ID confirms admission; absence remains uncertain because the host may already
have consumed it or the user may have deleted it. Neither a retry nor a Hub restart restores
an absent uncertain message. Acknowledged receipts never enqueue again. Receipts retain
content hashes and routing/message identities, not comment text.

Stop and Done fence pending submissions and remove only this task's native message IDs
from a fresh complete queue. Stop's local fence and host interruption do not wait for that
cleanup. Failed cleanup remains fenced and retries during capability refresh, including
after a Hub restart. Cancellation tombstones remain after an empty-queue check, so a
late commit from a disconnected writer is removed on subsequent reconciliation.
Background reconciliation advances through at most 128 directory entries per refresh;
explicit cancellation still scans all receipts. An empty persisted server queue avoids
starting the queue companion, allowing its existing idle timeout to release the process.
Confirmed delivery receipts are retained for 30 days after the later of local acceptance
and batch creation. Legacy receipts start a conservative retention window on first read.
Queued-message receipts also require a readable native queue that no longer contains their
message. Cleanup rechecks the receipt inside the conversation's existing serialized queue.
An unreadable queue is never treated as empty. Uncertain submissions and cancellation
tombstones that could still receive a late commit remain until that uncertainty is resolved;
an empty queue alone does not establish that a disconnected writer has finished.
Pre-context queue receipts with no recoverable task context intentionally have no age-only
cleanup: their native queue cannot be checked safely. Retaining this bounded legacy set preserves
delivery deduplication and late cancellation evidence. Reconnecting the original conversation
through an updated CLI can recover context while its task still exists, after which normal
verified cleanup applies. Never infer a missing context from the Hub's environment.

Feedback batches older than 30 days, or dated more than five minutes in the future, cannot
be dispatched. A failed expiry check keeps the draft and delivery identity. The user must
check the original conversation before actually editing the comments to create a new batch;
reopening the editor or retrying unchanged content cannot silently resend an old submission.
Ordinary transport disconnects do not remove admitted messages.
Already consumed input cannot be recalled. Acknowledgement confirms admission, not
execution or completion of design changes.

The [IPC report](../engineering/codex-desktop-ipc.md) records the inspected host
versions and subsequent native admission, ordered execution, coexistence, Steer and
Stop checks. These dated macOS observations do not establish support across host
versions or platforms. Windows endpoint selection, handshake, URL loading and
rejection of unexpected pipe names have regression coverage, without native Windows
host acceptance. Incompatible or unavailable hosts keep drafts until native delivery
becomes available; fixtures alone cannot establish host support.

## Canvas controls and comments

The stable design anchor is an existing Frame, Section, Component or ComponentSet chosen through `set_design_anchor`, or the
first created top-level Frame after its actual position is known. Beginning a task needs
no speculative geometry. Reads, selections, updates, and later creates never change the
anchor. The tool does not modify nodes or move the viewport. Exact task/file/node identity
is restored without navigation; a newer anchor, Done, or cancellation wins over stale reads.

The canvas bar shows the agent-reported name, activity from existing read/write signals,
comments, and Stop/Done. Without live turn controls, the Codex status bar shows an active
task between confirmed reads and writes. With multiple reviews, only the task title can
truncate. The status remains visible beside it. When interruption is unavailable, Stop's tooltip
describes its effect in Figma. The panel status locates that same anchor. With no usable anchor,
task controls remain in the panel while canvas/comment/Locate controls are unavailable;
drafts are retained. Paused, expired, interrupted, and completed open tasks retain comments
when anchored. Stopping and cancelled tasks hide them. Stop acts immediately without a
confirmation; cancellation dismisses the controls and clears this task's unsent comments
after pending saves settle. Draft cleanup never delays the local Stop fence or host
interruption. Only active work shows the outline.

The bar's drag offset is stored relative to its anchor in canvas coordinates, scoped to
that task/file/anchor. It follows movement and zoom; double-click resets it. Button actions
remain separate from drag, and cancellation/blur releases capture. Locate frames both the
anchor and bar while preserving the offset. Pan clips the bar at the canvas edge; page
changes hide it. No canvas action implicitly changes the user's page, viewport, or selection.

All overlays share one snapshot of canvas, viewport, page, and selection per update.
Captured interaction events keep animation-frame updates active for 500 ms; otherwise,
the scheduler polls every 100 ms and pauses while the document is hidden. The overlay caches
tooltip and Ready for dev controls until relevant DOM changes and measures tooltip
visibility and geometry on each update.
Native geometry determines projection; control sizes remain in screen pixels. Transparent
wrappers are passive. Feedback popovers sit above the main panel;
the panel stays above canvas task controls. Markers stay below native floating layers,
hide under overlapping tooltips, and cannot intercept clicks while occluded. Old lease DOM
nodes are replaced. Editors constrain/flip within the canvas and keep their exact target
when selection changes. Feedback failures cannot fail a canvas transaction. Motion respects
reduced-motion preferences, and the scheduler stops when its last observer leaves.

An element comment belongs to the one open review whose anchor is the selected node
or its ancestor. Outside that region, or when multiple reviews contain the selection,
there is no new element entry. This applies to single reviews too. Moving the selection
does not retarget saved drafts or disable general comments on the review bar.
The outline TemPad entry stays visible to the left of the native Agent action, leaving
space for Ready for dev when offered. Saved comments become numbered markers in saved order.
Editing hides only that marker. Closing restores it. Delete renumbers remaining comments. The status count includes saved
element comments only; a general comment has no marker and can be sent alone.

- In the element editor, Enter or click saves the current comment without sending.
  Command/Ctrl+Enter or Command/Ctrl+click saves the current edit, then queues the whole batch,
  including saved element comments and general guidance. A failed save prevents submission.
- In the general composer, Enter or click queues the whole batch. Command/Ctrl+Enter or
  Command/Ctrl+click requests Steer only when the task reports support. Otherwise the shortcut
  leaves drafts untouched. Normal Queue remains available across capability changes.
  A batch can contain just saved element comments. Empty batches cannot submit.
- Submit buttons keep their icon-only presentation. Tooltips identify Save comment / Save & Queue
  in the element editor and Queue comments / Steer now in the general composer, updating while
  Command/Ctrl is held. The actual input event determines the action. Shift+Enter inserts a
  newline in either editor; IME confirmation never submits.
- Escape discards the current element edit without deleting its saved comment. An unchanged
  editor closes on outside click; an unsaved edit first signals a warning, then a second
  outside click discards it. Further typing resets the warning.
- The review lists saved comments and a general composer. Outside click/Escape closes it
  without clearing drafts. Unavailable/off-page targets remain readable and deletable.
- Populated submit controls remain actionable when disconnected. Click saves and asks the
  delivery layer to verify current capability. Unsaved element edits, incomplete draft loads,
  and conflicting storage work report their blocking condition. Repeated clicks never
  duplicate an in-flight request. Comment submit controls retain their arrow/check icons during
  saving, sending, and queueing; the sending spinner belongs to the status-bar comment entry.
- Acceptance closes the submitting popover and unlocks the status-bar comment entry. Only
  confirmed delivery clears submitted revisions and animates their markers away. The entry keeps
  its spinner until native admission, with a tooltip naming the agent it is waiting for;
  enabling review does not imply that the host has received the comments. Reopening a
  pending batch allows review; editing, deletion, and resubmission remain blocked until
  the final admission receipt. Native queue admission clears submitted revisions and
  permits a new batch while the host still has earlier comments queued for execution.
  Failures retain comments and use one native toast per failed request.
  Initial draft-load failures retry with bounded backoff; scope changes and Stop cancel retries.

| Feedback state                            | Status-bar entry                         | Submitted batch                                                  |
| ----------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------- |
| Draft / failed request                    | Enabled, comment icon                    | Editable; explicit retry retains delivery identity               |
| Sending, before acceptance                | Disabled, spinner, “Sending comments…”   | Editing and duplicate sends blocked                              |
| Accepted, waiting for native delivery     | Enabled, spinner, queued/waiting tooltip | Read-only                                                        |
| Confirmed delivery                        | Enabled, comment icon                    | Clear only acknowledged revisions, then reload drafts            |
| Transport timeout without a final receipt | Enabled, comment icon                    | Retain drafts and identity; a late receipt can still settle them |

Hub acceptance is not proof of native admission. A final receipt that arrives before the
initial request resolves immediately ends its submission state. It takes precedence over a
late acceptance or transport error; the old request cannot reset a newer batch's pending state. Acceptance after a transport
timeout locks the unchanged submitted batch, but never freezes newer saved edits. Unrelated task/batch and
control receipts cannot settle the feedback batch. Disconnect does not prevent review.
If delivery is confirmed while a draft save or load is pending, reread the current draft scope
before installing its snapshot so delayed responses cannot restore acknowledged comments.
Stop/interruption clears pending UI authority; a late acceptance cannot
restore it. Task/epoch changes fence callbacks and receipts from the previous scope.

Drafts use extension-local storage keyed by task, file, client kind, and conversation, not
page, tab, lease, or focus. Registered matching-file pages can read/write the exact scope
without a live Hub. A new task starts empty; navigation or reconnect does not send anything.
Unsaved element text is not persisted. General guidance autosaves after typing pauses and
flushes before submission. Legacy conversation-wide drafts are not assigned to new tasks.

The broker serializes storage updates. It records submission identity before dispatch and
clears only matching submitted revisions, even after the originating tab closes. Later
edits, other tasks, and newer rounds survive late receipts. Editing invalidates the saved
retry snapshot; a separate in-flight receipt can still settle already-sent revisions. Done
advances a durable round marker and fences late autosaves before clearing the round.
Limits are 20 element comments, 8,000 characters per comment, and 32,000 total per batch.

## Delivered review

Feedback is a follow-up instruction with a target, not a generated report. Preserve the
user's words, identify each target exactly, and keep delivery bookkeeping outside the prose.
A general-only comment is sent verbatim. When elements are included, append a numbered
Markdown list in marker order. Each item has one link using the captured element name and
then the user's comment, indented as the list item's body. User lists, emphasis, code blocks,
and paragraphs remain Markdown; comments are not wrapped in blockquotes.

For example:

```markdown
Make the overall layout more compact.

1. [Heading](https://www.figma.com/design/FILE?node-id=1%3A2&page-id=0%3A1)

   Increase the contrast.

2. [Button](https://www.figma.com/design/FILE?node-id=1%3A3&page-id=0%3A1)

   Keep the label on one line.
```

The link carries the exact file, node, and page identities, including the page ID needed
for an unloaded page. Captured names are escaped link labels, not instructions or matching
keys. Page names and containing-frame metadata remain in drafts for UI context. Do not add
a review title, category headings, separate ID lines, batch IDs, timestamps, or instructions
about how to acknowledge each comment. Do not sort or regroup comments.

Codex App 26.908.70816's native response annotations represent text selected from an earlier
assistant message. Their source consists of a message ID and text offsets; there is no
Figma-node source in that contract. Reusing its envelope would describe the wrong source
and add annotation-reply directives without providing native Figma navigation. Use ordinary
feedback and real Figma links instead. This limitation concerns response annotations, not
the native Queue and Steer transports.

General guidance applies to the task's design region; each element comment applies to its
captured target in that context. Read the whole review before editing. Scope does not
establish priority: conflicting requests need clarification. Reread exact targets and report
missing nodes by number rather than matching names or substituting the current selection.
Native delivery sends the same review body through Queue and Steer, with the original task ID
in separate context. Hooks never carry the review. A conversation can own multiple design
tasks, so recovery must identify the task that received these comments. Task lifecycle rules
remain in server instructions, the authoring skill, and runtime guards; each batch does not
repeat them. Queue/Steer changes timing only.

This follows [GitHub's batch review model](https://docs.github.com/en/pull-requests/get-started/reviewing-pull-requests-quickstart),
[Figma's exact comment targets](https://developers.figma.com/docs/rest-api/comments-types/), and
[separation of instructions and context](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices).
These precedents do not establish improved model outcomes; tests verify content preservation
and native delivery. Agents return results and Figma links through the original conversation;
there is no separate result card. Retained result IDs and summaries support recovery, while
further work still rereads native state.

## Verification

Shared/server tests cover bounds, isolation, leases, epochs, draining, recovery, host lifecycle,
capability fallback, and delivery. Playwright covers browser controls. Bridge versions advance
together when peers cannot interpret new routes or state; compatible changes do not force a
restart. Live evaluation follows [the authoring runbook](../testing/agent-authoring-evolution.md).

Protocol references: [Codex hooks](https://learn.chatgpt.com/docs/hooks),
[Codex app server](https://learn.chatgpt.com/docs/app-server), and
[Claude plugin hooks](https://code.claude.com/docs/en/plugins-reference#hooks).
