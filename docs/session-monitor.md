# Sessions

New servers store one SSH account. Gate deploys an account Gate on it, which runs each installed tool with its own
native connection on that machine; see [Account Gates](#account-gates).
Routes use `AgentService` and the `AgentBackend` contract; tool adapters own protocol translation. New tools register a
definition and backend implementation. Session capabilities determine available UI controls.

The sidebar presents one server group per SSH hostname and port, regardless of tool or account. The oldest saved
connection supplies its display name. Each server is a heading, followed by its repositories with one frame of sessions each.
Repository groups combine sessions across those connections; session titles and
attention lists show tool tags. Server counts use these display groups. Different SSH ports stay separate.
Navigation, draft/cache keys, native actions and archive/restore retain the owning connection ID and native session ID.
Do not deduplicate sessions by native ID alone. A disconnected tool shows an error within its group without hiding healthy tools.
The new-session and filter dialogs select a tool when needed. Filter/archival preferences remain
per connection; combining the display never combines or overwrites stored rules.

## Account Gates

A Gate runs native tools only for its own local account. For every saved SSH account, the parent uploads its standalone
build for the remote platform (Linux or macOS, x64 or arm64) over SFTP, verifies the checksum and starts it under
`~/.gate/account-v1` with `GATE_ACCOUNT=1` and a user-private Unix socket. Linux runs it as a detached process; macOS
runs it as a LaunchAgent in the signed-in desktop session so tools keep keychain access. Gate rejects unsupported
systems when adding an account or changing its host or port. Existing entries stay visible and can still be renamed.

The parent reaches the socket through a loopback tunnel over one SSH connection and joins the account Gate as an
account peer. Unlike Gateways peers, account peers keep connection IDs unqualified and display the parent's account
name and endpoint, so the browser's drafts, pins and caches keep matching. Tool inventory, installs and sign-in terminals
go to the account Gate's local account. If the account Gate stops, the parent restarts it at most once a minute;
requests that already failed are not replayed.

Profiles for one host, port and username share an account Gate. On first setup the parent sends each profile's
connections with their IDs and executables, plus directory rules, archives, display names, schedules and todos. After the
account Gate confirms, the parent deletes its schedules and todos, so they run only once. Its other data stays in place,
and retrying adoption keeps existing rows. The account Gate moves to the parent's build only while none of its
conversations is running or waiting. When a newer build is waiting and only team sessions keep that account Gate busy,
the parent skips draining while any active turn has already run at least ten minutes and rechecks as soon as turns
finish (also updating immediately whenever active team work reaches zero, even during backoff). When active turns are
short, teams defer new automatic turns on that account for up to five minutes—aborting early if a running turn crosses
ten minutes, keeping direct user messages immediate, and never yielding for standalone user conversations. Consecutive
failed drains back off from ten minutes up to one hour (10->20->40->60 min) and reset on upgrade, a new target build,
or parent restart; yield skips, starts, endings, durations, and busy member handles (or `standalone`) are logged without
conversation content or account details. As soon as the account Gate becomes idle (or on a direct idle upgrade, tunnel
recovery, or shared-account migration), the parent holds new team starts on that account before the final busy check,
updates and reconnects immediately, and then resumes queued turns once each. Monitor snapshots include unfiltered
`hiddenBusy` status whenever directory or archive filters are active (and malformed `hiddenBusy` values are treated as
busy). Older account Gates that omit `hiddenBusy` fall back once to visible sessions and `compacting`—logging that
hidden conversations cannot be checked—so they can upgrade to a build with `hiddenBusy` protection. Timeout, early
abort, update failure, disconnect, or parent restart restores normal scheduling. An older Mac desktop child is stopped
once its account has moved.

## Gateways

The browser signs in to its Gate with an instance token and receives an HttpOnly session cookie. A connected Gate
uses its own token as a Bearer credential. The receiving instance groups servers by gateway plus SSH endpoint
and qualifies connection IDs before returning the monitor or forwarding events. Conversation history, actions,
settings, and files go to the Gate that owns the connection.

Each peer supplies its own local servers and events. Connecting two Gates in both directions still produces one copy
of each local server. A failed peer keeps its last observed sessions visible as unknown while the other sources update.
Writes have a bounded wait and are never automatically retried.

Add server first offers concrete Host aliases from Gate's local `~/.ssh/config`, including Include files, with manual
entry always available. Selecting an alias runs local `ssh -G` to fill editable host, port, user and identity-file fields.
The imported connection summary is collapsed unless a password is needed. Saving verifies SSH and resolves registered
executables using the remote login PATH, then tries interactive shell initialization for missing tools. Native
protocols launch without a terminal and receive the PATH from the lookup. An account can be saved before tools are
installed. Server settings allow absolute executable paths, and saving checks for newly installed tools.
Selecting a host alias does not connect to the server. `GET /api/ssh/hosts/:alias` may include `encryptedKeys`,
the paths in `identityFiles` that the local SSH key parser identifies as needing a passphrase.
Unreadable and unrecognized files are omitted from this subset.

For a private key, send `privateKeyPath` and optionally `passphrase` to `POST /api/ssh/accounts` or
`PUT /api/ssh/accounts/:id`. An omitted or empty passphrase keeps the saved value only for an unchanged key path.
Send `null` to clear it. Changing the path drops the previous passphrase, including during a connection test.
The owning Gate stores the passphrase alongside the SSH settings, just like a password. Responses expose
only `hasPassword` and `hasPassphrase`. Linked tools inherit these credentials without copying them to the account Gate.
Use the same SSH fields with `POST /api/ssh/accounts/test` or `POST /api/ssh/accounts/:id/test` to check authentication
and system support without saving or deploying. A successful check returns `{"ok":true}`.

SSH failures include a readable `error` and an `errorCode` in the HTTP response or the account's monitor row.
The codes are `auth_failed`, `passphrase_required`, `passphrase_incorrect`, `key_not_found` (missing file),
`key_unreadable` (other read failures), `key_invalid`, `host_not_found`, `connection_refused`, `timeout`,
`not_ssh` (a reply without an SSH identification), `unsupported_system` and `other`. OpenSSH refusals before
identification (`Not allowed at this time` or `Exceeded MaxStartups`) use `other`.
An unreachable host or network uses `timeout` so the user checks the address and server first.
Bun 1.4.5 reports some unreachable hosts as refused connections. Gate treats a refusal after two seconds
of connection time, or one with an unresolved Linux ARP entry for the destination, as `timeout` on Bun.
A faster refusal without that evidence uses `connection_refused`. Gate makes no extra connection attempts.
Unsupported systems also include short `system` and `arch` names when available. Terminal errors keep their
`message` field and include the same code when SSH fails to connect. Older Gates may omit the code.

`GET /api/servers/:id/ai-tools?login=1` takes the SSH account ID. It returns `platform` and installed `tools`,
including connected tools, without checking releases or changing connections. Check this on opening a draft
and after closing sign-in. Only pause sending when `loginRequired === true` and `signedIn === false`.
An unknown login omits `signedIn`. Missing fields on older Gates allow sending. Gate checks Codex's active
provider via `account/read` without refreshing tokens and respects external keys and Claude cloud providers.
For a connected Codex, both inventory views report what the app-server can use. A separate CLI login
cannot establish that the daemon picked up the new credentials.

Native authentication failures can carry `errorCode: "signed_out"` on a monitor server, a failed turn's
`notice` item, an input error or the `{session, error}` response after a first send fails.
Keep using the original `text` or `error` for details. Gate uses ACP authentication errors, Codex
`unauthorized` and SDK `authentication_failed` fields. Pi only supplies text. History can restore the marker
for the latest failed Codex turn or when an SDK preserves the typed error. On a structured Codex HTTP 401,
Gate displays the error immediately and adds the sign-in action only after the app-server confirms
`requiresOpenaiAuth: true` and `account: null`. ACP replay and some SDK histories
omit that information. Gate never guesses from message text.

For Codex, the account Gate uses one connection to the shared app-server daemon through its native Unix socket and
opens no public Codex port. It starts an absent daemon without restarting an existing one.
**Sign in** uses `account/login/start` with `chatgptDeviceCode` on that connection. The login terminal
waits for active Codex conversations to finish before showing a code, because an account change can
interrupt their network requests. Starting new work or closing the terminal cancels only the pending
login. Gate checks the account again after the matching completion. Send the message again yourself.
If the daemon cannot confirm its state or does not support device login, try again when idle and update
Codex if necessary. Gate never logs out or restarts Codex to apply a login.
The Codex executable is resolved through the SSH login shell or an explicit path in server settings.

Antigravity (`agy acp --dangerously-skip-permissions`) and OpenCode (`opencode acp`) each use a persistent ACP process.
ACP lists and loads native conversations, streams messages and tool output, reports session usage, and supports cancellation.
Models and reasoning effort come from native config options. Sign in on the SSH server with `agy acp --login` or configure
an OpenCode provider with `opencode auth login`. Save the SSH account again when adding an executable after discovery.
Only work started through this connection has known live state. External terminal conversations are saved history;
ACP does not provide their running status, live takeover, rename, or steering. Disconnecting can interrupt ACP-owned
work, and Gate never replays uncertain prompts. Other terminal processes are not stopped.

Claude Code and Qoder CLI use their official Agent SDKs on the account Gate (`server/src/agents/sdk/`). The SDK lists
sessions with their folders and reads history from the native session files beside them. Gate launches the installed
`claude` or `qodercli`, never an SDK-bundled binary, and keeps one native process per active conversation between turns,
closing it after ten idle minutes. Item IDs come from native message UUIDs, so a history reload matches live output.
Claude Code allows each tool call once without saving rules and leaves plan approval to the user; Qoder CLI shows its
native permission choices. Questions from `AskUserQuestion` appear as Gate questions. Sign in with `claude auth login`
or `qodercli login`. Both SDKs are bundled into the server build, so neither Gate nor its servers install SDK packages.

ACP history is replayed once on load and paged from connection memory. Polling reuses this history instead of loading
it repeatedly. A new history version after reconnect replaces the browser's cached items, avoiding duplicates when
the agent supplies no stable message IDs. Credentials and conversation history are never added to Gate's database.
agy 1.5.16 accepts image input but omits images from `session/load` replay. Images remain visible in connection memory;
they cannot be restored after reconnecting. Gate does not create a separate persistent attachment/history store.

Pi lists saved sessions using the SDK shipped with the remote Pi executable. Opening a session uses `pi --mode rpc`
in the native working directory and loads its active history. Gate owns that RPC process and follows streaming events,
tool execution and confirm/select requests until Pi settles. Finish a terminal turn before continuing the same saved session.

The collapsible sidebar contains search, status filters, server settings and session creation. Conversations open in the
adjacent pane; list and conversation remain mounted when collapsed. Desktop collapse state is saved in browser storage.
Mobile uses one pane at a time and closes the sidebar after selection. Search, filters and expansion state stay across
conversation switches. Hiding chat preserves reading position and prevents it from intercepting image paste in the list.

The right-hand file pane starts at the selected session's native working directory. Directory listings and file reads use
SFTP over that connection's existing SSH transport, without prompts or shell commands. Listings are bounded
to 1,000 entries; valid symlinks are followed, while broken links and special files cannot be opened. Text previews are
read-only and escaped; images, new-tab opening and downloads reuse the session-scoped file endpoint. Reads are capped at
10 MB, with text previews up to 1 MB. Each conversation remembers its last directory/file in browser memory; stale reads
are discarded after navigation. Compact windows temporarily hide the session list and phones show the right sidebar full-screen;
closing it restores chat with its draft and reading position preserved.
Markdown and HTML files offer Source / Preview using the already-loaded text. Markdown shares the chat renderer, resolving
local links/images relative to the file and keeping heading anchors inside the preview. HTML renders inline styles and images
in an opaque sandboxed iframe with a restrictive CSP. Parsing is inert; scripts, forms, nested frames and external stylesheets
are disabled. Original source remains available through the file endpoint and downloads.
The PWA caches the app shell but excludes `/api` and `/ws` from navigation fallback. Opening file URLs in new tabs
preserves server text/image/download responses and errors instead of substituting the Gate home page.

The right sidebar also has an independent interactive terminal. With both tools visible, files appear above the terminal.
The terminal uses Ghostty Web and an authenticated WebSocket to an SSH PTY on the session's owner. It starts in the
native working directory and keeps running while folded in the same tab. `exit`, **End terminal**, or leaving the page
ends the shell. Shell input goes directly to the PTY and does not enter the AI conversation.

The panel groups sessions by repository under each server. Read-only Git metadata merges repository subdirectories
and linked worktrees; separate clones remain separate, even with the same name. Non-Git or unavailable directories
use their working path. This metadata is cached briefly and creates no project records.
Projects needing attention precede running projects, followed by recent history. Each project has one clickable heading;
it expands or collapses the entire list, including idle/saved sessions from every tool. Groups containing an active or
current session start expanded; other groups occupy one collapsed row. There is no partially expanded active-only list.
Saved sessions arriving in a later monitor response appear in an expanded group. Polling preserves explicit collapse.
Full directory paths appear on hover; duplicate project names show a short parent path to distinguish them.
Searching names, paths, or previews reveals matching sessions without changing the collapsed state.

Click Running or Needs you to filter this same panel by native session state. Matches expand automatically under
their server and repository, and search further narrows them. The selected filter stays highlighted; click it again
to restore all sessions. Summary counts stay global to the visible snapshot, respecting directory filters and archives.
Running lists a working team once. Needs you lists a team with open questions once. Team backlog items noted via
`later` do not count as Needs you. The list button at the top of the team shows how many are open.
Status changes update the results automatically. Switching conversations keeps the quick filter; reloading resets it.

A conversation uses a single compact header: sidebar/attention navigation, session title/status dot, and session counts.
Mobile counts use icons to keep the title visible.
Click the title to see the server, working directory, and full status, and to rename, pin, or open the Todo list where supported.
Renaming an ACP session saves a Gate display name on the owning Gate while actions continue to use the original native
session ID. Use **Use original name** to return to the title reported by the tool. Codex renames its native thread.
After an attention jump the back arrow returns to the original conversation; the forward arrow opens the next pending one.
Neither conversation details nor return navigation adds a second toolbar above the messages.
In a team member's conversation the sidebar selects the team, and the back arrow, with the team's name in wide windows,
returns to it. This also works after a reload.

The header shows other sessions that need attention (waiting or native session error), and all
running sessions and teams. The current session is included and marked Current in the running list. Click a count for names, servers, and
native waiting reasons, then choose a conversation. Needs you lists teams with open questions first, with the number of
questions and the start of the newest unanswered one; choosing a team opens it. The same shared
monitor snapshot respects directory filters and Gate archives. This does not subscribe to or resume other threads.
Unavailable servers are excluded from known counts and identified in the list.

While a conversation is open, observed transitions to waiting or native error trigger an eight-second notice.
Initial observations and unchanged snapshots do not alert. Viewing or dismissing the notice leaves the pending session
in the header list until its status changes. The current conversation is excluded from notices and Needs you counts.
After switching through this list or a notice, the back arrow returns to the original conversation, and the forward
arrow (Next needs you) opens another pending session.
Draft text, model/effort selections, loaded history and reading positions are preserved in browser memory across switches.
In-flight actions are not replayed; cached approval IDs are dropped and the thread is refreshed before further input.
These view preferences last until page reload; they are not written to the Gate database or browser storage.

Click **+** beside a server to open a conversation draft. The composer selects a connected tool and starts from the
current conversation's folder when available. Use the folder picker to browse that SSH account, select a recent
directory, or enter an absolute path. Gate creates the native session when you send the first message.

The calendar next to the message input schedules a fixed prompt on an interval in seconds, minutes or hours, or daily
or weekly in the browser's time zone. The owning Gate persists the schedule. From an existing conversation,
Gate checks the native session status and submits to the
same session when it can accept a turn. A busy session skips that occurrence. From a new draft, each run opens a fresh
native session in the selected directory.
The browser can be closed. Intervals start from saving or resuming, and keep their cadence when a slot is missed or the
previous run is active. Gate skips expired occurrences and does not replay uncertain submissions.
The sidebar calendar lists local and peer schedules. Its switch pauses and resumes future runs. The ⋯ menu edits or deletes a schedule and opens the latest session.

For Codex, the panel reads native threads without starting turns. Opening a conversation subscribes through `thread/resume`
and reads paginated history. New sessions use `thread/start`; messages use `turn/start`, or `turn/steer` while a turn
is active. Stop interrupts the current turn. Closing Gate only disconnects its client; Codex continues running.

Scrolling upward near the top loads the next older history page automatically, with one request in flight at a time.
The visible message stays anchored as older content is inserted, including while output streams below it.
Initial opening still starts at the latest messages. Loading stops at the end of native pagination; the Earlier messages
button remains a manual fallback and lets you retry failed pages without losing already-loaded history.
Upward scrolling pauses bottom-follow, including small movements near the bottom. Scroll back down near the bottom
to resume following output. Programmatic history positioning and periodic refreshes do not re-enable following.

Model and reasoning effort pickers below the message text read the connected server's native catalog. Effort options
follow the selected model; changing models resets the draft effort to that model's default. Codex settings take effect
when the next new turn's message is sent and become native session defaults. ACP tools report effort choices only for
the active model, so choosing an ACP model switches the native session immediately and then offers that model's efforts;
a refused switch keeps the current model and shows the tool's reason. Current values are read back from the tool.
During a running turn both pickers are disabled, since steering cannot change these settings.
When the input is narrower than 480px, one button with the model's name opens model, reasoning, speed and usage.
A failed catalog request can be retried without disabling chat.
## Account usage

The Usage button beside reasoning effort (in the settings of a narrow input) displays the remaining seven-day quota when reported. Antigravity's button
shows the range across model groups, with each group's seven-day and five-hour windows and reset times in the popover.
Gate reads Antigravity account quotas through the CLI's structured `/usage` command over the owning SSH connection.
Gate shows the latest context and cumulative session token counts when the session reports them.

The authenticated `GET /api/servers/:id/usage` response contains `buckets`, optional
`account: { key: string, label?: string }` and optional `ageMs`. The account Gate caches each successful
reading as one unit per connection. It returns its age in milliseconds, including for a stale reading
served while refreshing in the background. Use `?refresh=1` to bypass that cache. Signing in through
Gate invalidates both the reading and any unfinished refresh. Gateways pass these fields through.

Group connections only by tool and matching nonempty keys. Use the whole successful reading with the
lowest age, without comparing machine clocks. Missing identity (including older Gates) leaves connections
separate. A label is for display only. It uses the email when available, then a name or organization.

| Tool | Identity source on the owning account Gate |
| --- | --- |
| Codex | `account/read` returns a top-level `userId` and `account.email`. Pair the user ID with `accountId` from `account/rateLimits/read`. Skip identification if the user changes during the read. |
| Claude Code | Read `get_usage` and `initialize` control responses in one non-persistent CLI process. Require both lowercase `account.email` and `account.organization`. |
| Qoder CLI | Pair `getUsageInfo().userId` with `accountInfo().organization` when present on the same idle query. Omit identity if the two user IDs disagree. |
| Antigravity | Structured `/usage` reports limits without an account, so read the lowercase top-level `email` that `agy` passes to a custom status line. Omit identity unless it is the same before and after the limits. |
| OpenCode and Pi | No account quota support. |

The key is the lowercase SHA-256 hex digest of a UTF-8 JSON array of the tool ID followed by the
trimmed identity fields in the order above. Preserve case except for Claude and Antigravity emails. Never derive identity
from credentials, machine names, plans or similar limits. Treat both the digest and label as private.
Keep them out of monitor snapshots, session details, events, logs, errors and notifications.

For the Antigravity email, the account Gate starts `agy --no-server` in a terminal with a status line set through
`--settings`, which applies to that process only. It runs in an empty temporary directory that only the user can read,
gets no input, and is stopped as soon as the email arrives, for at most five seconds. It therefore starts no
conversation and leaves the user's settings and trusted directories alone. The process and directory are removed
afterwards. A normal stop of Gate meanwhile removes the directory at once. If Gate is killed, a helper beside `agy`
notices within about a second, removes the directory and ends `agy`. An older `agy`, a missing login or a timeout
leaves the limits without an account. This needs a terminal, which Gate opens only when it runs under Bun, as the
deployed account Gates do.

## Native session state

Codex status comes from its shared backend: running, waiting for input/approval, idle, saved but not loaded, or error.
Connection failures retain the last list with unknown status. Reconnection reloads state and history, never user input.
A saved thread can be resumed on this backend; Gate cannot attach to a separate `--no-daemon` process.

Approvals and supported questions are shared across Gate browser clients. Only provider-offered decisions are accepted,
and answers are sent once. For one question with a single choice, clicking an option sends it. When several options or
questions can be answered, choose first and then press **Send**. Gate reports this as `multiple` on each question in
`requests`: `true` when several options may be chosen, with the answer joining them by `, `, and `false` for exactly one.
It is left out when the tool does not say, and by older Gates. Options then wait for **Send**. Antigravity runs with `--dangerously-skip-permissions` and auto-selects offered allow choices
if an ACP permission request still arrives. Claude Code auto-selects the one-time allow choice, so no rule is saved to `.claude/settings.local.json`;
plan approvals still appear in Gate. OpenCode presents its native allow or reject choices in Gate. Codex requests
clear on native confirmation.
Unsupported Codex requests remain visible for handling in its terminal.

SQLite stores directory exclusions per SSH account and archives per tool connection. Existing per-tool directory
rules are combined when those tools share an account. Directory exclusions match the session working path or repository root using path boundaries
(`/repo` does not match `/repo-old`). Paths are literal absolute paths. Excluding a repository root also hides its linked worktrees.
Gate archives persist the native session ID with its name and directory for restoration; they never invoke native
archive/delete/interrupt APIs. Both settings survive Gate restarts and are shared by all browsers using this Gate.
The filter dialog lists discovered working directories and repository roots, plus saved exclusions and archived-session
directories. Users search the available list and choose Hide, or add a custom absolute parent directory.
Blocked directories have a separate, initially collapsed list with Show controls to remove exclusions.
Paths covered by a parent rule are omitted from the available list.
Saved parent rules cover existing and future descendants without enumerating individual child paths. Hidden or no-longer-discovered paths remain selectable
so they can be unblocked. Checking a parent covers its descendants. The dialog saves these rules and restores archives. Restoring a session does not override directory rules.

Session details offer **Fork** when the session reports the `fork` capability. Codex calls `thread/fork`. ACP agents
call `session/fork` when `sessionCapabilities.fork` is declared. Pi opens the saved file in a separate RPC process and
runs `clone`, then serves the copy from that process. SDK tools call `forkSession` and open the copy from its saved
history. ACP agents keep the fork open, so Gate shows the source's loaded items for an ACP fork until the next native replay.
**Continue in new task** reads `GET /servers/:id/sessions/:thread/handoff`. That route pages through native history
(at most 40 pages) and returns a `<context>` excerpt: the opening request, then recent messages up to 24k characters,
with one line per tool call. Gate prefills it into the server group's draft in the source cwd; the user can edit it and
choose another tool. Neither action writes to the source session, and peers forward both routes to the owning Gate.

Native tools remain the source of conversation history; there is no second Gate message store.
When upgrading an older Gate database, legacy tables and their server references are preserved as inactive archives.

## Small changes

A lead can mark an assignment with `"small":true`. A member starting work directly can use the same option.
Use it for one visible effect with a narrow scope and an easy rollback, such as changing the radius of a mention
label. Leave it out when in doubt, or for changes involving data, migrations, APIs, permissions, login, deletion
or deployment procedures.

```json
{"type":"assign","key":"corners","to":"dev","title":"Round mention labels","small":true}
```

```json
{"type":"start","title":"Round mention labels","detail":"Check the radius in both themes.","files":true,"small":true}
```

A marked file change requires review even if the sender set `"review":false`. The reviewer gets the original
request and follow-ups on every round, reads the change, runs it and judges the result against those words.
Reject work that needs correction. To approve correct work but request another check, include a reason.

```json
{"type":"approve","evidence":["Checked both themes"],"unverified":["Tablet"],"finalCheck":"Also affects login"}
```

Gate waits for all assignments, including `"files":false` steps such as packaging. It can reuse a review only
when one assignment changes files and a different member approved it. Gate compares the clean integration
worktree's Git tree with the reviewed commit, even after a restart. Missing proof, an additional file assignment,
a new user message the reviewer did not see, an override, or a request for another check keeps the regular final
check. Open doubts still require resolution before reporting.

When the review qualifies, Gate marks that approval as the final check in chat and copies its evidence and
unverified points into the report. The team does not receive a duplicate check request.

## Team sessions

To start a team from an existing conversation, check for `leadSession: true` at the top level of
`GET /api/teams` first. Older Gates ignore `sessionId` and would create a team without its intended lead
conversation. Send the ordinary `POST /api/teams` request with the native ID on the lead only.

```json
{
  "name": "Guide", "goal": "Review the guide",
  "members": [
    {"handle":"Sam","role":"lead","serverId":"peer~tool","cwd":"/demo","sessionId":"native"},
    {"handle":"Alex","role":"reviewer","serverId":"peer~tool","cwd":"/demo"}
  ]
}
```

Gate reads the conversation on that connection, including any Gateway prefix. The working directory must
match and the conversation must accept input. Another team's current or retained ownership returns HTTP 409.
Invalid requests return HTTP 400. A read failure leaves the draft unbound. Creation rechecks ownership and
writes the team, members, adoption and first group message in one transaction. HTTP 201 returns the usual team.
Omit `model` and `effort` to keep the conversation's settings. No prompt is sent on creation.

The first message in `GET /api/teams/:id` has `kind: "system"`, the lead's member ID in `from` and a payload
like `{"leadSession":true,"routine":true,"serverId":"peer~tool","sessionId":"native","sessionName":"Guide notes"}`.
Show it as a single clickable inline line (`Continues “Guide notes” ↗`, or `Continues the original conversation` when
unnamed; plain text without an arrow when `sessionId` is absent) in both modes: beneath the welcome hint while the
chat has no other messages, and centered at the very top of the conversation once messages exist and no earlier pages
remain unloaded (hidden while `hasMore` is true or when filtered by task). Older clients can fold the English text as
routine. It affects neither `last`, `latest`, `needsUser` nor push notifications.

When the first team message is queued behind existing work, the lead's `activity` entry has `state: "queued"`
and `note: "finishes its current work first"`. A native question keeps the usual request to open the session.
The team waits for idle without interrupting the conversation. Existing schedules still skip busy occurrences
and queued todos wait for idle. Leaving the team keeps both on the same conversation.

Open a member's conversation from the team. Standalone lists, pinned shortcuts, search and activity counts skip
sessions carrying `teamId` in `GET /api/monitor`. They remain in the response and can still be opened by ID.
`teamSessions: true` beside `simpleMode` is always there, so a client can tell this Gate from an older one that never
adds `teamId`. It describes only the Gate that answers and is not forwarded from other Gateways.
The parent Gate matches the connection ID (including any Gateway prefix) and native session ID. A changed binding
invalidates the monitor cache even when the tool reports no change. Account Gates need no team support.

Gate-created conversations stay with the team after a member leaves, moves directories or gets a new session.
Your own conversation belongs to the team only while assigned. Removing the team releases all its conversations.
Neither operation deletes or archives a session or removes its pin.

On upgrade, Gate records each existing binding's origin from `team_sessions.told.adopted` before importing older
delivery references. For a replaced session with only old deliveries, earlier Gate versions kept no adoption flag.
Gate treats that history as team-created. The separate `team_session_origins` table preserves new bindings through
renewal, prompt resets and rollback.

When a current member's tool asks for input, Gate posts a reminder in team chat with the session link.
This includes direct chats outside team turns, paused members and paused teams. Gate checks the shared monitor
between turns and reads session details during turns. A running turn keeps its original session link if you
change the member's directory or connection. While a follow-up delays the final report, Gate still checks the
lead's session for questions. It remembers the wait across restarts and reconnects,
and can notify again once it sees the session leave that state. Answer the tool inside the session.

## Team turns

When the lead asks members a question before assigning any work, Simple mode shows each member's answer
as it arrives. The question stays on a folded line. That line names up to three recipients, gives the first two
and a count for larger groups, or says “everyone” for the entire active roster except the sender.
Questions between members and discussions on assigned work stay folded. Full mode keeps the original routing.

Gate marks the lead's question and each linked answer with `payload.forUser: true`. Clients can show the answer
without loading the question. The team list can quote the answer in `last` without changing `latest` or sending an
alert. On upgrade Gate applies this rule once to older lead questions and replies on tasks that have no assignments.

The lead follows the whole group. Other members get discussion for the current task and messages addressed
to them. Switching tasks leaves unseen discussion in the original task. Reviews omit group discussion.
Final checks include only the current task’s discussion. Both leave mentions from other tasks for the next ordinary turn.
Members receive all user updates on the current task, plus up to five recent ordinary messages.
Gate skips older ordinary discussion and carries pending mentions forward in order. A review leaves the
discussion unread. Periodic introductions and compaction keep the reading positions for every task,
including mentions already delivered out of order. A long notice from a different task includes the first 300
Unicode characters, the task number and the group message number. The full notice stays in chat.
A notice by itself starts no turn.

When you address one member directly, the member can start work on an existing task in the same team.
The member sees task numbers and titles and can include the number when the request is a continuation.
For example, a member confirming a choice for task 12 can reply with this action.

```json
{"type":"start","task":12,"title":"Confirm size","detail":"Check the selected size against the preview","files":false}
```

Omit `task` for a separate request or when unsure. Gate moves the request, its images and clarifications
into the named task and queues the assignment in the same transaction. A finished task reopens for new work.
Gate asks the member to correct an invalid number or a reference to a stopped task. File changes still go
through review and integration, and new work supersedes a final check or report already in progress.

Sometimes the lead reports a result while the member is still deciding which task to use. If you sent
the request before that report, Gate runs the required checks again and updates the original result in place.
You get one completion alert. Gate compares the original message IDs, so restarting Gate or answering
a clarification later does not turn that request into new work. A new request sent after the report
gets its own result. Unrelated tasks can finish while the member decides.

If a follow-up started separately, the lead can use `{"type":"merge_into","task":12}` before assigning it
or in place of a duplicate report once its read-only assignments are complete. In the latter case Gate
attaches the completed steps and messages without asking the lead to do the work again. A finished target
keeps its existing result. The temporary task closes without a report or completion alert. Pending turns,
unresolved questions or doubts, unfinished steps and file work prevent the merge.

After the introduction, Gate lists only members who joined, changed or became unavailable. The lead can
append requirements to an unfinished item without restating the original instructions.

```json
{"type":"assign","key":"layout","add":"Check the smallest phone in landscape too."}
```

Use the existing key and a nonempty addition of at most 8,000 characters. This keeps the owner, dependencies,
workspace and review settings. Use a complete assignment to change those settings. Supplements leave questions
open. The member resumes once all requested replies arrive and gets the additions with those answers or
queued review feedback. A lead who adds requirements while answering a member still answers in `say`.
A running work turn can finish before the update arrives. Gate combines outstanding additions in order
and only omits requirements already sent to that session. Review and final checks receive the complete requirements.

New sessions, periodic introductions and a visible Claude compaction summary after the last team prompt
restore the full team profile, handbook and current request. When work resumes, Gate also restores the complete
assignment and prerequisite results. Reintroducing the team does not create a new native session.

`GET /api/teams` advertises `presetDuty: true` when Gate automatically includes a member's matched role preset
duty in their own introduction (matched by `title`—including retired `Mobile developer`—when the workflow role
matches, or by workflow `role` when `title` is absent; custom role titles have no preset). When a member also has
a different custom `duty`, Gate sends the preset first and states that `duty` takes precedence if they conflict;
when `duty` is empty or matches the preset text, Gate sends only the preset. The roster shown to other members
uses `duty` when non-empty and otherwise falls back to the preset's one-line `description`. Clients seeing
`presetDuty: true` may leave `duty` empty or supplemental instead of copying preset text, while older clients
that submit full duties continue to work without changing existing database rows or triggering extra introductions.

## Team push notifications

Gate sends Apple push alerts for new decisions from the lead (including approval of a permanent member),
task problems escalated to the user, and tasks entering the done phase. The alert carries `teamId`, `taskId`
and `kind` at the top level. `team-question` and `team-failed` follow the device's `notifyAttention` preference.
`team-done` follows `notifyCompleted`. The device controls language and sound. The title names the team,
and the body includes the task title and a short result or question. All alerts for that team share
`aps.thread-id`. Team alerts omit session identifiers.

Only committed changes observed while push devices are registered can generate alerts. Gate checks again
before sending and skips settled questions, stopped or merged tasks, and completions superseded by new work.
If an unsent completion is waiting for a revised report, Gate holds it until the task finishes again.
Delivery is best effort. Gate neither retries failed sends nor replays past alerts after a restart.
Routine member updates and problems the lead can resolve stay in the chat. Individual member sessions
do not generate separate push alerts.

Live Activity starts and updates replace individual member rows with one row per active team. It carries `teamId`,
`name` and `members` (distinct members sending or running). An open team question or an active native member-session
wait sets `status` to `waiting` even when no member is working or the team is paused. Otherwise it is `running`. Each
team contributes once to `totalCount` and to exactly one of `attentionCount` or `runningCount` before the three-row
limit. On `GET /teams`, `needsUser` equals open group questions plus active `waitingSessions` (`[{ memberId, handle,
serverId, sessionId }]`, omitted when empty); `GET /teams/:id` carries the same `waitingSessions` field and includes
it in `TeamDelta` whenever it changes (including `[]` when cleared). `questions` and `latest` remain limited to group
messages. Wait start and end both broadcast team updates and refresh Live Activities. Stale waits are cleared when answered, interrupted, replaced (`new-session` / `adopt`), removed, mismatched after
tool/directory edits, archived (checked consistently on monitor, queued-turn, and running-turn paths), or absent from
a complete connected server list (`hasFilters === false` and `!hasMore`). Backends stay `connecting` until their
initial session list completes, waits are kept across temporary disconnects and rechecked on reconnect, and a wait
absent from a filtered (`hasFilters`) or truncated (`hasMore`) list is verified via visibility and a direct read before
clearing so directory-hidden waiting sessions stay counted without duplicate chat alerts.
New apps open the team by `teamId`. Legacy session fields remain present for older decoders.

## Team handbook

Open **Handbook** from the chat or team settings. Search the numbered entries, expand a long entry
to read it, or choose **Edit as text** to edit the entire `team.handbook` string. Start each entry with
an unindented `- `, `* ` or `+ `. Continuation lines, including indented bullets, belong to the same entry.
Text before the first bullet appears unnumbered in the panel and counts as one entry in agent prompts.
The editor counts up to 20,000 UTF-16 code units and keeps overlong drafts intact.

Within one browser tab, each team keeps its own unsaved handbook edit while you switch panels,
teams or conversations. Reopen **Handbook** to resume the edit or see how a pending save ended.
Saving, cancelling the edit or deleting the team clears its draft. Handbook and team settings share
one warning before leaving the page. Confirming a reload or closing the tab discards unsaved changes.

The web editor includes the original text as `handbookBefore` in `PUT /teams/:id`. A mismatch rejects
the whole update with HTTP 409 and the current `handbook`. The editor can retry once against that text
for additions or if the unchanged entry is unique in both versions. Otherwise it keeps the draft for
manual comparison. Clients that omit `handbookBefore` retain the previous save behavior.

A member may include `{"type":"suggest","text":"Use staging for demos."}` alongside a normal reply in
work (including read-only work), review, final check or chat. Gate stores each proposal with its number,
author and task. Pending proposals appear on every lead or report turn until decided. On the author's
next turn, Gate includes the outcome with the final wording or reason. Neither operation queues a turn.

Only the current lead may use the following actions in a lead or report reply.

| Action | Effect |
| --- | --- |
| `{"type":"remember","text":"Use staging."}` | Append one entry. |
| `{"type":"remember","entry":2,"suggestion":7,"text":"Use staging for demos."}` | Rewrite entry 2 and accept suggestion 7 in the lead's words. Either number can be omitted independently. |
| `{"type":"forget","entry":2,"text":"The demo ended."}` | Remove entry 2 with a reason. |
| `{"type":"decline","suggestion":7,"text":"Already covered."}` | Decline a suggestion without changing the handbook. |

In both the full handbook and updates, Gate labels each current entry with `[entry N]` and prefixes
continuation lines with `|`. A numbered step inside an entry has no separate edit number. These markers
appear only in prompts. All edits in one reply use the original numbers, starting at 1. If the user edits that version
before a numbered edit arrives, Gate asks the lead to read the new version and retry. A batch may contain
both removals and additions. Gate checks the final text, including bullets and line breaks, against 4,000
Unicode code points. Longer existing or manually written handbooks remain in use. The lead can reduce
them in stages. Gate saves no edits or decisions if any handbook action fails or the reply needs
correction. The lead can include the intended edits again in the corrected reply.

Chat keeps a routine system record for each addition, replacement or removal, including both versions of
a replacement. Each session normally receives only changed entries and updated numbering. Gate supplies
the full current text on a fresh introduction, every 20 turns, when a previous snapshot is unavailable,
when correcting stale numbers or when more than eight entries change.

## Adding an adapter

Create `server/src/agents/<tool>/` for the tool's backend, native transport and protocol tests. Its `index.ts` exports
an `AgentAdapter` with a stable tool ID, display metadata, default executable and a factory for the backend.
Implement `AgentBackend` by mapping the tool's native sessions, history, actions and events to Gate types. Report
per-session capabilities so the browser can show the actions the tool supports.

Register the new adapter in `server/src/agents/registry.ts`. Gate uses its metadata for the tool catalog and SSH
executable discovery. `AgentService` routes each connection to its owning backend. Antigravity and OpenCode reuse the
shared implementation in `server/src/agents/acp/`; Claude Code and Qoder CLI share `server/src/agents/sdk/` with a
small `SdkFlavor` each. All adapters use the same SSH, SFTP, and repository helpers, which the local client serves on
an account Gate.
