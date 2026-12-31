# Lessons

- Gate's core is servers and native sessions. Simplify the underlying connection path along with the UI;
  hiding task menus while retaining multiple execution systems does not reduce complexity.
  Tool connections are not separate displayed servers. Group by SSH host/port and tag sessions with their tool;
  preserve connection-plus-native-ID identity for navigation, drafts and archives even when native IDs collide.
  Pin shortcuts use the same identity. Resolve pins from visible monitor sessions to respect archives and filters.
  Share picker, row, and conversation pins per Gate. Merge browser pins only after sign-in and respect explicit unpins.
  Row actions may wait for the pointer or keyboard focus only where hovering exists; touch screens need a visible button.
  Reserve their place so names never move, and leave them in the accessibility tree. Verify with the pointer and focus outside the row.
  Keep pinned rows to one line. Let users size the list in whole rows, capped at half the viewport, so shortcuts never clip
  a row and leave room for the server list.
  Namespace peer connection IDs before merging snapshots and relaying events. Qualify server grouping by gateway,
  since different Gate instances can use the same private SSH address. Use direct peer endpoints to avoid relay loops.
- Keep each project heading to one row and toggle the whole folder. An expanded folder must include saved sessions
  from every tool, including after reload or a late monitor update; partial active-only lists falsely look complete.
  Paths and history controls should not add extra rows. Polling must preserve the user's collapsed state.
  Store server collapse by the gateway-qualified SSH endpoint. Keep child folders mounted and let filters reveal
  matches without rewriting the saved server preference.
  Repository names should stand out above smaller, regular-weight session names; keep path hints secondary.
  Frame each repository's sessions, not the server. Keep both names outside on the grey ground, and use slim separators and a selection fill inside.
  WebKit drops 1px inset shadows at fractional pixel ratios; draw separators as borders.
  Use `overflow: clip` on cards with sticky headings; `hidden` turns the card into the scroller and stops them sticking.
- Keep quick status filters above the monitor's component lifetime so returning from chat preserves the choice.
  Summary counts use the visible server snapshot before quick status filtering; filtered results expand automatically.
- Keep monitoring alive while viewing a session, with one shared poller. Notify on observed waiting/error transitions,
  excluding the current thread; initial snapshots, unchanged polls, and reconnects must not repeat old notices.
  Revalidate snapshots on each poll. On initial WebSocket connection, wait for the first history response's ETag
  before revalidating. Slow-download tests catch duplicate reads; fixtures must change ETags when content changes.
  Include the current session in both header counts. A native async question can need attention during a running turn.
- Preserve drafts and reading positions by server plus thread ID. Carry in-flight action state across navigation,
  never replay a send, and refresh native state before acting on cached history. Do not restore cached approval IDs.
  Before a native thread exists, browse folders through the owning SSH connection and keep the draft per server group.
  If creation succeeds but first input fails, open the created thread with the draft for manual recovery.
  For scheduled prompts persist the next occurrence before native writes, keep the session ID even after a failed send,
  and calculate wall-clock times in the saved time zone with explicit DST gap and repeat handling.
  Give bound schedules a session-scoped creation route so an older peer cannot turn one into a new-session schedule.
  Check each creation route with OPTIONS through the owning Gate before showing its calendar button.
  Check native status and coordinate with manual submissions before starting a scheduled turn in a bound session.
  Use the same idle guard for session todos. Hold the next task until the exact tracked turn finishes, and pause
  for review after an uncertain send or a lost outcome. Acknowledged input alone does not complete a todo.
  Validate and save a batch of todos together so the runner sees the whole batch in order.
  Anchor intervals to the planned occurrence to avoid drift, skip expired slots, and check the previous native session
  before opening another for the same interval schedule.
  Count down to the saved next run. Read the next slot from Gate
  after a deadline to reflect skipped and rescheduled runs accurately.
  A refresh response may predate live events received during the request. Preserve those updated items instead of
  overwriting them with the snapshot; test a delayed response after streamed output, including conversation height.
  Merge live status after asynchronous metadata lookup. A tool's own saved timestamp must not discard completed output
  or an error notice by triggering an unnecessary history replay.
- Keep sidebar and conversation mounted across collapse. Hidden panes report zero scroll geometry: retain the last
  visible position, skip hidden positioning/paste handlers, and restore before paint. Mobile selection should close the
  list without changing the saved desktop preference; keyboard focus must move to a visible control.
  Resize sidebars without remounting panes. Constrain displayed widths without saving temporary viewport limits;
  capture the pointer across preview iframes and clear drag state on cancellation, focus loss and unmount.
  Keep folded terminal dimensions and its SSH connection intact. Route terminal bytes and resize events to the owning
  Gate; verify a real PTY through the authenticated browser, including folding and text entry.
  With a fixed touch viewport, body can have zero height. Paint both html and #root with the active theme and
  verify the conversation background after switching without a reload.
  Load Nerd Font glyphs before measuring the terminal. Test canvas pixels and socket identity when switching themes
  because Ghostty Web 0.4 does not apply theme changes through its options after opening.
  Hide the browser caret on Ghostty's editable host and keep the canvas cursor. Capture focused screenshots with
  the browser caret enabled so screenshot defaults do not mask duplicate cursors.
  Ghostty Web 0.4 cancels DOM edits without forwarding Android's beforeinput events. Test soft-keyboard commits and
  composition in both event orders, and assert that the PTY receives each committed string once.
  Test keyboard opening and closing with a changing visual viewport and fixed layout height. Check both canvas and PTY rows.
  Use Ghostty's key encoder for touch arrow buttons. Verify both cursor modes and keep focus on the terminal input.
  Treat a lost browser socket separately from PTY exit. Resume with byte offsets, and never resend uncertain terminal input.
  Load a Ghostty instance per terminal: freed WASM memory is not cleared and shows up in the next one. Keep its scrollbar
  beside the columns, and check the last column after a resize without new output.
  Join soft wraps from continuation rows. Parse OSC 8 across output frames before rendering in Ghostty Web 0.4.
  Verify terminal link copying on LAN HTTP and opening a new terminal after OSC 8 output.
  On PTY exit, retain the existing output, hide the canvas cursor, and show the closed state near the terminal output.
- Keep chat navigation, title, and status in one header row, including after attention jumps. Move metadata into the title
  popover and verify the conversation starts directly below the header at 320px, 390px, and desktop widths.
- Auto-load history only on upward scrolling near the top, with a synchronous in-flight guard. Anchor the visible message
  when prepending so simultaneous output below does not move the reading position; preserve the cursor on failure.
  Trigger once on entering the top zone, not on every scroll tick inside it. Failed pages require manual retry;
  test residual top-edge scrolling after both failure and empty pages, not just while a request is pending.
  In simple mode, count visible conversation items for bounded history prefill and retain hidden commands for the full view.
  Ignore events from programmatic positioning; upward user scroll disables bottom-follow even within the bottom threshold.
  Verify the anchor again after the next periodic refresh, not only immediately after inserting a page.
  Keep the history control's label, dimensions, and opacity stable while loading; delay its reserved progress indicator
  so fast requests do not flash. Request deduplication alone does not prevent visible loading flicker.
- Keep Markdown renderer components stable and skip unchanged message renders. Inline component definitions remount code
  blocks and tables on loading/poll updates, causing flicker and losing local table state; verify node identity as well as scroll.
- Message file paths belong to the session's SSH server, with relative paths based on native thread cwd. Rewrite links
  and image sources together; preserve URL escaping and line references, and serve file contents without executable scripts.
  Preserve literal filename whitespace. Bound SFTP directory reads, follow valid symlinks, and close only the operation's channel.
  Cancel stale browser reads on file/session changes so delayed content cannot replace the current selection.
  Keep preview line numbers aligned to source lines across soft wraps, outside copied text; test long unbroken lines at mobile widths.
  Highlight entire source files so tokens can span lines. Verify that highlighted rows preserve blank lines, trailing newlines, and the original text.
  Isolate Prism tokens from layout utilities. Assert visual line height after highlighting a Markdown table in Source mode.
  Highlight standalone source tabs on the server. Split multiline tokens across line anchors and escape every text fragment.
  Find text by source offset, excluding the line-number gutter. Rebuild ranges when syntax highlighting replaces text nodes.
  Test matches that span tokens and stay visible in long wrapped and unwrapped lines.
  Scope workspace searches to the owning session's worktree. Keep path output NUL-delimited and discard stale UI results
  when the query or session changes. Verify that source line jumps survive asynchronous highlighting.
  Prefer the shared search beside the file toggle. Local keyboard find should restore focus to the open file pane on Escape.
  Render file-relative assets against the file's directory, not the session cwd. Parse HTML inertly before isolating it in
  a sandboxed iframe; verify scripts, resource loading, navigation and forms cannot escape the static preview.
  Keep API paths out of PWA navigation fallback. Test file tabs with the service worker controlling the page;
  direct HTTP reads and tests with registration disabled miss app-shell substitution.
  Authenticate file navigation with cookies as well as fetches. Opaque HTML frames cannot use the same-site sign-in
  cookie; fetch bounded image previews in the parent and pass inert data URLs into the sandbox.
  Preserve Host through the HTTP and WebSocket proxies. Vite's string proxy shorthand rewrites it and breaks origin checks.
  Test sign-in expiry by removing the cookie from an open page. Show the token dialog before resuming updates,
  confirm the new cookie is accepted, and ignore old authentication failures that arrive after signing in again.
- Image attachments must survive the entire native input/history path, not just preview in the composer. Check actual
  start/steer input, image-only sends, native history after reload, and draft retention on failed sends or navigation.
  Budget JSON for base64 expansion, validate image limits on the server, and reserve thumbnail space to keep scrolling stable.
  Exercise real keyboard paste with and without composer focus, not only synthetic clipboard events. Read image items
  with a files fallback, never both; do not intercept text paste or other editors/dialogs.
- Codex can update its daemon package while the old daemon keeps running without its control socket; `daemon version`
  then fails. Treat a missing or refusing socket as stopped and run `daemon start`, never `restart`.
- A saved conversation ID does not identify a live process. Use the same Codex shared backend as the terminal;
  a fresh `exec resume` process cannot take over an in-flight turn.
  ACP session list/load provides history, not other clients' live status or takeover. Keep protocols inside adapters,
  derive controls from capabilities, preserve native approval options, and replace replayed history when IDs are unstable.
  Share ACP transport and session handling across tools. Keep approval policy, launch flags and quota queries tool-specific.
  Qoder's ACP mode and daemon can omit a saved session's cwd; its SDK reports it. Prefer an official SDK running beside
  the sessions over reconstructing native metadata from a distance.
  Probe CLI versions with the same runtime PATH as launch. Accept a leading v and keep newer local versions
  when the package registry lags, since older releases may fail to read a newer session database.
  Claude Code and Qoder use their SDKs on the account Gate. Point the SDK at the installed CLI; the bundled binary is
  hundreds of MB. Use native message UUIDs as item IDs and check live items against a history reload.
  Agents run the user's commands, so launch them with the interactive login PATH (nvm often lives only there).
  Qoder needs its CLI path on the query options, user messages without an empty session_id, and the live model catalog.
  For Pi, use the SDK catalog and the native session file identity. Check for external edits before resuming writes.
  Prompt acknowledgement and `agent_end` can precede retries or queued work. Use `agent_settled` to advance a todo.
  Keep tool metadata, factories and protocol tests beside each implementation. Centralize registration and keep the
  legacy default explicit so adding or reordering adapters does not change how old connection records resolve.
- Correlate JSON-RPC responses by ID. Server requests with IDs are approvals/questions, not ordinary responses.
  Approval IDs belong to their connection. Do not replay inputs or decisions after timeout/disconnection.
- `!` commands use the owning session's native cwd and existing SSH connection, never model input. Group the command
  after a checked `cd`, close interactive stdin, bound output/time, and retain pending/results across navigation without replay.
  Enforce the prefix at the backend input boundary, not only in the composer: older open pages still use normal chat input.
- Subscribe to a native thread before reading its paginated history; sharing a socket backend alone is not a subscription.
- Monitoring uses native thread status and must not start agent turns. Mark retained snapshots unknown on connection loss.
- Rename Codex sessions through `thread/name/set` and handle `thread/name/updated`. For tools without native rename,
  project the saved Gate display name onto monitor and detail responses keyed by connection and native session ID.
- Model choices come from paginated `model/list`; send the model slug, not the catalog entry ID, on `turn/start` only.
  Include supported/default reasoning efforts, reset the effort draft when changing models, and pass effort on new turns only.
  `turn/steer` cannot override model, effort, or service tier. Read current speed from native thread settings and available tiers from the selected model. A catalog failure must not disable ordinary chat.
- Use the latest native context count and cumulative token count separately. Read quota windows only from the
  selected session's owning account and display the durations and reset times the backend actually reports.
  For Claude plan limits and identity, send only native `get_usage` and `initialize` control requests. Skip transcript scans. Check the
  owning account Gate. A missing utilization value is distinct from zero percent used.
  Identify the seven-day window by its duration. Its position can vary and some accounts have no seven-day window.
  Antigravity ACP usage events are session token counts. Read account quotas from the CLI's structured `/usage`
  response, preserve model groups, and treat an epoch reset timestamp as absent.
- Non-interactive SSH can have a different PATH. Share lookup between discovery and launch, and check interactive
  startup for missing tools. Carry its PATH into the native process so it can find runtimes such as Node.
  On macOS, check login keychain access in the same SSH context when an installed tool reports missing authentication.
  Validate account Gate deployment over real SSH: fresh install, reuse, update, and recovery after the process stops.
  launchd starts agents without SHELL; restore the login shell before tool lookup.
  Over a forwarded Unix socket, do not half-close an HTTP request (Node drops it) and end the channel after the
  server's EOF, or the SSH channel never closes.
  Profiles for one SSH user share an account Gate; one peer link per machine account avoids duplicate sessions.
  When a Pi executable is a wrapper, resolve Node separately if it is missing from the SSH login PATH.
  Check installation, provider login and saved Gate connections independently before choosing a setup action.
  Check vendor install paths after both shell lookups. OpenCode v2 uses /v2/install and @opencode/cli.
  The opencode-ai npm package tracks v1, so compare updates within the installed release line.
  Resolve actual executables without running aliases or mixing interactive startup output into the protocol stream.
  SSH config import reads Gate's machine, not the browser's. Use OpenSSH for effective values, preserve manual entry,
  abort stale selections, and reject proxy/certificate settings instead of silently discarding their connection requirements.
  Keep transport signatures limited to SSH credentials, endpoint and executable so renames preserve active work.
  Migrate SSH settings independently of network availability. Keep legacy connection IDs and separate credentials,
  persist pending discovery, and deduplicate discovery and setup options by SSH endpoint, username and tool.
  Route tool management through the profile that owns each connection.
  Register new tool IDs and queue saved SSH accounts in the same transaction so discovery survives a restart.
- Start the built server under Node before releasing: Vitest and Bun accept JSON imports without an import
  attribute, while Node rejects them at load time and npm installs roll the update back.
- Each platform job uploads its own installers; pin `*.sh` to LF so a Windows checkout cannot ship a CRLF install.sh.
- Exercise an installed runtime with a clean PATH, its IPC worker, and a real SSH session. Run the same migrations and SSH protocol tests under the shipped runtime; a Node-only test suite misses Bun-specific failures.
- Native addons follow the active Node.js ABI. For `ERR_DLOPEN_FAILED`, rebuild `better-sqlite3` with that Node installation.
- Isolated test Gates still share the user's native tool state. Never seed todos, schedules or prompts on real sessions;
  runners send them. Use scratch-directory sessions for anything that can start a turn.
  Bun's vitest does not apply vi.doMock to dynamic imports; inject loaders instead.
- Inspect port ownership before stopping development services. Never stop an unrelated project or a shared Codex daemon.
- Preserve old database history when removing workflows; connection removal must not erase archived conversations.
- Check actual control bounds at 320px and 390px. Hidden overflow can conceal clipped controls.
  Keep space for the session title when attention navigation adds back and next buttons to the mobile header.
  Check the empty composer with all actions visible. Stack native time inputs on narrow screens and measure their
  bounds against the dialog form.
  Check count bounds at the minimum sidebar width too. Use the pane width for responsive cards and reserve space for counts.
  Keep composer actions consistent in icon size and button shape; decorative icon badges can add disproportionate visual weight.
  Use a column gap for field labels that contain plain text. Sibling margins only see elements, so the first control touches bare text.
  Keep options in the shared Radix select menu. Make composer triggers fit the selected label, and verify keyboard
  selection, nested Escape handling, and popup bounds at narrow widths. Encode selectable empty defaults explicitly.
- Enter-to-send must respect composition events and IME keyCode 229; isComposing can be false on the confirming Enter.
- Keep generated output out of Git, and clean the server build directory so removed modules are not shipped in npm packages.
  Verify the packed CLI, compiled server and client assets. Attach the published tarball to public GitHub Releases so
  users can install it without GitHub Packages credentials. Scope registry settings to `@marukohe` so dependencies use npm.
  Check that Actions fetched the annotated tag before using it as release notes. Pin browser CI to an OS image supported
  by the locked Playwright version.
  Before switching a standalone install, validate its version directory against the launcher’s name rules and keep
  the previous build and service start command available for rollback.
  Self-updates must target the prefix of the CLI that was invoked. npm's default global prefix can point to another install.
  Resolve the public latest download to a versioned URL to avoid unauthenticated GitHub API limits and moving assets.
  Stage web updates before stopping the worker. Drain terminals and in-flight operations, and wait for the new
  worker to listen before reporting the version as active. Keep browser drafts in memory through a reconnect.
  Peer web updates use the saved Gate token and local updater. Treat missing update support and an interrupted
  connection separately. On uncertain submission, read the peer status before another install request.
  Account Gates follow the parent's build only while idle. Never deploy a release older than account Gate support:
  an old build ignores GATE_SOCKET and listens on TCP.
- Group repositories by their full Git root, sharing the common directory for linked worktrees; names and remote URLs
  alone can merge unrelated clones. Directory lookup failure must not hide sessions or change their native status.
  Read changes from the session's actual worktree root. Parse Git porcelain with NUL delimiters and pass literal
  pathspecs so spaces, renames and unusual filenames retain their meaning. Fall back to plain porcelain for
  worktree listing when the remote Git rejects `-z`. Start a new draft to use another worktree.
  Run team integration scripts through `/bin/sh -c` inside the account's login environment. Exercise the real shell
  wrapper with sh, bash and zsh, including cleanup when a command's process group is interrupted.
  Verify the draft branch and commit at creation time. Keep the selected subdirectory for an in-place branch.
  Draw Git history from topologically ordered parent IDs. Invalidate pagination when refs or HEAD change, and keep
  loaded graph rows when opening and closing a commit diff.
  Verify the displayed branch and upstream before Git sync. Use fast-forward-only pull and an explicit push refspec.
- Share directory exclusions across SSH profiles with the same host, port, and username. Match at path boundaries, and
  retain the last known cwd when a native session summary omits it. Scope archives by tool connection and native session ID.
  Hiding a session must not stop it or invoke native archive/delete operations.
- Build filter choices from the unfiltered session snapshot plus saved rules, so hidden or missing directories can still
  be unblocked. Match both directory types the picker offers, including repository roots of linked worktrees.
  Keep blocked paths in a collapsed list; retain custom parent paths to cover future subdirectories.
- Test agent teams with real tools on scratch repositories. Members look for a way around whatever the prompt leaves open:
  a member without access to a teammate's files tried saved SSH hosts. Bring the material to the member and state the limit.
  Repeat all of the user's messages for every final check; a reused session judged only the first request.
  A compressed Claude session adds a summary that looks like a user message. Do not take it for the end of a reply.
  Give it full results too, not only titles. Handle every action in a reply, or report the ones Gate cannot carry out.
  Fold evidence in the group chat. Long check lists bury the conversation.
- Measure an idle page as well as opening it. A rotating ring inside a scrolling area made Chromium lay out and paint 60 times a
  second; even a composited pulse kept other browser processes busy. React also holds a Suspense fallback for 300 ms, so load
  a page that must open quickly ahead of time and mount it without Suspense. WebKit scrolls by whole pixels: give
  rows whole heights, and never correct from a scroll position whose event has not arrived. Apply heights learned outside the view
  in one step: many corrections under one pixel are visible trembling. Shorter content makes the browser scroll up by itself.
- Changing type or spacing in the group chat also changes `estimate` in `TeamMessageList.tsx`. Compare it with real heights for each
  message kind at 1440 and 390: 16px too little per row is enough to push the scroll position back while reading upwards.
- Do not make an inline grid or flex box the first thing in a list item. A screenshot from macOS matches the bullet's line
  being laid out inside it, which pushes its content away; no browser on Linux shows this. Position small marks absolutely with a fixed line height, as in `.team-at`.
- Give neighbouring React elements different keys. Two siblings keyed with the same task ID left the closed one on the page.
- Inside a form, Radix Select reports an empty value while the chosen option is not in the list yet. Ignore it, or a slow list drops the choice and can break the page.
- An init script in Playwright runs before `document.documentElement` exists. Wait for the root to set the text size, and assert the computed size.
