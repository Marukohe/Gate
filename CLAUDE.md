# Gate

Gate is a simple Server → repository groups → native sessions panel. Keep it simple.
Each saved SSH account is served by an account Gate that the parent deploys on it. The account Gate runs the native
tools on its own machine: Codex through its shared app-server daemon, Antigravity (agy) and OpenCode through persistent
ACP stdio processes, Claude Code and Qoder CLI through their official Agent SDKs, and Pi through native RPC processes.
Add tools through the backend contract and registration, not protocol branches in the UI.
Do not add transcript scanners, hook observers, or per-message CLI execution. Agent teams are the only workflow Gate runs;
keep other project workflows out.

## Architecture

- React browser → HTTP actions and WebSocket events → parent Gate → SSH-forwarded Unix socket → account Gate →
  backend adapter → native tool on the same machine.
- A Gate runs native tools only for its own local account (`authType: 'local'`, created with `GATE_ACCOUNT=1`).
  Browsers cannot create local connections. The local client in `local.ts` covers the ssh2 calls Gate makes, including
  Bun PTY terminals, so adapters and helpers keep using `connectSsh`. Tool processes never inherit Gate's own settings.
- The parent deploys an account Gate for every SSH account in the background: it uploads its own standalone build for
  the remote platform over SFTP (Linux and macOS, x64 and arm64), verifies the checksum and starts it on a user-private
  Unix socket under `~/.gate/account-v1`. Remote hosts need no JavaScript runtime or internet access. Linux uses a
  detached process; macOS uses a per-user LaunchAgent in the signed-in desktop session for keychain access.
  Check platform support on new or changed SSH endpoints. Keep existing unsupported entries visible and editable.
  There is no direct SSH fallback. Reuse a running account Gate, move
  it to the parent's build only while none of its conversations is running or waiting, and keep one previous release.
  Check each account Gate's build once per parent start and retry while it is busy (backing off 10->20->40->60 minutes
  after failed drains, resetting on upgrade, new target release, or parent restart). When an update is pending and only
  team sessions are busy on that account, skip draining while any active turn has already run >=10 minutes and recheck
  as soon as active turns finish (also seizing zero-wait idle windows during backoff); otherwise defer queued automatic
  team turns on that account (up to five minutes, aborting early if a running turn reaches 10 minutes, keeping
  user-triggered messages immediate and never interrupting running work or yielding for standalone user sessions),
  update immediately once idle while holding new team starts before the final busy check and across any restart
  (including direct idle upgrades, tunnel recovery, and shared-account migration), log yield start/skip/end with member
  handles or `standalone` only, and resume on completion, timeout, early abort, failure, disconnect, or parent restart.
  Busy checks account for sessions hidden by directory or archive
  filters (`hiddenBusy`, treating malformed values as busy); for older account Gates omitting `hiddenBusy`, fall back
  once to visible sessions and `compacting` (logging that hidden conversations cannot be checked) so they can upgrade
  to a release with `hiddenBusy`.
  Never fall back to a release older than the first one that runs as an account Gate. Download release builds with
  fetch and fall back to curl for proxies; reuse a verified build and manifest placed in the cache when offline.
  Peers read account Gate connections and events as the Gate's own local data.
- Profiles for the same host, port and username share one account Gate. The oldest profile deploys it. The first
  setup adopts every profile's connections with their IDs, executables and ID-keyed data (directory rules, archives,
  display names, schedules and todos). The parent then drops its schedules and todos and keeps its other data.
  Retried adoption keeps existing rows. Once adopted, stop an older Mac desktop child's LaunchAgent and leave its files.
- The parent reaches each account Gate through a loopback tunnel over one SSH connection and joins it as an account
  peer. Account peers keep connection IDs unqualified and show the parent's account name and endpoint; they stay out of
  the Gateways list. Route tool inventory, installs and sign-in terminals to the account Gate's local account.
  Restart a stopped account Gate at most once a minute and never replay failed requests.
- HTTP routes use `AgentService`; protocol implementations satisfy `AgentBackend`. New SSH accounts are shared by their
  tool connections. Add server only asks for SSH details. Discovery and launch share executable lookup, preferring
  the login PATH with interactive startup as a fallback. Launch native protocols without a terminal using the resolved
  executable and its PATH. Keep accounts with no matches visible and allow absolute path overrides in server settings.
  Adopt legacy tool connections at startup by exact SSH profile, then discover missing tools in the background.
  Recheck saved accounts when a tool is first registered and retry failed scans. Discovery adds each tool once per
  SSH endpoint and username.
  Register installation sources and login arguments on each adapter. Only the owning Gate installs tools for a
  saved SSH account. Keep monitor polling free of installation probes. Use vendor scripts with their default paths,
  reuse existing CLIs, and verify versions before attaching. Preserve connection IDs, preferences and active work.
  Login runs through a dedicated native PTY on the account Gate except for connected Codex. Use the sending
  app-server's account/read and native device login in the same terminal. Wait for loaded threads to finish,
  cancel the login if new work begins, and never log out, restart the daemon or replay a send for sign-in.
  Check provider login separately from connectivity in AI tools. Only Antigravity requires login to list sessions.
  For CLI probes accept a login from either shell. Neither shell overrides the sending daemon. Keep failed probes unknown.
  Keep `?login=1` read-only. Block only for explicit `loginRequired: true` and `signedIn: false`.
  Use native authentication codes for `signed_out`, never display text. A Codex HTTP 401 also requires a
  missing account and explicit requiresOpenaiAuth. Check asynchronously without delaying the failure.
  SSH, SFTP, repository lookup and direct shell execution live outside tool-specific transports.
- Keep each tool's metadata, native adapter, transport and protocol tests under its own directory in
  `server/src/agents/`. Export a typed factory from its `index.ts` and register it explicitly in the common registry.
  Agents use the shared contract and helpers. The service and HTTP entry point deal in Gate types.
- The sidebar groups tool connections by SSH host and port into one server entry, using the oldest connection's name.
  Merge repository groups across tools, label session rows and attention lists with tool tags, and count server groups.
  The Servers heading menu shows one server, folds or expands all, and opens the pin dialog. Server actions other than
  the new conversation button live in the row's menu. A status filter lists the matches below plain server names, without
  repositories, pins or the Servers heading. Show gateway names only when servers come from several Gates.
  Server and repository headings stick while their sessions scroll. Server headings fold all repository groups. Persist collapse by the gateway-qualified SSH endpoint in the browser,
  keep folder state when folding, and reveal matches while a status filter is active.
  Share pinned sessions across browsers on the same Gate. Drag or key the pinned list's bottom edge to show 2–20 whole
  rows, persisted in the browser and capped at half the viewport; double-click restores five. Import legacy browser pins once, respecting prior unpins.
  Resolve shortcuts from the visible monitor snapshot so archives and directory rules apply to pins too. Hide pins while a status filter is active.
  Keep connection ID plus native session ID on every action, draft, cache and row key; native IDs can collide across tools.
  The server plus button opens a conversation draft in the main pane. Choose a connected tool and browse its working
  directory over the owning SSH connection. Keep one draft per server group in browser memory and create the native
  session on the first send. Visibility settings remain scoped to their original connections.
- New connections offer local `~/.ssh/config` hosts first, then manual entry. Discover concrete aliases through Includes;
  use local `ssh -G` to resolve fields. Import an editable snapshot without modifying SSH config or exposing key contents.
  Do not silently import proxy/certificate configurations as direct connections. Config import is independent of the tool.
- Repository groups are derived from read-only Git metadata over the existing SSH connection, with cwd fallback.
  They are display groups, not persisted project workflows. Project headings toggle the whole session list, including
  idle/saved sessions from every tool; never show a partial list as expanded. Groups containing an active or current session
  default to expanded, other groups to collapsed. Status filters reveal matches without changing the chosen collapsed state.
- A collapsible sidebar owns the monitor, status filters, creation and server settings. Desktop collapse preference
  persists in browser storage. Mobile shows one pane at a time and closes the sidebar after selecting a session.
  Desktop sidebar edges resize by pointer or keyboard, with independent persisted widths and double-click reset.
  Fit widths to the viewport while reserving conversation space; viewport changes alone must not overwrite preferences.
  Keep both panes mounted: hiding must preserve list state, chat drafts and scroll. Hidden chat must not capture paste
  or use zero-sized scroll geometry; restore its reading position before paint when visible again.
- Global search uses the visible monitor snapshot across Gateways for sessions. `@` paths and `#` text search use
  the owning session's Git worktree or working directory over its existing SSH connection. Text results open source at the matching line.
  Place the shared search control before the file toggle. Ctrl/Cmd+F finds text within the open file when the file pane has focus.
- Colour in the interface chrome means state only: amber needs you, blue runs, red failed, green passed a check. Use the
  `--status-*` variables in `client/src/index.css`, with the deeper amber for text. Counts and buttons stay
  neutral. Tool tags are one exception: each tool keeps its own colour (`ToolTag.tsx`), and an unknown tool is neutral. Team member avatars are the other: a robot on the member's own colour. The sidebar is flat: 1px lines, grey fills and 8px corners, with no shadows, gradients or raised cards. Teams and pins
  have one white frame each, 10px from both edges. A server is a heading over a line, without a frame. Below it each repository is a name on
  the grey ground with one white frame around its sessions, and space separates repositories. Folded repositories in a row keep the session row height. Lines between sessions start at the name.
  A hovered or selected session has no line above or below, because its fill reaches both edges.
  Glyphs share one line and names another; team names line up on their own. The space above a repository name belongs to its sticky heading.
  Rows are 34px (session), 32px (repository), 38px (server) and 56px (team); on touch 46, 44, 48 and 64px with 44px buttons.
  Tool tags keep their earlier type everywhere: 10px, medium, line height 1.
  Idle and saved sessions have an open grey ring and unknown ones a filled grey dot. A selected row has a grey fill and a 2px line in the text colour. With a mouse, row buttons take the
  place of the label on the right under the pointer or keyboard focus, and names and chevrons must not move. Keep them in the page
  for screen readers. On touch, a session keeps one ⋯ menu and a server its plus and ⋯. Build the ⋯ menu at its first tap.
  When a server's name and state do not fit on one line, the state moves below the name within the same row height. Later states
  shrink to a dot and a number. "Cannot connect" means nothing on the server works; name a failed account or tool beside the other states.
  Show the download button in the header only while an update is available or running; Settings always opens the same dialog.
  Every menu action must work by keyboard and touch.
  A filter's fill means selected; hovering only darkens its text. Put hover fills behind `@media (hover: hover)`.
  The Gate cat comes from the owner's artwork: crop and scale it, never redraw it. The head images only add the short chin
  line that the drawing leaves open above the body. Use `GateMark` in the page, with only the head below about 40px, and keep
  the whole head, chin included, inside its rounded or circular edge.
  Give a changed icon in `client/public` a new file name, because installed apps keep icons by URL.
  Nothing may animate without end while work runs, which can take hours: a working member has a still blue ring that pulses twice
  in the members panel. Spinners are for short waits only.
  New and redrawn dialogs are a `Frame` and share the parts of `components/ui/frame.tsx`.
  A frame has one title row, a scrolling body and, where something is saved, a row of buttons with at most one black button at the right. Destructive actions are red text
  at the left or last in a ⋯ menu. It opens as a sheet below 640px. With a mouse the first text field takes the focus, otherwise the body, never a button.
  Lists are `.gate-row` rows between hairlines, never boxes inside the dialog. Popovers use `.gate-pop` with `.pop-row`, menus `.gate-menu`: a `--pop-line` border and no shadow.
  A switch is dark when on, never green: `Switch` alone, or a whole row with `role="switch"` around the `.team-switch` mark. `Segments` offers two or three fixed choices.
  Right-side panels (Files, Git, Side chat, Terminal) share a 48px borderless `.file-sidebar-header` (15px title, `X` close button), underlined `.panel-tabs.team-tabs`, neutral HEAD highlighting (`--row-selected`), and flat `.compose-line` / `Segments` controls; hiding or switching panels preserves scroll, drafts, file location, and running terminals without reconnecting.
  Login uses a frameless 304px `.gate-login` form, expired re-login a flat `.gate-expired` dialog, search `.gate-search-box` (8px corners, no shadow), and blank pages `.page-none` with `GateMark` (sidebar empty state uses an outline `Add server` button).
  Everything to touch is 44px, with a transparent margin where the drawing is smaller.
  An open menu keeps its rows until it closes. Closing a menu or dialog returns the focus only if the user has not moved it.
  A sign-in link ends in `#token=`. `sign-in-link.ts` takes the token out of the address and the history entry before the page is drawn and hands it over once;
  an open page keeps its view. A browser that is signed in goes in whatever the link says. The sign-in page itself does not mention links.
  `ServerDialog` writes connection failures from Gate's `errorCode` (`ssh-problem.ts`): the cause in red, the next step, red fields with the focus on the first, and all input kept.
  Without a known code show Gate's own text. Ask for a key's passphrase only when it is known to have one (`encryptedKeys`, a saved passphrase, or `passphrase_required`).
  `StartPage` leads from the first server to the first conversation; an empty server has a `New conversation` button in the sidebar until it has a session.
  Tell a missing sign-in only from `errorCode: 'signed_out'` or the tool status, never from text. A new conversation reads `ai-tools?login=1` when it opens and after a sign-in, never while polling.
  `withoutSignInEchoes` hides an answer directly before a marked notice only when its native ID or its whole text is the same; Details keeps the text.
  A refused first send keeps its error in the draft (`signedOut`) for Details, and after the sign-in asks to send again.
  Only `loginRequired` with `signedIn: false` blocks sending. After such a failure the message returns once to an empty composer and is never sent again by itself.
  Never call native `window.confirm()`, `window.alert()`, or `window.prompt()` (enforced by ESLint; keep browser `beforeunload` warnings native). Confirmations use the shared `ConfirmDialog` (`components/ui/frame.tsx`), which focuses the safe button first (with a focus ring only after keyboard input), labels actions explicitly (red ghost text for destructive or discard actions), guards against double-clicks and stale targets, locks while slow requests run, and keeps failures inside the dialog. Show action failures inline instead of in alerts.
- Running and Needs you filter the sidebar in place and reveal matching sessions. App owns this transient filter
  so it survives switching conversations. Summary counts remain independent of status filters.
  Needs you, in the sidebar and in the conversation header, also counts each team with open questions or a member waiting in its session once and lists it.
  Take teams from the team store that TeamList refreshes while mounted, even when hidden. Count a working team once.
  Exclude sessions marked `teamId` from standalone lists, pins, search, status counts and transition notices.
  Scheduled prompts keep the name of such a session but offer no way into it.
  Preserve the full monitor snapshot for direct session access from teams.
  The header reads team details when its list opens and previews only a question or waiting member session that this read confirms as open (preferring group questions), never one from cached older pages.
  Sidebar team rows show the same waiting-session preview when only native sessions are waiting; `GET /teams` `last` skips Gate session-wait notices so clearing waits restores the previous message across reloads (older Gates keep their `last` unchanged).
  Keep both filters above the teams and servers they cover, so a button does not move when it hides rows.
  `groupServers` and `otherSessions` leave team sessions out. Read `connection.sessions` where every session matters, such as directory
  suggestions and update checks. Pins stay saved and return with the session. `busyTeams` lists the teams for Running in the sidebar and
  the header. `teamSessions: true` in the monitor says that the Gate marks team sessions. Never guess it from the marks or from `sessions` in
  `GET /teams`, which keeps finished work for ten minutes. Without it (older Gate) sessions stay listed and count themselves, not their team.
  A session that left its team is announced again, except for the turn it began there.
  A member's session opens from its team, selects the team in the sidebar and has a button back to it in the header. A session missing
  from the monitor takes its team from the history entry.
- App polls one shared monitor store across navigation. Header Running and Needs you include the current thread and mark it Current.
  A native asynchronous Codex question also needs attention while work continues, until the next user message. Both respect visibility preferences and known connection state;
  transition notices use only known native status, exclude the current thread, and do not open additional conversations.
- Session view state is keyed by server and native thread in browser memory: drafts, model/effort, in-flight actions,
  cached history, and scroll position. Cached approval requests are discarded and native state is refreshed before input.
  Polls revalidate monitor and session snapshots with ETags when available. Keep live items and older pages on a 304.
  Merge changed snapshots with message items updated while the request was in flight.
  Show submitted messages immediately. Reconcile each with one new native echo after its send position.
  Restore the draft on failure if the message is still unconfirmed. Never replay a send automatically.
- Chats use one compact header. SessionView portals its title/details into AppHeader so live metadata and rename state
  stay with the conversation; sidebar/return/next attention navigation shares the same row; mobile status buttons use icons
  and counts. Choose the theme in sidebar Settings.
  Use the shared themed select menu for choice lists. Composer controls fit their selected labels.
  The composer of a conversation and of a new conversation is one frame (`.chat-compose`): the text above, one row of tools below
  (attach, settings, then schedule, stop and send at the end). Below 480px of its own width `ComposerSettings` gathers model,
  reasoning, speed and usage in one button. Its size stays the same while a conversation, models or usage load. Only what keeps a message
  from being sent, or the models from loading, takes a line below it. The team composer is separate.
  Forms in its popovers reach its `onSubmit` through React although they are drawn in a portal, so it only answers its own submit.
- A question with one single-choice question is answered by clicking an option, but only when the tool says so with
  `multiple: false`. SDK tools report `multiSelect`, joined by ", " in the answer; Codex questions and form fields take one value, and list fields leave it out.
  ACP and Pi choices are approvals, one click already. Without the field (older Gate), with several choices or several questions, options wait for Send. One answer is sent
  at a time, a failure keeps the text, and an accepted answer stays locked until a newer read still lists the request.
  While a request is open (`.chat-asking`), the questions scroll in the room the composer leaves, then the draft gets shorter, so the buttons of both stay in view.
- Tools own sessions, history, approvals, and execution. Gate stores connection/tool settings and display preferences.
- Scheduled prompts are opt-in intervals or daily and weekly settings on the owning Gate. A new draft schedules a fresh
  session per occurrence. A schedule created in an existing conversation targets its native ID and checks live status
  before sending. Persist the next occurrence before native writes, skip busy sessions, and never replay uncertain sends.
  The list counts down in words, each row on its own timer. A row's switch turns at once, sends one request at a time and goes back with the reason below it when that fails.
  Each request carries the whole schedule: until it ends the row cannot be edited, deleted or switched again. Adopt the saved schedule from the answer and drop reads that began before it.
- Todo lists belong to existing native sessions and run on the owning Gate. Use the same idle submission guard as scheduled
  prompts. Claim tasks before sending and correlate completion with the exact native turn. Pause on a failed or uncertain
  turn until the user removes that task.
- Agent teams run on the Gate that owns them, never on account Gates. Gate stores teams, members, tasks, group messages and
  deliveries; tools keep the native history. Each member has one lasting session, normally created by Gate for the team, through the same session
  API as the browser, so account Gates and peers need no team code. Conversations, work, reviews and final checks all use it,
  one turn at a time. Put team work into a session the user created only when the user names it for that member
  (`PUT /teams/:id/members/:member/session`, or the lead's `sessionId` in `POST /teams` when `GET /teams` advertises
  `leadSession: true`). Read the conversation before creation. Check current and retained ownership again in the
  transaction creating the team, its members, the adopted session and the routine `payload.leadSession` link.
  Show that link as a single muted inline line (`Continues “<name>” ↗`) in both modes—below the welcome text when the
  chat is empty (keeping the same welcome layout as ordinary teams), and centered at the top of the conversation once
  messages exist and all history is loaded (omitted while `hasMore` is true or filtered by task)—and omit it from
  sidebar previews, questions and push notifications.
  Keep the conversation's name and native settings unless explicitly changed. Wait for its current work to finish
  before sending the first team turn. Leave schedules and todos in place. See [Team sessions](docs/session-monitor.md#team-sessions).
  On the web **Start a team** in the session details opens `#team/new/<server>/<session>` (`LeadTeam` in `NewTeam.tsx`). `leadDraft` keeps
  one draft per conversation, apart from the ordinary one. The store puts the conversation in place as the only lead after every suggestion
  and repository change; only its name, duty and model can be edited. Preselect its repository. Outside Git fill in its folder as the directory instead,
  also when a suggestion chose that folder, and keep the directory the user entered.
  Creating replaces the page in the browser history, so Back leads to the conversation. An unanswered request never reads as "Not created".
  Hide the entry for sessions of a team and those without input. Without `leadSession` show it disabled and name the open Gate, not the session's server.
  Introduce the team, rules and reply format once;
  later turns bring only what is new. Repeat the introduction every 20 turns, because tools compress long sessions.
  Only the lead edits handbook entries in agent replies. Persist member suggestions and return decisions on normal turns.
  APNs observes committed team questions and task completions without replay. Recheck the current decision or
  task before sending. Suppress individual member alerts. Live Activities use one row per working or waiting team,
  with waiting taking precedence (including active native member-session waits, even when idle or paused). Keep
  `GET /teams` running and question counts independent: `needsUser` sums open group questions plus active
  `waitingSessions`, while `questions` and `latest` stay scoped to group messages. Both `GET /teams` and
  `GET /teams/:id` include `waitingSessions` only when non-empty (`TeamDelta` sends it whenever changed, including `[]`).
  Apply `Session.teamId` on the parent monitor after qualifying connections. Invalidate cached monitors on binding
  and membership changes. `team_session_origins` keeps team-created sessions inside the team after replacement or
  departure. Adopted sessions return to ordinary lists when unbound. Deleting the team releases both kinds.
  Check current member sessions for native questions even without a turn or while paused. Share monitor snapshots
  between turns, deduplicate chat notices across restarts and turn changes with `team_session_waits`, clear stale
  waits on answer, interrupt/stop, session change, member tool/directory/removal edits, or missing/archived sessions
  on connected servers (staying `connecting` until Codex/ACP complete their initial list, preserving waits across
  disconnects, applying the same archive check across monitor and turn reads, and confirming via visibility + direct
  read before clearing a wait absent from a `hasFilters`/`hasMore` list), and publish team updates on wait start/end.
  See [Team push notifications](docs/session-monitor.md#team-push-notifications).
  Keep the user's settings text intact. Use the acknowledged session snapshot for numbered edits and prompt deltas,
  validate the complete batch against 4,000 Unicode code points (allow shrinking longer text), and record each edit
  as a routine system message. See [Team handbook](docs/session-monitor.md#team-handbook) and `server/src/teams/handbook.ts`.
  Keep the lead's group overview. Other members receive task-local discussion and direct mentions. Keep a separate
  discussion cursor per task, send roster changes only, and cap cross-task notices at 300 characters with a reference.
  Preserve reading positions through reintroduction and compaction. Send all user updates and carry pending
  mentions forward. Include only the latest five ordinary messages. Reviews leave discussion unread.
  Use `assign` with `key` and `add` to append requirements on unfinished work. Store the complete detail. Derive
  supplements from the acknowledged session snapshot at send time. Restore full requirements for a new introduction,
  a visible compaction boundary, review and final checks.
  Each turn ends with a `gate-team` block whose allowed actions depend on its purpose. Gate moves tasks forward from those
  actions: dependencies, review, rejected rounds, doubts, the final check and the report.
  Only a user message addressed to a single non-lead member lets that member use `start` in chat. Gate queues a separate
  assignment for that member, including the original images. A direct follow-up can name another task in the same team
  with `start.task`. Move the request and queue work together, reopening a finished target. Without a number keep the
  current task. File changes follow normal review and integration. The lead sees the plan on its next turn and reports
  the result. When a member attaches a request sent before the last report, run all necessary checks and revise
  that report in place without another completion alert. Compare message IDs across restarts. Requests sent
  after completion get a new result. The lead coordinates multi-member requests. At report time the lead can use
  `merge_into` for completed read-only work that belongs to another task. Keep the original result if already reported.
  Never close a source with pending turns, open questions, doubts or file changes. See [Team turns](docs/session-monitor.md#team-turns).
  Members never mark their own work as accepted. A doubt must be settled by somebody else before the final check.
  One question message may address several members; the asker continues once, after all have answered. Items with `files: false` get no worktree.
  Run the final check only when files may have changed or an item asked for a review. Only the user can overrule it
  with "Accept the result" on the failed-check question. Keep group follow-ups separate and carry the pending
  decision through clarifications so the lead can still request an independent recheck.
  For [small changes](docs/session-monitor.md#small-changes), `small:true` on assign or start requires an independent
  review against the complete user request. After all items finish, reuse that approval only for a single file assignment
  whose clean integrated Git tree matches the reviewed commit. A new request, override, unresolved doubt, extra file
  assignment or reviewer `finalCheck` reason requires the separate check. Promote the original approval in place and
  use its evidence and verification gaps in the report. Otherwise keep the existing final check flow.
  Choose a final checker on each affected machine. Prefer uninvolved members before comparing workload.
  For automatic reviews and final checks, prefer an idle member with no queue, then the shortest backlog, then role.
  Only transfer an unsent automatic check to an idle member, once, updating the original handoff and delivery together.
  Re-evaluate automatic reviewers after each revision. Keep a named reviewer across rounds.
  Preserve the original machine for a final check across upgrades and transfers. If the workspace and handoff
  cannot establish it, stop before sending and surface the failure.
  Never transfer a reserved start, a retry or a check awaiting user confirmation.
  Record a user-waived final check and its reason in the report, even when no checker received a handoff.
  Claim a delivery before sending. Never replay an uncertain send. Ask the user when the outcome is unknown.
  Keep an incomplete final check in accepting when the user delegates the decision. A lead reply alone cannot
  retry an uncertain turn or waive the missing approval. Persist checkOutcome on failed check questions.
  When a peer rejects or new work supersedes a check, mark any pending send as superseded and keep it
  in sending. Interrupt it on acknowledgement, drop a known unsent check, and ask the user on disconnect
  or restart. Treat missing outcomes as uncertain. Keep these questions open until the user answers.
  Hold new checks and completion while a send or decision is pending, but allow the lead to assign fixes.
  Retry superseded checks against the current plan on all machines after restoring their endpoints.
  Route confirmed member failures, unavailable reviewers, paused integrations and rejected checks to the lead first.
  After three rejected reviews the lead can revise, reassign, drop or accept another member's disputed work with a
  reason. Preserve the exception in the report. Ask the user if the lead is stuck, the lead authored the disputed
  change, another rejection follows three lead decisions, or the final check fails six times. Keep user approval for
  permanent hires, lead doubts and turn extensions. Wait for disconnected machines and busy sessions. Limit turns per task
  and review rounds. Independent members can run in parallel without a team-wide cap. Keep one turn per member
  at a time and serialize writes to shared workspaces. Persisted delivery `priority` puts user messages and answers
  ahead of automatic turns for the same member, preserving FIFO across restarts without interrupting a running turn. `GET /teams/:id`
  immediately attaches a grammatical `note` to waiting user-triggered `activity` entries (finishing `#N`, messages ahead,
  paused, offline, or session busy) while omitting queued notes when the member is idle and ready to start; running
  `activity` entries also include an optional `doing` category (`reading`, `editing`, `searching`, `testing`, `running`,
  `browsing`, `thinking`, `compacting`) derived from native tool metadata (`Item.activity`) and shell command parsing, held for 3 seconds
  before switching to avoid flicker and omitted on queued entries while keeping `note` and existing stalled/error notices
  unchanged; team routes wake `TeamEngine.tick()` immediately on user input or unpause. Before starting a fresh automatic
  team turn (`work`, `review`, `accept`, or `report` — never user messages/answers, nudges, review rejections, conflicts,
  or answer continuations) on an idle team session at or above 150,000 context tokens, Gate triggers the tool's native
  in-place compaction (`POST /servers/:id/sessions/:thread/compact`: `/compact` on Claude Code, `thread/compact/start`
  polled via `thread/turns/list` on Codex; unsupported tools stay unchanged without synthetic summaries) while reporting
  `doing: 'compacting'` and `note: 'compacting context'`, resets `told` (preserving read-position fields `message`,
  `lastDirectStart`, `discussion`, `readAhead`, and `lastNotice`) so the next prompt carries the full handbook and current
  task, safely interrupts Claude Code compaction when a user message arrives (while letting Codex's brief compaction finish
  without interrupting and delivering the user message first once idle), and continues cleanly without retrying on failure
  (waiting for the session to become idle if still busy); single-agent user sessions are never auto-compacted. Read older
  native history pages to correlate replies with their delivery tags.
  Keep live progress from the latest page. When a final check cancels a peer's pending send, interrupt its acknowledged turn.
  Drop queued turns for removed members and let the lead reassign their unfinished work.
  Members working on Git reuse a private worktree per task and repository and start each assignment on its own branch.
  New tasks place both task and member worktrees in a user-private (`0700`) `.gate-worktrees` folder beside the
  repository (`<parent>/.gate-worktrees/<repo>-team-<n>-<id>`), refusing to follow symlinks or overwrite files at
  `.gate-worktrees`. Existing tasks stay at their recorded paths and place any newly added member worktrees beside them.
  Amend an unfinished assignment for the same member in its existing branch after the current work turn ends.
  Restart review or integration for the amended work. Reassigning to a different member starts from the task branch.
  Gate integrates reviewed work into the task worktree before dependents start. Legacy shared work finishes in place,
  and non-Git work still takes turns. Reviewers on another machine receive the patch from Gate.
  Check for retired worktrees every ten minutes. After one hour in done, require no pending turns, merges or open
  questions. Check each recorded member worktree before the task worktree on its owning account (supporting both
  legacy sibling paths and `.gate-worktrees` paths). Verify its path,
  branch, clean state, absence of active sessions and inclusion of HEAD in a local branch outside team/ and team-work/.
  A filtered monitor cannot prove a directory is idle. Protect unfiltered session paths from the account's visibility
  endpoint and skip cleanup if the inventory is unavailable. Questions alone never reopen stopped tasks.
  Use git worktree remove without force, and remove `.gate-worktrees` with non-recursive `rmdir` once empty. Ignored
  files go with the directory. Keep branches and restore the task checkout (recreating `.gate-worktrees` with `0700`
  when needed) from its retained branch on follow-up work, including tasks cleaned manually before this feature.
  Serialize worktree creation, restoration, and cleanup sharing a `.gate-worktrees` container on the same endpoint,
  re-verifying sessions, member directories, and task state inside the lock with a bounded query timeout before removal.
  Sessions open in the member's directory, so name the assignment worktree in every turn and warn the
  user when their own checkout changed during a member's work. Skip the warning for a HEAD change only when the
  branch and porcelain status are unchanged and the worktree's HEAD reflog proves a chain of merges: plain fast-forwards, or
  merge commits (also after a conflict) and fast-forwards given a message whose merged commit descends from the recorded base on
  this team's own task branch in that repository, for a task in `reporting` or finished with a report. Check the commits, never
  just the branch name in the log. The content of uncommitted files must be unchanged too (size and time for untracked files).
  Members must not log in to other machines. Every machine with changes gets its own final
  check by somebody who did not build it, and the report lists what was not verified.
  Team instructions ask the user before publishing, pushing, merging or deleting. They are not enforced; say so in user docs.
  Team messages and question answers accept optional images (same format and size limits as normal chats), stored in `team_images`
  in the same transaction and served team-scoped from `GET /teams/:id/images/:image`; team detail and polling carry only image IDs
  and types. Once the worktree is ready, Gate includes unseen task images in the new, continued or reassigned turn through the
  session transport. Prioritize the current message and backfill omitted images on later turns (up to 4 images / 10 MB per turn).
  Record the sent or noted image IDs per session after an acknowledged, uncancelled send. Reset on renewal or re-introduction.
  Tools that cannot view images receive text with a prompt note and one group notice instead of stalling or retrying. Image-only
  question answers settle `payload.answer` to `""` so clients localize the label cleanly.
  Only an explicit POST /teams/proposals may request AI team suggestions. Use the owning Gate's isolated suggestion
  capability in a temporary directory, with every tool disabled. Archive the session in Gate before submitting.
  Never reuse an ordinary coding turn or replay an uncertain send. Resolve model output against visible candidates.
  Jobs expire after five minutes, stop after 60 seconds, and never restart. Keep POST /teams/proposal rule-only for
  legacy clients and repository selection changes. Use the selected preset's title for each suggested member,
  including simple suggestions. Keep only project-specific focus in duty and reason (allowing empty duty when
  the preset alone suffices, and never copying preset duty text). Preserve edited members and leave unmatched
  directories blank.
  See docs/team-suggestions.md for the request and response fields.
  The new-team draft lives in `new-team-store.ts` (browser memory) and survives navigation. A start, cancel or reset invalidates
  earlier answers, so repeated clicks run once. A failed suggestion offers retry, another capable tool or setting up by hand.
  While no connected tool can plan a team, the goal and a name-matched review say why: Gate too old (name the linked Gate or the
  server) or neither Claude Code nor Codex connected. `suggestionGap` derives this from the monitor. A failed request keeps its own text.
  New team and Team settings share `MemberEditor`: settings beside the list from 640px of its own width, otherwise in a dialog.
  Both pages use one column of the chat's width and `.team-form` for flat fields. Team settings has the parts General and Members and a way
  back in the header. `team-settings-store.ts` keeps unsaved changes in browser memory across the parts, the chat and other pages; the header
  marks them, saving sends only what changed since they began, and Cancel asks before it drops them. Closing the tab asks too.
  The state of a save lives there too, because the page can be left and opened again meanwhile: the settings stay locked until it ends,
  and whichever page is open then closes or shows the failure. Never clear a draft or close a page from the component that sent the request.
  Keep handbook edits, their original text, pending saves and conflicts per team in `handbook-store.ts` across navigation.
  Settings and handbook drafts share a single tab-close warning. Neither is written to browser storage.
  Read role presets from `GET /teams`, never copy them into the client. Without them (older Gate) offer the four workflow roles.
  Member avatars are the tool robots in `client/src/assets/members`, one per role preset, drawn for Gate (`figures.ts`, `MemberAvatar`). The
  outline is the tool of the role, such as a crown or a magnifier. A title that names a preset picks its robot; own names and members without
  a title have the robot of their workflow role. One file serves every size, centred at 90% of the circle. Load it by URL as a background,
  never inline in rows. Members with the same role differ only by the ground, so keep it on the member's colour, the same in the chat and in
  team pictures. `groundOf` lists the ten grounds, neighbouring hues alternating in lightness; the iOS app has the same values. `@` tags keep letters, and Gate keeps its own white cat. A new preset needs a file with an outline of its own.
  A preset that is no longer offered moves to `retiredRoles`, so its members keep the robot and their duty still counts as a preset's.
  With `presetDuty` the Duty field is one frame: the preset's role name and duty, read-only, above what the user adds, which may stay empty.
  Another role changes only the upper part. A duty that copies the current preset shows as empty (`addedDuty`), and it is saved unchanged unless
  it is edited or the role changes. An own role has no upper part and needs a duty, except a saved member that did not change (`lacksDuty`).
  Match presets like `memberRolePreset` on the server. Put no explanations between fields; placeholders say optional or required.
  Without `presetDuty` (older Gate) the preset fills the field, a role change replaces it and keeps a duty the user wrote. Show `title` before the workflow role everywhere.
  Drop a failed suggestion's name matches when the goal changed. Never replace a tool the user chose; ask for a directory instead.
  Mark members the user edited with `keep`. Repository changes and Suggest again leave them alone, and the page says so beforehand.
  Team detail keeps its original JSON shape without a version header and for `?before=<messageId>` pages.
  Send `X-Gate-Team-Version: 0` for a full snapshot with an opaque `version`, then echo it on each refresh.
  With a version header, optionally add `X-Gate-Team-View: plan` on all reads including older pages to omit assignment
  `detail`, `summary`, `evidence` and `unverified`. Fetch a full assignment from `GET /teams/:id/items/:item` on demand.
  A `delta: true` response includes the next version and `messages` (possibly empty). Upsert complete changed
  messages, members, tasks and items by ID. Removed members have `removed: true`. Replace `team`, `activity` and `backlog`
  only when present. Update the full question list from changed question rows and `payload.open`, even outside
  loaded history. Older pages leave the version unchanged. A missing or expired cursor, including after a restart,
  yields a full snapshot. Revalidate the loaded range on reset. Coalesce event reads and preserve unchanged rows.
  Any team turn may include `{"type":"later","title":"...","text":"..."}` to record an unrelated follow-up in
  `team_backlog` (`server/src/teams/backlog.ts`) without waking anyone, affecting task completion, or counting as Needs you
  (deduplicated per team against open titles; required work stays in the task and unverified checks stay in `unverified`).
  The lead sees open backlog entries (capped to the 10 most recent with total count) on new-request and report turns and may
  close done or duplicate entries with `{"type":"later","entry":n,"text":"reason"}`, never start them.
  Reserve backlog IDs for the lead's `later.entry` field. Refer to items by title in user-facing text.
  The number shown beside a backlog item identifies the task where it was noticed. `GET /teams`
  advertises `backlog: true` and `GET /teams/:id` returns open entries in `backlog` (`{ id, title, text, by, taskNumber?, createdAt }`);
  `POST /teams/:id/backlog/:entry/start` starts one user task idempotently (marking `started`, and `done` when that task
  finishes), while `dismiss` and `reopen` toggle dismissed entries. Deleting a team cascades its backlog rows.
  The web shows the backlog behind a neutral header button with the open count, and no button without `backlog` in the detail.
  The team page draws its name and tools into the shared header (`TeamHeading.tsx`): Members, Tasks, Backlog, Handbook, then Simple,
  Pause, settings and search. They follow the header's width in `em` (`@container session-heading`, inheriting root font size), so enlarging
  the base font size collapses tools cleanly without changing the 100% layout: below `42em` (`42.65em` on touch) all but
  Members and Tasks move into a ⋯ menu, below `18em` Tasks joins ⋯, and below `13.5em` Members joins ⋯ too (full labels show from `52.5em`).
  The buttons are aligned to the right, so a change in the number working moves only the left edge of Members.
  Tasks, members, backlog and handbook share one place on the right (`use-side-panel.ts`, `SidePanel.tsx`): one at a time, 380px wide beside
  the chat from 800px of the team page, otherwise a sheet, which fills a phone. The browser keeps the panel beside the chat, never the sheet.
  A panel restored after a reload never takes the focus, and closing one returns the focus to its button or to ⋯.
  `TasksPanel` lists waiting, open and finished tasks (by day, 8 first, then 30 more) and finds them by title, number and member. Its rows
  draw again only for what they show, so new messages leave them alone. Choosing one limits the chat; `TaskStrip` above the messages then
  shows its progress, steps, Stop task and the way back. Rows of the members and the backlog keep their buttons in the details: a member shows
  its work, latest remark (and quiet notice once stale), queued note, and a neutral-filled Pause/Resume member button, while New session lives in Team settings under each member (including temporary members of unfinished tasks, disabled while working). The buttons of a
  backlog entry change in place, so a second click never reaches the next entry. A ring for progress always has text beside it that says the same.
  Messages, question box and composer share the edges of `.team-column`, also beside a visible scrollbar. Only the send button is black.
  `team-backlog-store.ts` keeps what this browser did: a dismissed or started row stays in place with Undo or View task until the
  panel closes. One request per entry at a time; a failure restores the row with the reason.
  Reads of the list that begin after a request ended overrule what this browser remembers, so late or lost answers cannot hide an entry. Starting never moves the chat by itself.
  `GET /teams` includes active permanent members as `members?: { id, handle, role, title?, duty?, order }[]`,
  advertises `presetDuty: true`, and exposes the 15 built-in role presets (`server/src/teams/roles.ts`, also served at
  `GET /teams/roles`). Keep `TeamRole` at the four workflow roles (`lead`, `developer`, `reviewer`, `tester`); store
  specialized or custom display names in optional `TeamMember.title` (up to 40 chars, upgraded on old databases with
  `ALTER TABLE team_members ADD COLUMN title TEXT` without modifying existing rows). `PUT /teams/:id` preserves
  existing `title` when omitted by older clients and clears it when sent as `""` or `null`. Match a member's preset
  by `title` (plus retired `Mobile developer`) when its workflow role matches, or by workflow `role` when `title` is
  absent; custom titles have no preset. Member introductions include the matched preset duty first and then any
  different custom `duty` (stating that `duty` wins on conflict, omitting repetition when empty or identical to the
  preset) without changing stored `duty` rows or triggering extra re-introductions for active sessions. The roster
  shown to other members uses `duty` when non-empty and falls back to the preset's one-line `description`. The lead's
  `hire` action uses the preset's title when a preset is selected, accepts a custom `title` with a workflow `role`
  alone, and leaves `duty` empty instead of copying preset text when no project-specific focus is given. Keep user
  approval for permanent and developer-backed hires. Avatar colors use the zero-based
  position in the full roster, including former and temporary members. The optional `last` summary
  (`{ id, from, handle?, kind, text, createdAt }`, `text` capped at 200 chars) names the newest directly visible
  Simple-mode message's sender, including former members. Omit the handle for Gate and the user. Keep `latest` unchanged.
  Shared Simple-mode placement rules live in `server/src/team-visibility.ts` (`@shared/team-visibility`).
  A lead's `ask` before the task has any items carries `payload.forUser: true`. Copy it to each linked `answer` so
  the answer appears directly even when the question is on an older page. Keep the question folded. Backfill old
  lead questions and their answers once, only on tasks without items. The sidebar preview uses the same rule.
  In `simple.ts` collect all recipients and speakers for a folded discussion. Keep names and faces in the same order.
  Member `blocked` reports emit `notify` with `itemId`
  and `payload: { blocked: true, open: true }`, closing `open` to `false` when the item restarts, is reassigned or dropped,
  or the task finishes or cancels (voluntary `notify` omits `blocked`). Acceptance `handoff` and `approve` messages include
  `payload.checks` for that round's total check count. Routine `system` notices (branch creation, worktree cleanup, handbook
  additions, member joins) set `payload.routine: true`, while user-affecting notices omit it. Existing databases backfill
  reliable `blocked`/`open`, `checks`, and `routine` metadata once on upgrade without altering message text.
  `GET /teams/:id` includes `questions` with every open `kind=question` message in chronological order regardless of message
  pagination (older servers without `questions` fall back to open questions in loaded messages). The web team view pins open
  questions in a single-layout collapsible dock above the composer independent of the active task filter (capped at
  `max(40%, 20rem)` within available height, keeping at least `4.5rem` for long question text, hiding the lower composer at
  `max-height: 500px` while expanded without losing its draft), keeps per-question answer drafts, resets dock/body scroll and
  preserves pager focus when switching questions, preserves reading position and input focus, and links each docked question
  to its in-chat message (loading older pages on demand).
  Mute completion notices for single team turns and announce questions and reports of the team instead.
  The group chat draws complete rows only near the view (`TeamMessageList.tsx`); every other loaded message is one plain-text
  element with its measured or estimated height, so jumps, find in page and screen readers still reach it. The list keeps the first
  visible row in place in both browsers. Complete rows have whole-pixel heights, and heights learned while idle are applied in one commit,
  so nothing in view moves after a reload. The chat waits up to 1.2 seconds
  for the mode (`modeReady`), because it decides which rows there are. Without an answer it opens in the mode this browser last saw, else in
  simple mode, and a later answer switches it with the reading position or the end kept. Keep opened, focused or selected rows complete, and compare rows by content in `rowFacts`:
  a row that reads something new from the team must add it there. The log is not a live region; `NewMessageNotice` reads out arrivals.
  Simple mode covers the group chat too: the Simple button there and the switch in Settings are one setting. `placeTeamMessage` decides
  what is shown. `simple.ts` groups the other messages into lines such as "Kai and Rae went 2 rounds on Refund API · Approved".
  Never drop a message: questions, reports, failures, blocked work, open doubts and unknown kinds stay visible, everything else opens
  from its line or from Details. `createArranger` keeps the rows before the first changed message; do not arrange the whole chat on each update.
  A line says "Final check passed" only with the server's `checks` total or a complete history. Commands, paths and commits belong to
  full mode or Details. Code and logs over eight lines fold. Switching the mode keeps the first row that both modes show in place,
  and switching back without scrolling returns to the same spot. Inside a long message the paragraph or code block at the top edge
  is what stays; its fold line stays in view. A line the user opened never moves into "N more". Full mode keeps every message as its own row.
  Members sit in a panel beside the chat when it has 800px, otherwise in a sheet that holds the focus.
  A row of `WorkingNow` opens Members at that member, in both modes, and "N working" opens it with everybody closed. Opened from a queued
  row, the details are about that work and never show what else runs. Only a button that reads "Open session" leaves the chat; messages have it in full mode, and Gate's user-facing session alerts keep it in simple mode too. Closing returns the focus to the row, or to the Members button once the row is gone. `MemberProgress` shows the step, the task, the
  latest remark from `GET /teams/:id/members/:member/progress`, read every 5 seconds only while the details are open, the turn runs and the page is in view, and a quiet notice once unusually stale.
  Missing or empty `says` hides the remark. After the turn it stays until the details close.
  The team row in the sidebar quotes `last`, never `latest`, which may be an answered question.
  Its picture follows iMessage groups: a neutral disc of a fixed size with up to four members as separate circles, the lead's
  first and largest. Work never reorders them. Each circle shows the member's robot, or the initial when a role has none.
  Circles stay above 14px, where robots can be told apart. Show fewer members rather than smaller robots.
  Colours follow each member's `order` in `GET /teams`, which counts removed members, so they match the chat. The corner dot
  shows waiting or running and the row repeats it in words. Without `members` from an older server the row keeps its state dot.
- Codex subscribes to native threads and sends via `turn/start` or `turn/steer`. ACP lists/loads native sessions and uses
  `session/prompt`, updates, and `session/cancel`. Codex, Antigravity, OpenCode, Claude Code, Qoder CLI, and Pi all
  auto-approve permission, execution, plan, and confirmation requests without prompting the user, while keeping
  interactive user questions (`item/tool/requestUserInput`, `AskUserQuestion`) and Pi `select` prompts available for
  user input. Antigravity's adapter keeps its own launch flags. Only Gate-initiated turns have known live state.
  ACP may stop its own work when its connection closes; never close another client's process or automatically replay input.
- Claude Code and Qoder CLI share the SDK backend in `agents/sdk/`. It lists sessions and reads history through the SDK
  on the account Gate, launches the installed CLI (never an SDK-bundled binary) with the interactive login shell PATH
  so its shell tools match the user's terminal, and keeps one native process per active
  conversation between turns, closing it after ten idle minutes. Item IDs come from native message UUIDs, so live output
  matches a history reload. New sessions get a Gate-chosen ID and start on the first prompt. Both Claude Code and Qoder CLI
  allow each tool and plan request once (never saved rules), while leaving `AskUserQuestion` interactive.
  Native history keeps no per-session effort, so the account Gate remembers the model and effort chosen for each
  conversation, reports them as current and applies them to later turns and new native processes.
  Both SDKs are dev dependencies bundled into the server build so their per-platform CLI packages are never installed.
- Pi discovers saved sessions through the installed Pi SDK and opens their original files and cwd through native RPC.
  Track Pi completion with `agent_settled`. Check the native file stamp before writing through an idle RPC process.
- UI controls follow per-session capabilities. Gate saves a display name keyed by connection and native session ID when
  the tool lacks native rename; a saved name stays in effect until a native rename replaces it. agy does not expose steering through Gate. ACP config options provide its
  model/effort choices. ACP efforts belong to the active model, so choosing an ACP model switches it natively at once. A changed history version replaces cached items after replay when native message IDs are unavailable.
  agy currently omits images from history replay; disclose this limitation without adding a second persistent message store.
- Image attachments use native Codex `image` data URLs, ACP image content blocks or SDK base64 image blocks; text is optional. Validate formats,
  count and decoded byte limits before any RPC. Draft images stay in per-session browser memory; tools own sent history.
  Preserve native `image` URLs and `localImage` paths when rendering user messages. Shell commands reject attachments.
  Decode large inline PNG screenshots one at a time near the viewport. Release thumbnail URLs on unmount and
  keep the original for full-size viewing. Animated PNGs keep native playback.
  Conversation-level paste accepts image clipboard items/files without duplicate attachments; preserve normal text paste
  and leave other editors/dialogs alone. Paste adds a draft and focuses the composer, never submits it.
- Inputs prefixed with `!` run a non-interactive shell command over the existing SSH connection in native thread cwd.
  Classify the prefix in backend input handling too; older open pages receive results through existing item events.
  They never start/steer a model turn. Output and exit status stay in per-session browser memory, outside native history.
  Commands have a 60-second wait limit and bounded output; uncertain execution is never automatically replayed.
- Local Markdown file/image URLs use a session-scoped HTTP endpoint and SFTP over the existing SSH connection.
  Resolve relative paths against native thread cwd; file contents must never execute on Gate's origin.
  PWA navigation fallback excludes `/api` and `/ws`; file tabs, downloads and API errors must retain server responses.
  Browser smoke tests keep the production service worker active to cover navigation as well as fetch requests.
- A collapsible right file pane browses the owning session's server through the same SFTP path, without agent turns.
  Keep directory listing bounded, text/image previews read-only, and download/open-in-new-tab available.
  Text previews show source line numbers and a browser-persisted wrap toggle; soft wraps must not renumber lines.
  Standalone source tabs share filename detection and use escaped, server-rendered syntax tokens with a script-free CSP.
  Markdown/HTML support Source / Preview without rereading the file. Markdown shares the chat renderer; relative assets
  resolve beside the viewed file. HTML preview serves files over a dedicated isolated preview origin (default `PORT + 1`
  or `GATE_PREVIEW_ORIGIN`) confined to the HTML file's directory with read-only short-lived grants and cross-origin
  isolation from Gate's API/DOM; when the preview origin is unavailable (or Static mode is chosen), HTML falls back to
  an inert opaque sandboxed `srcDoc` iframe with restrictive CSP and an opt-in `allow-scripts` toggle. Never inject HTML into Gate's document.
  Render Mermaid fences in an opaque sandbox on demand. Display the resulting SVG only as an image, with source fallback.
  Preview GFM tables in Markdown fences with the shared table controls. Keep fenced links and images inert and copy the original source.
  Browser-memory directory/file selection is keyed by connection and native session; abort stale reads on navigation.
  The Git pane uses the same session's SSH connection and Git worktree. List local changes and diffs, show the commit
  graph and patches, list worktrees, and create new worktrees from HEAD. A worktree opens a new draft in its directory.
  Open the Git pane on History with commits reachable from HEAD. All branches includes other refs and reserves the left lane for HEAD.
  Drafts can select a linked worktree or create a branch in place or in a new worktree before the first send.
  Use the selected connection and absolute draft directory. Verify the displayed branch and HEAD before creating.
  Pull fast-forwards the current branch from its upstream. Push sends only that branch to the displayed upstream.
  Compact windows temporarily hide the left sidebar; mobile shows the right sidebar in place of chat, with an explicit return.
  Preserve chat drafts/scroll and keep sidebar paste outside the composer.
- Files and Terminal toggle independently in the same resizable right sidebar. When both are open, files are above
  the terminal. Render the terminal with Ghostty Web only when requested. Its authenticated WebSocket carries byte
  input/output and PTY sizes. Start the shell on the owning SSH account in the native session cwd, via the owning Gate
  for peer sessions. The shell has its own SSH connection and remains mounted while folded. Preserve the same PTY
  during a 60-second browser reconnect window. Resume using the output byte offset and never replay input.
  A normal end closes only the shell. Offer visible buffer links through a client-side open and copy control.
  Load the bundled terminal font before measuring cells. Apply Gate theme changes to the canvas and its existing
  output while preserving the Ghostty buffer and SSH connection.
- Scrolling upward near the chat top loads one native history page at a time. Prepending anchors the visible message
  before paint; manual loading/retry remains available. Initial bottom positioning must not drain history pages.
  The sidebar simple-mode switch is persisted per Gate instance and applies to every conversation and group chat shown there.
  Sessions paint in the last mode seen by this browser. Without a valid hint, wait for the shared monitor's
  `modeReady` (up to 1.2 seconds), then default to simple mode. When the mode changes, retain the end or anchor
  the first visible message, using its nearest visible neighbor if it disappears.
  Simple mode may prefill a bounded number of pages when tools leave little visible dialogue.
  In finished single-session turns, simple mode folds short progress remarks before the last tool step into one
  expandable disclosure line (`simple-turns.ts`, `SimpleTurnRows.tsx`) using `hidden="until-found"`, keeping the
  reading position fixed and deferring folding when updates are in view or folding would shift the reply.
  Collapse Claude Code context summaries in full view and exclude them from simple-mode display and history counts.
  Auto-load once per entry into the top zone; failed requests wait for explicit retry.
  Keep the history control stable during loading, with a delayed progress indicator in reserved space.
- Session details offer Fork when the session reports the capability. Codex uses `thread/fork`, ACP uses `session/fork`
  when declared, SDK tools use `forkSession`, and Pi runs RPC `clone` in a separate process for the saved file. Open the copy with return navigation.
  ACP forks stay open in the agent; reuse the source's loaded items instead of calling `session/load`.
  Continue in new task reads a bounded, deterministic excerpt from native history pages on the owning Gate. It prefills
  that server group's draft in the source cwd. Gate never stores the excerpt or writes to the source session.
- Advertise `supportsSuggestions` only for adapters with an isolated, tool-free query. Route
  `POST /api/servers/:id/suggest` through the existing Gateway and account forwards. Run once in a fresh temporary
  directory, archive the ID before submitting and never persist a native session or retry an uncertain write.
- Claude Code and Codex advertise `capabilities.compact` and expose `POST /api/servers/:id/sessions/:thread/compact`
  for explicit in-place native compaction (`/compact` on Claude Code, `thread/compact/start` polled via
  `thread/turns/list` without interrupting and bounded by an 80-second total deadline on Codex), forwarded through
  Gateways to the owning account Gate. Normal conversations never trigger compaction automatically.
  Explicit compaction stays busy until the native turn stops. Preserve the optional session and tool
  'compacting' flags through forwarding. Exclude maintenance from browser and APNs completion notices
  and APNs Live Activity starts. Check the tool flag before account upgrades even if a session is hidden.
- Codex session renaming uses native `thread/name/set`; names belong to Codex and are shared with terminal clients.
- Codex model and reasoning pickers read native `model/list`, including supported/default efforts, and pass optional `model`/`effort`
  to `turn/start`. `turn/steer` cannot change either setting. Current values come from native thread metadata.
- Model-specific Codex inference speeds share one composer menu with reasoning effort. Read the available tiers from the native model catalog and send an override only on a new turn.
- Usage sits beside the model settings and shows the remaining seven-day quota when the owning account reports it.
  The popover shows the native thread's context and cumulative token counts. The authenticated usage endpoint
  caches buckets and optional account together per connection, adds ageMs at read time and invalidates pending
  reads on sign-in. Group only by tool and matching account.key. Never expose identity in monitor, events,
  notifications, logs or errors. The flat Usage dialog (`UsageDialog`) lists one hairline-separated section per
  merged tool account (picking the single reading with lowest `ageMs`, hiding per-server filters and cards, refreshing
  each account with one forced read plus fallback, and never storing `account.label` in `localStorage`). See [account quota sources](docs/session-monitor.md#account-usage) for key inputs.
  Antigravity account usage uses the CLI's structured `/usage` over the owning SSH connection. Preserve model groups
  and their native quota windows, and show a weekly range when groups differ. Its account comes from the status line data
  of a short-lived `agy` terminal without input (`antigravity/account.ts`), read before and after the limits. It never
  touches the user's settings, trust list or conversations, and limits are returned without an account when it fails. Claude Code reads `get_usage` and `initialize` through
  the native CLI on its account Gate, without submitting a prompt or persisting a session. Qoder CLI reports plan
  credits through an idle SDK query and context occupancy only while a conversation is open; show an exhausted
  zero-credit plan as used up. SDK session totals come from native assistant messages when they carry usage.
- Backend disconnect/restart must never restart a turn, resend an uncertain input, or stop Codex.
- Gate requires an instance token for HTTP APIs and WebSocket upgrades. Browser access uses a persistent HttpOnly
  cookie. Only the login page and its static assets are public. Use HTTPS outside trusted networks.
  Prompt for the instance token in a sign-in dialog when access expires in an open page. Restore the current
  conversation after checking the new cookie, discard stale monitor reads, and do not replay writes.
- Gateways join direct peer snapshots and events through authenticated server-to-server connections. Namespace remote
  connection IDs before they reach client state and include the gateway in the server group key. Forward session
  actions and file requests to their owner. Peer subscriptions and lists include only local data to prevent loops.
  Show schedule creation only when the owning Gate accepts POST on that specific route. Read Todo support from the
  owning session's capabilities.
  Keep peer failures isolated. Do not expose stored tokens, pass browser cookies to peers, or replay failed writes.

## Key files

- `server/src/agents/backend.ts`, `service.ts`, `registry.ts`: adapter contract, connection routing and built-in registrations.
- `server/src/agents/codex/`: Codex sessions, approval translation and native WebSocket transport over SSH.
- `server/src/agents/acp/`: shared ACP session behavior and persistent transport.
- `server/src/agents/sdk/`: shared Agent SDK backend, transcript conversion and the bundled SDK entry points.
- `server/src/agents/antigravity/`, `opencode/`, `claude/` and `qoder/`: tool registration, launch and native policy.
- `server/src/account/`: account Gate deployment, adoption, SSH tunnel and lifecycle; `server/src/local.ts`: local client.
- `server/src/teams/`: team storage, role presets (`roles.ts`), reply protocol, engine, member proposal and session transport; `server/src/routes/teams.ts`.
- `client/src/components/team/`: team list, header tools, side panels, group chat with its windowed message list, message cards, new team page and the shared member editor.
- `server/src/agents/pi/`: Pi SDK catalog, native RPC transport, and session adapter.
- `server/src/ssh.ts`: shared SSH connection, quoting, shell commands and Git metadata lookup.
- `server/src/ssh-config.ts`: local SSH alias discovery and OpenSSH-resolved connection-field import.
- `server/src/session-files.ts`: bounded SFTP directory/file reads, inert text previews with line anchors, images, and downloads.
- `server/src/handoff.ts`: bounded conversation excerpts for Continue in new task.
- `server/src/session-git.ts`: session-scoped Git status, history, diffs, and worktrees over the existing SSH command path.
- `server/src/terminal/session.ts` and `client/src/components/terminal/TerminalPane.tsx`: SSH PTY bridge and browser renderer.
- `server/src/types.ts`: shared browser/server response types.
- `server/src/db.ts`: server settings, persistent visibility rules/archives, and one-time preservation of old Gate data.
- `server/src/routes.ts` / `index.ts`: HTTP API and browser event delivery.
- `server/src/auth.ts`: token provisioning, browser sign-in and shared API/event authentication.
- `server/src/gateways.ts`: peer setup, monitor fan-out, event relay and routing to the owning Gate.
- `client/src/components/monitor/SessionMonitor.tsx`: the single server/session panel and creation form.
- `client/src/lib/server-groups.ts`: server display groups, owning connection metadata and tool labels.
- `client/src/components/chat/SessionView.tsx`: conversation history, live events, input, and approvals.
- `client/src/components/files/FileBrowser.tsx`: session-scoped directory browsing and read-only previews in the right sidebar.
- `client/src/components/Markdown.tsx` / `client/src/lib/markdown-cjk.ts` / `client/src/lib/html-preview.ts`: shared Markdown rendering (including parser-level CJK punctuation flanking for strong/strikethrough while keeping single `*`/`_` standard, plus plain-text preview stripping) and isolated static HTML preparation.
- `client/src/components/layout/SessionAttention.tsx`: cross-session status, transient notices, and quick switching.
- `client/src/stores/monitor-store.ts` / `session-view-store.ts`: shared polling and per-conversation view state.
- `client/src/components/monitor/SessionFilters.tsx`: available directories, collapsed blocked-directory list, custom parent paths, and Gate archive restoration.
- `server/src/visibility.ts`: path-boundary matching and session visibility.
- `client/src/components/server/ServerDialog.tsx`: SSH connection settings.

## Commands

```bash
npm install
npm run dev
npm run build
npm test
npm run test:bun --workspace=server  # run the same suite under Bun 1.4.5
npx playwright install chromium webkit
npm run test:core     # build first, isolated Chromium and WebKit scenarios
npm run test:ui       # build first
npm run lint --workspace=client
npm run verify        # lint, Node tests, build and both browser suites
```

For cross-layer regressions, add an independent scenario under `tools/regression/`. Exercise real Gate routes
and check the resulting RPC calls against the isolated peer. CI aggregates all suites under `regression`.

Gate is published as `@marukohe/gate` in GitHub Packages. An annotated `v<version>` tag matching `package.json` triggers
the GitHub release workflow. Put release notes in the tag message. The workflow builds once, publishes the npm tarball,
and attaches `gate.tgz` alongside the standalone archives, per-target checksums, manifests and installers.
`bin/gate.js` serves the built app on port 3030. Since 2.0.0, interactive `gate` starts in the background and
sets up user autostart by default. Use `gate autostart off` to opt out and `gate --foreground` for foreground runs.
`gate update` asks a running standalone Gate to update when idle. Otherwise it switches the standalone release or
installs the npm tarball into the invoked CLI's global prefix and leaves startup or restart to the caller.
For global installations, `bin/serve.js` owns the server process and stages authenticated web updates at the same
prefix. Wait for Gate-owned operations before restarting. Keep the port, Node executable and data directory.
The launcher stays alive across web updates. Keep its worker readiness and update messages compatible across releases.
Gateway updates call the saved peer's local update API. Install only on explicitly selected peers and track each
peer's progress independently, including while it reconnects. Reload the browser only for a local Gate update.
Account Gates follow the parent's build automatically when idle. `python3 packaging/build.py dist/standalone --targets
linux-arm64,darwin-arm64,darwin-x64` builds the other platforms from one machine with Bun's checksum-verified runtimes;
a source checkout deploys only builds found there or in `GATE_STANDALONE_DIR`.
Data defaults to `~/.gate/gate.db`. Preserve existing user data when removing old mechanisms.

## Working rules

- Read `LESSONS.md` and recent `git log` before changing behavior.
- Commit completed steps with small, meaningful Conventional Commits.
- Run relevant tests, clear compiler warnings, and build broad frontend/server changes before committing.
- Validate real tool behavior, including existing native sessions; mocked UI alone does not prove attachment.
- Keep one tool per internal connection while displaying one entry per SSH endpoint. Changing provider on an existing
  connection would mix session IDs, drafts and archives. Directory exclusions apply across tools on the same SSH account.
  When adopting a matching legacy connection into an SSH account, preserve its ID, custom executable and preferences.
  Changes to display names or account linkage do not reconnect the native tool.
- Gate archives are display preferences, not native archives. Filtering/archiving must not mutate native tool sessions.
- Never kill a shared backend to test reconnection. Close only Gate's own connection or an isolated test fixture.
- Preserve SSH passwords and key passphrases on an unchanged edit. Keep both out of responses, events and logs.
  A null `passphrase` or a different key path clears the old value. Return `hasPassphrase` and SSH `errorCode`.
- Keep `README.md`, `README_CN.md`, and these instructions consistent with shipped behavior.
- Keep the READMEs short: what Gate is, screenshots, install, tools, safety and links. Put details in the user pages under `docs/`
  (`install`, `guide`, `teams`, `gateways`, `architecture`, `development`) and the same pages in `docs/zh/`. `docs/session-monitor.md` is the
  technical reference in English. Screenshots in `assets/` show sample data only.
- Keep `docs/` for current usage and architecture. Do not commit process journals, plans, or validation reports.
- Put optional scratch notes in `.agent-notes/` (ignored); report progress in conversation and commit bodies.
- Keep `LESSONS.md` short and actionable. Update existing lessons instead of appending a diary.
- `AGENTS.md` is a symlink to this file. Preserve the link.

Standalone Bun archives build on the target OS/CPU using `python3 packaging/build.py dist/standalone` and are verified with `python3 packaging/check.py dist/standalone/*.tar.gz`.
