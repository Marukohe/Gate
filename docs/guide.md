# Use Gate

[Documentation](../README.md#documentation) · [中文](zh/guide.md)

## Servers and sessions

- **One entry per SSH server:** connections sharing an SSH host and port merge into one server heading. Each repository below it is a name with one box of sessions. Tool tags distinguish the sessions; linked Git worktrees share one repository group, and non-Git folders group by path.
- **Shared pinned shortcuts:** pin conversations from a session row, session details, or **Choose pinned sessions** in the **Servers** menu. All browsers on the same Gate share pins. Drag the bottom edge of the pinned list (or focus it and press arrow keys) to resize visible rows (2–20); double-click to reset.
- **Flexible sidebar layout:** open the **Servers** menu to show one server or fold them all, and use **⋯** on a server for its filters, settings, and tool updates. Buttons on a row appear under the pointer or keyboard focus; on touch screens each session keeps a **⋯** button to pin or archive it. A coloured dot marks sessions that need you, run, or failed; idle ones have an open grey ring. Each tool's tag has its own color. Fold servers or repositories independently and drag either sidebar edge to resize (double-click or arrow keys to reset). Collapse states and widths persist per browser.
- **Attention & quick filters:** filter the sidebar in place by **Running** or **Needs you** while keeping global counts visible. Teams count once each: under **Running** while they work, under **Needs you** while they have questions for you. Sessions of team members open from their team and are not listed separately. Click header counts to jump directly to a session or team, receive brief status notices for background sessions, and navigate with **Back** / **Next needs you** arrows. Explicit context compaction counts as busy without triggering completion alerts.
- **Background AI CLI update alerts:** account Gates periodically probe installed CLI versions locally while the main Gate caches upstream releases (with proxy fallback). Available updates show the **Update Gate** button in the sidebar header, and **Update available** with an orange dot on **⋯** at affected servers. Open **Update Gate**, or **Update AI tools** in the **⋯** menu, to inspect or upgrade Codex, Claude Code, Antigravity, OpenCode, Qoder CLI, and Pi. **Update Gate** upgrades them across servers from one place.
- **Directory rules & Gate archives:** tools sharing an SSH host, port, and username share directory exclusion rules (hiding a parent hides its subdirectories). Archive individual sessions per tool connection without touching native history.

## Conversations, models and usage

- **Hands-free auto-approval:** all six agents automatically approve tool, command, file, plan, and confirmation prompts so long-running tasks keep moving, while preserving interactive user questions (`requestUserInput`, `AskUserQuestion`) and Pi `select` menus for your input.
- **Rich native chat:** real-time streaming output, anchored upward history pagination, image attachments via button, drag-and-drop, or `Ctrl+V` / `⌘V` anywhere in the conversation (PNG/JPEG/WebP/GIF, up to 4 images, 5 MB each / 10 MB total), and clickable local Markdown file links like `src/main.ts:42`. Large inline PNG screenshots load as thumbnails. Click one to open the original.
- In supported Claude Code conversations, open **Side chat** on the right or type `/btw` to ask a question without interrupting the current turn. The side chat stays in this tab until you clear it or reload.
- If a tool needs a sign-in on that server, the new conversation says so before you send. **Sign in** opens the tool's own sign-in; your text stays and Gate never sends it for you.
  For Codex, wait for active conversations on that account to finish, then open the link and enter the
  device code. If new work starts during sign-in, try again when Codex is idle. After sign-in, send your
  message again.
- When choosing a working directory, click **New folder** to create one on the selected server. Click **Use folder** to select it.
- **Mermaid diagrams & Markdown tables:** fenced `mermaid` blocks render locally with zoom and **Source** toggle; fenced `markdown`/`md` tables preview with **Wrap**, **Source**, and original Markdown copy.
- **Fork or continue:** open session details from the header to **Fork** natively into a new session, or **Continue in new task** with an editable excerpt (opening request, up to 24k chars of recent messages, and one line per tool call) targeting any connected tool and folder.
- **Simple mode & themes:** enable **Settings → Simple mode** (shared across browsers on the Gate) to hide tool chatter and inline shell output while keeping status spinners and interactive prompts visible. In finished turns, short progress updates before the final reply fold into one expandable line (`N updates`) without shifting your reading position, and browser find can still reveal them. It also tidies up [team chats](teams.md). A session reopens in the last mode this browser saw. If the mode changes, Gate keeps your place or shows the nearest message when yours is hidden. Switch **Light**, **Dark**, or **System** theme in **Settings**.
- **Model, reasoning, speed & renaming:** pick models, supported reasoning efforts, and Codex inference speeds before a turn. Rename sessions from the title menu (native rename on Codex, Claude Code, Qoder CLI, and Pi; Gate display name with **Use original name** restore on ACP tools).
- **Inline `!shell` commands:** send `!pwd`, `!git status`, or any `!command` to run directly over SSH in the session working directory without starting a model turn (60s limit, up to 128k output chars, kept in browser tab memory).
- **Usage & account quotas:** the **Usage** button beside the reasoning menu (on a phone, in the menu with the model's name) shows remaining 7-day quota (or range across model groups for Antigravity), reset times, context occupancy, and cumulative session tokens.
  The signed-in [usage API](session-monitor.md#account-usage) also identifies Codex, Claude Code and Qoder accounts when the tool reports them. A missing account leaves usage separate for each connection.

## Files, Git and terminal

Toggle **Files**, **Git**, and **Terminal** independently in the resizable right sidebar — stacked on desktop, full-screen with a back button on mobile, and synchronized with Gate's theme.

- **SFTP File Sidebar:** starts in the session working directory without consuming model turns (up to 1,000 entries/dir, 10 MB file read, 1 MB read-only text preview) with syntax highlighting, line numbers, remembered **Wrap lines**, image previews, and downloads.
- **Global & in-file search:** press **Ctrl/⌘+K** (or click the magnifier) to search sessions across all Gates, `@` for file names/paths, or `#` for file contents (requires `rg` outside Git repos). Press **Ctrl/⌘+F** inside an open file to find matches.
- **Git panel & worktrees:** inspect **History** (current branch or **All branches** with commit graph and diffs), review staged/unstaged/untracked **Changes**, run **Pull** (fast-forward) or **Push**, and create or switch Git branches/worktrees directly from **New conversation** or the Git panel.
- **Markdown & isolated on-demand HTML preview:** `.md` and `.html` files toggle **Source / Preview** without re-reading. HTML previews natively over a dedicated cross-origin preview server (default `PORT + 1`, or `GATE_PREVIEW_ORIGIN` behind HTTPS proxies) that **starts on demand and stops automatically when idle**, confined to the file's directory with short-lived read-only grants — plus one-click **Open tab** and a **Static** script-free sandbox fallback.
- **Ghostty Web Terminal:** launches an interactive SSH shell on the owning server (including through Gateways) with 60-second reconnect persistence, mobile arrow keys, and **Terminal links** for opening/copying visible URLs and OSC 8 links.

## Scheduled prompts

Create recurring prompts from the calendar button beside the composer and manage them from the sidebar footer.

- **Flexible cadences:** interval (seconds, minutes, or hours) or daily/weekly wall-clock schedules in any IANA time zone.
- **Session-bound or fresh runs:** continue an existing conversation (skipping busy turns) or start a fresh session on each run from a new draft.
- **Live tracking:** a countdown to the next run, last-run status, a switch to pause or resume, and a menu to edit, delete or open the latest session.

## Todo list

Open **Todo list** from the conversation title menu when supported. Press Enter to queue a task or paste multiple lines at once. The owning Gate runs queued tasks sequentially and checks off each item when its native turn finishes cleanly; failed or uncertain turns pause until you review and remove that item.
