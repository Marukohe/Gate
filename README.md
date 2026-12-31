# Gate

[English](README.md) | [中文](README_CN.md)

Gate is a browser panel for monitoring and continuing **Codex**, **Claude Code**, **Google Antigravity CLI (`agy`)**, **OpenCode**, **Pi**, and **Qoder CLI** sessions across SSH servers. It includes an SFTP file browser, on-demand isolated HTML preview, Ghostty SSH terminal, Git history/worktree panel, quota tracking, scheduled prompts, and multi-Gate federation.

No task orchestrator, hook observer, transcript scanner, or per-message CLI wrapper: each tool owns its native sessions and history. Gate installs a self-contained copy of itself on each SSH account to run tools locally there, reached only through your SSH connection.

![Gate session monitor and conversation](assets/session-monitor.png)

## Contents

- [Get Started](#get-started)
- [Highlights](#highlights)
  - [Unified Multi-Server & Multi-Tool Monitor](#unified-multi-server--multi-tool-monitor)
  - [Multi-Gate Federation (Gateways)](#multi-gate-federation-gateways)
  - [Native Conversations, Controls & Quotas](#native-conversations-controls--quotas)
  - [Remote File Browser, Git & SSH Terminal](#remote-file-browser-git--ssh-terminal)
  - [Scheduled Prompts](#scheduled-prompts)
  - [Session Todo List](#session-todo-list)
  - [Agent Teams](#agent-teams)
- [How It Works](#how-it-works)
- [Security & Data Storage](#security--data-storage)
- [Development](#development)
- [License](#license)

---

## Get Started

### 1. Install and start Gate

No Node.js, Bun, or npm required — the installer automatically detects your OS and CPU (`x64` / `arm64`), verifies the SHA-256 checksum, installs a self-contained Gate with a private Bun runtime, and starts it immediately.

**macOS / Linux (install & start):**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell (install & start):**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

**Start Gate again:**

```bash
gate
```

**Custom port, host, or data directory:**

```bash
gate -p 7777 -h 127.0.0.1 -d ~/.gate
```

**Update Gate** (or open **Settings → Update Gate** in the sidebar):

```bash
gate update
```

> The first command installs and starts Gate, then prints the local URL (`http://localhost:3030`) and token file path (`~/.gate/token`). Re-running `gate` while an instance is already running prints the existing address instead of starting a second instance.

- **Web, peer & AI tool updates:** open **Settings → Update Gate**, or the download button that appears in the sidebar header when Gate or any connected AI CLI has a newer release, to check and install Gate updates, roll out updates to selected **Gateways**, or batch-update outdated **AI tools** across all servers with **Select all**, **Update selected**, per-version **Skip**, automatic post-update recheck, and busy-session guards. Account Gates on SSH servers follow this Gate's version automatically once active turns finish.

<details>
<summary>Alternative: install via npm / GitHub Packages (requires Node.js 20+)</summary>

Install from the latest [GitHub Release](https://github.com/Marukohe/Gate/releases/latest):

```bash
npm install -g https://github.com/Marukohe/Gate/releases/latest/download/gate.tgz
```

```bash
gate
```

Or install from [GitHub Packages](https://github.com/Marukohe/Gate/packages) (requires a classic PAT with `read:packages`):

```bash
npm login --scope=@marukohe --registry=https://npm.pkg.github.com --auth-type=legacy
```

```bash
npm install -g @marukohe/gate
```

```bash
gate
```

</details>

### 2. Sign in and add a server

Open `http://localhost:3030` and sign in with the token in `~/.gate/token` (or `GATE_TOKEN`). Click **+** at the bottom left to import a host from local `~/.ssh/config` (resolved via OpenSSH `ssh -G`, including `Include` files) or choose **Enter manually…**.

- On startup, Gate automatically deploys an account Gate for each saved SSH account and migrates its tool connections. The server entry shows **Setting up Gate…** until it answers (or displays any error).
- Gate imports an editable snapshot without modifying `~/.ssh/config`. `ProxyJump`, `ProxyCommand`, and certificate-based hosts cannot be imported directly; enter directly reachable servers manually. Passwords are always entered separately.
- Tool discovery checks the remote login `PATH` (falling back to interactive shell startup). Set an absolute executable path in server settings if a tool lives outside `PATH` or behind an alias.

### 3. Prepare coding tools on your SSH server(s)

Open **Edit server → AI tools** (or **Install AI tool** on an empty server) to check versions, connect existing CLIs, install missing tools, update them, or sign in through the embedded terminal (in Pi, run `/login` then `/quit`).

- A connected tool can still need a login. Choose **Sign in** beside the tool, then refresh **Usage** to see its limits.
- Account Gates run each tool's official installer as that SSH user, reuse existing CLIs, verify executables before switching paths, and keep previous installations on disk.
- You can close the dialog while an installation runs and reopen **AI tools** anytime to check progress.

For manual setup, Gate supports:

- **Codex CLI** (`0.171.0+`) — requires `codex app-server daemon` and SSH Unix socket forwarding.
- **[Antigravity CLI (`agy`)](https://antigravity.google/docs/ide/extensions/acp/)** (`1.5.16+`) — sign in with `agy acp --login` under the SSH account ([macOS keychain note](https://antigravity.google/docs/cli/troubleshooting/)).
- **[OpenCode CLI](https://opencode.ai/docs/cli/acp/)** (`1.1.51+` / `1.19.6+`) — configure a provider or run `opencode auth login` (local models can connect without provider login).
- **[Claude Code](https://code.claude.com/docs)** (`2.1.333+`, SDK `0.3.337`) — sign in with `claude auth login` (no ACP bridge or Node.js required).
- **[Qoder CLI](https://docs.qoder.com/cli)** (`1.1.107+`, SDK `1.0.61`) — sign in with `qodercli login`.
- **[Pi coding agent](https://docs.pi.dev/latest/quickstart)** (`1.7.0+`) — configure a model provider on the server (finish active work in the original Pi terminal before continuing in Gate).

---

## Highlights

### Unified Multi-Server & Multi-Tool Monitor

- **One entry per SSH server:** connections sharing an SSH host and port merge into one server heading. Each repository below it is a name with one box of sessions. Tool tags distinguish the sessions; linked Git worktrees share one repository group, and non-Git folders group by path.
- **Shared pinned shortcuts:** pin conversations from a session row, session details, or **Choose pinned sessions** in the **Servers** menu. All browsers on the same Gate share pins. Drag the bottom edge of the pinned list (or focus it and press arrow keys) to resize visible rows (2–20); double-click to reset.
- **Flexible sidebar layout:** open the **Servers** menu to show one server or fold them all, and use **⋯** on a server for its filters, settings, and tool updates. Buttons on a row appear under the pointer or keyboard focus; on touch screens each session keeps a **⋯** button to pin or archive it. A coloured dot marks sessions that need you, run, or failed; idle ones have an open grey ring. Each tool's tag has its own color. Fold servers or repositories independently and drag either sidebar edge to resize (double-click or arrow keys to reset). Collapse states and widths persist per browser.
- **Attention & quick filters:** filter the sidebar in place by **Running** or **Needs you** while keeping global counts visible. Teams count once each: under **Running** while they work, under **Needs you** while they have questions for you. Sessions of team members open from their team and are not listed separately. Click header counts to jump directly to a session or team, receive brief status notices for background sessions, and navigate with **Back** / **Next needs you** arrows. Explicit context compaction counts as busy without triggering browser or push completion alerts.
- **Background AI CLI update alerts:** account Gates periodically probe installed CLI versions locally while the main Gate caches upstream releases (with proxy fallback). Available updates show the **Update Gate** button in the sidebar header, and **Update available** with an orange dot on **⋯** at affected servers. Open **Update Gate**, or **Update AI tools** in the **⋯** menu, to inspect or upgrade Codex, Claude Code, Antigravity, OpenCode, Qoder CLI, and Pi. **Update Gate** upgrades them across servers from one place.
- **Directory rules & Gate archives:** tools sharing an SSH host, port, and username share directory exclusion rules (hiding a parent hides its subdirectories). Archive individual sessions per tool connection without touching native history.

### Multi-Gate Federation (Gateways)

Connect multiple Gate instances across isolated networks, offices, cloud VPCs, or home labs into one browser panel — without exposing SSH ports across networks or chaining jump hosts.

![Connected Gateways panel](assets/gateways.png)

- **One-step peer connection:** click **Gateways** in the sidebar footer → **Add Gate**, then enter a name, the peer Gate's HTTP(S) URL, and its access token. Rotate tokens or disconnect peers anytime.
- **Full remote routing:** remote servers appear directly in the sidebar with a source label. Conversations, live streaming events, interactive questions, SFTP file previews, Ghostty SSH terminals, and scheduled prompts all proxy seamlessly through the owning Gate.
- **Direct peering, zero loops:** each peer publishes only its own local servers, so bidirectional links never create duplicate entries or relay loops (**Add server** always saves SSH accounts on the Gate you signed in to).
- **Isolated & secure:** server-to-server requests authenticate with stored Bearer tokens — browser cookies are never forwarded and peer tokens are never exposed to the browser. Offline peers keep their last observed sessions visible as `Unknown` without affecting other Gates.

### Native Conversations, Controls & Quotas

- **Hands-free auto-approval:** all six agents automatically approve tool, command, file, plan, and confirmation prompts so long-running tasks keep moving, while preserving interactive user questions (`requestUserInput`, `AskUserQuestion`) and Pi `select` menus for your input.
- **Rich native chat:** real-time streaming output, anchored upward history pagination, image attachments via button, drag-and-drop, or `Ctrl+V` / `⌘V` anywhere in the conversation (PNG/JPEG/WebP/GIF, up to 4 images, 5 MB each / 10 MB total), and clickable local Markdown file links like `src/main.ts:42`. Large inline PNG screenshots load as thumbnails. Click one to open the original.
- In supported Claude Code conversations, open **Side chat** on the right or type `/btw` to ask a question without interrupting the current turn. The side chat stays in this tab until you clear it or reload.
- When choosing a working directory, click **New folder** to create one on the selected server. Click **Use folder** to select it.
- **Mermaid diagrams & Markdown tables:** fenced `mermaid` blocks render locally with zoom and **Source** toggle; fenced `markdown`/`md` tables preview with **Wrap**, **Source**, and original Markdown copy.
- **Fork or continue:** open session details from the header to **Fork** natively into a new session, or **Continue in new task** with an editable excerpt (opening request, up to 24k chars of recent messages, and one line per tool call) targeting any connected tool and folder.
- **Simple mode & themes:** enable **Settings → Simple mode** (shared across browsers on the Gate) to hide tool chatter and inline shell output while keeping status spinners and interactive prompts visible. In finished turns, short progress updates before the final reply fold into one expandable line (`N updates`) without shifting your reading position, and browser find can still reveal them. It also tidies up [team chats](#agent-teams). A session reopens in the last mode this browser saw. If the mode changes, Gate keeps your place or shows the nearest message when yours is hidden. Switch **Light**, **Dark**, or **System** theme in **Settings**.
- **Model, reasoning, speed & renaming:** pick models, supported reasoning efforts, and Codex inference speeds before a turn. Rename sessions from the title menu (native rename on Codex, Claude Code, Qoder CLI, and Pi; Gate display name with **Use original name** restore on ACP tools).
- **Inline `!shell` commands:** send `!pwd`, `!git status`, or any `!command` to run directly over SSH in the session working directory without starting a model turn (60s limit, up to 128k output chars, kept in browser tab memory).
- **Usage & account quotas:** the **Usage** button beside the reasoning menu (on a phone, in the menu with the model's name) shows remaining 7-day quota (or range across model groups for Antigravity), reset times, context occupancy, and cumulative session tokens.
  The signed-in [usage API](docs/session-monitor.md#account-usage) also identifies Codex, Claude Code and Qoder accounts when the tool reports them. A missing account leaves usage separate for each connection.

![Usage and account quotas popover](assets/usage-popover.png)

### Remote File Browser, Git & SSH Terminal

Toggle **Files**, **Git**, and **Terminal** independently in the resizable right sidebar — stacked on desktop, full-screen with a back button on mobile, and synchronized with Gate's theme.

![Dark mode workspace with SFTP file preview and Ghostty SSH terminal](assets/workspace-files-terminal.png)

- **SFTP File Sidebar:** starts in the session working directory without consuming model turns (up to 1,000 entries/dir, 10 MB file read, 1 MB read-only text preview) with syntax highlighting, line numbers, remembered **Wrap lines**, image previews, and downloads.
- **Global & in-file search:** press **Ctrl/⌘+K** (or click the magnifier) to search sessions across all Gates, `@` for file names/paths, or `#` for file contents (requires `rg` outside Git repos). Press **Ctrl/⌘+F** inside an open file to find matches.
- **Git panel & worktrees:** inspect **History** (current branch or **All branches** with commit graph and diffs), review staged/unstaged/untracked **Changes**, run **Pull** (fast-forward) or **Push**, and create or switch Git branches/worktrees directly from **New conversation** or the Git panel.
- **Markdown & isolated on-demand HTML preview:** `.md` and `.html` files toggle **Source / Preview** without re-reading. HTML previews natively over a dedicated cross-origin preview server (default `PORT + 1`, or `GATE_PREVIEW_ORIGIN` behind HTTPS proxies) that **starts on demand and stops automatically when idle**, confined to the file's directory with short-lived read-only grants — plus one-click **Open tab** and a **Static** script-free sandbox fallback.
- **Ghostty Web Terminal:** launches an interactive SSH shell on the owning server (including through Gateways) with 60-second reconnect persistence, mobile arrow keys, and **Terminal links** for opening/copying visible URLs and OSC 8 links.

### Scheduled Prompts

Create recurring prompts from the calendar button beside the composer and manage them from the sidebar footer.

![Scheduled prompts with a live countdown](assets/scheduled-prompts.png)

- **Flexible cadences:** interval (seconds, minutes, or hours) or daily/weekly wall-clock schedules in any IANA time zone.
- **Session-bound or fresh runs:** continue an existing conversation (skipping busy turns) or start a fresh session on each run from a new draft.
- **Live tracking:** a countdown to the next run, last-run status, a switch to pause or resume, and a menu to edit, delete or open the latest session.

### Session Todo List

Open **Todo list** from the conversation title menu when supported. Press Enter to queue a task or paste multiple lines at once. The owning Gate runs queued tasks sequentially and checks off each item when its native turn finishes cleanly; failed or uncertain turns pause until you review and remove that item.

---

### Agent Teams

Put several agents in one team and give it work in a single message. Press **+** next to **Teams** and describe the goal. **Suggest a team** asks a connected tool for a name, repositories and members. **Set up by hand** skips that. You review everything before the team is created, and the draft stays while you look at other pages.

Choose **Start a team** in a conversation to make it the lead. You can ask for suggestions for the other members without sharing the chat history. Once you confirm, the conversation keeps its context and opens from the team. The first team message waits for any work in progress. Existing schedules and todos keep running under their usual rules. The conversation returns to your list when it leaves the team.

[AI suggestions](docs/team-suggestions.md) run only on request and use quota on the selected connection. Gate sends the goal, visible repository names and paths, machine names, available tools, role presets and the roles and duties you keep. Claude Code or Codex runs in a temporary directory with tools disabled. Gate archives the suggestion session. You can cancel while you wait. If a suggestion fails, try again, ask another connected tool or continue by hand. **Suggest again** replaces only the members you have not changed. Changing repository selections uses no AI. A suggestion that takes over a minute counts as failed. Without a suitable tool, Gate matches repository names instead. If nothing matches, choose the working directory yourself.

- **Role presets & custom titles:** select a member to change the role, duty, tool, directory or model, both in a new team and in **Team settings**. A preset brings its own description, shown above **Duty**. Use Duty to add what is specific to this team, or leave it empty. Your text wins where the two conflict and stays when the role changes. A role you write yourself needs a duty. Unsaved changes to the settings stay until you save them or choose **Cancel**, also when you go back to the chat. Members keep one of four workflow roles (`lead`, `developer`, `reviewer`, `tester`) and can carry a preset or custom role title (up to 40 characters) such as **UX designer**, **Marketing**, **Technical writer**, **Researcher**, or **Release engineer**. Gate shares each member's role title and duty with the team and lets the lead propose hiring from presets (still asking for your approval before adding permanent members).
- **Group chat:** the lead states its understanding, splits the work, and starts right away. Assignments, questions between members, handoffs, reviews, doubts, and the final report appear as messages. Plan cards keep showing the real status, and each message links to the session behind it.
- **One result for follow-ups.** A member you address directly can add your request and images to an existing task. If the lead already reported while the member was replying, Gate updates that result after the checks without another alert. If the member already completed a separate read-only step for that task, the lead can attach it without sending another result. See [Team turns](docs/session-monitor.md#team-turns).
- **Team sessions.** Open member conversations from the team. They stay out of standalone lists, pins and search. The Lock Screen shows one row per active team. A conversation you brought into the team returns to your list when unassigned. [How Gate identifies team sessions](docs/session-monitor.md#team-sessions).
- **Team notifications.** With Apple push enabled, you can receive alerts when the lead needs a decision, a task needs your help, or a task finishes. The first two use your attention preference and the last uses your completion preference. Gate groups alerts by team and keeps individual member sessions quiet.
- **Shorter follow-ups.** Members receive your updates, messages addressed to them and up to five recent discussion messages from their task. Long notices from other tasks include a preview and a reference to the original. The lead can [append requirements](docs/session-monitor.md#team-turns) without repeating the assignment. Reviewers and final checkers still receive the full requirements.
- **Team handbook.** Open Handbook beside the chat or from team settings to search and edit entries. Use Edit as text to paste a whole handbook. The tab keeps unsaved edits separately for each team and asks before a reload or close discards them. If someone edits the same entry, you can compare your draft with the latest text. Among agents, only the lead can add, revise or remove agreements. Members can suggest changes. The lead can accept, reword or decline them on a later turn. No extra turns are started. Chat keeps the old and new wording. The lead has a 4,000-character limit. Longer handbooks stay intact and can be shortened in stages. See [handbook entries and updates](docs/session-monitor.md#team-handbook).
- **Simple mode in the chat:** press **Simple** at the top of the chat, or use the switch in **Settings**. You then see what was said to you, results, questions, failures and members who are stuck. The work between members becomes one line each, such as "Kai and Rae went 2 rounds on Refund API · Approved", and commands, paths and long logs fold away. Click a line or **Details** to read the original messages.
- **Tasks** opens the list of tasks: those waiting for your answer first, then the ones in progress and the finished ones by day. Search by title, number or member. Choosing a task limits the chat to it. The line above the messages shows how far it is, its steps, **Stop task** and the way back to everything. On a phone the other team buttons are in the **⋯** menu.
- **Members** opens the list of members with what each one is doing. It sits beside the chat in a wide window and slides over it on a phone. Click a row at the end of the chat that shows who is working to see that member's step, how far the task is, their latest remark and a button to pause or resume them. To inspect a full conversation, use **Open session** on a message in full mode or on a group alert when a member asks a question inside its session.
- **Any mix of machines and tools:** members work on their own server. Each has one lasting native session for conversations and work, so it remembers earlier tasks. When a Claude Code or Codex team session grows past ~150k context tokens, Gate runs the tool's built-in compaction between independent tasks while the member is idle (keeping the same session and re-sending the team handbook and current task on the next turn; if you send a message during compaction, Claude Code interrupts compaction right away while Codex lets its brief compaction finish without interrupting and answers you first). Use **New session** in that member's editor under **Team settings** to start a fresh session when they are idle. Gate collects changes on a `team/…` branch in a separate worktree inside a hidden `.gate-worktrees` folder next to your checkout (leaving existing tasks at their original paths). You decide when to merge that branch into your own.
- Gate warns if your checkout changes while a member works. It skips the warning when the branch and `git status` output stay the same and the HEAD reflog confirms only fast-forward merges or merges of this team's task branches that passed their final check. Direct commits, resets, rebases, other merges and changed files still show the warning. This includes further edits, during a merge, to files you had not committed yet.
- **Checked results:** another member reviews each change. Normally someone who did not build it then checks the result against your original words on each affected machine. The report lists what was not verified. Questions and research that change no files get no branch and no final check.
- **Small changes.** For a single, easily reversed change such as rounding a label, the reviewer can also do the final check. Gate waits for follow-up steps such as packaging. It requires a separate check if the integrated files differ, the request changes after review starts, another file assignment is added, or the reviewer asks for one. [Eligibility and examples](docs/session-monitor.md#small-changes).
- Gate prefers someone uninvolved for each machine’s final check. For automatic reviews and final checks, it chooses an idle member with nothing queued, or the shortest queue if everyone is busy. A waiting check can move once to an eligible idle member. Gate announces the change in chat. Gate chooses again after a revision unless the reviewer was named explicitly. A final check stays on the machine where the work was done, even if its checker changes connections. Checks already starting stay assigned. If you accept a result without a final check, the report lists why it was skipped.
- Start a message with **one `@name`** to ask that member a question or give them work. They can answer directly or queue their own assignment in the selected task, even if it was finished. The same review and integration rules apply. The lead reports the result.
- Gate compresses large team responses. The browser loads the plan without duplicate assignment details and keeps full results in chat. After opening a team, the browser requests only changes, including edits to earlier messages. If Gate restarts, the browser refreshes the loaded history automatically.
- The **lead** coordinates plain messages and work addressed to several members or `@all`. Type `@` or select a name or avatar in the group to address a member. Questions for you are marked **Needs you** and stay pinned in a collapsible panel above the composer across all tasks—even after dozens of newer messages—so you can switch between open questions, jump to their context in chat, and answer in place. You can pause the team or one member, stop a task, or select a task to add to it.
- **Quick replies & live queue status:** members can work in parallel without a team-wide limit. Each member handles one turn at a time. Your messages and answers go ahead of automatic turns in that member's queue without interrupting work in progress. If the member is busy, paused, offline, or their session is in use, the group immediately shows why and how many messages are ahead.
- **Images:** use the paperclip, paste, or drag an image into a team message or question answer. Each message can carry up to four PNG, JPEG, WebP, or GIF images, up to 5 MB each and 10 MB total. Addressed members receive the images, and Gate brings unseen task images to members when they continue work, take over an assignment, or do a final check. Tools without image support get a text note, and Gate tells the group.
- **Team backlog:** any member can note an unrelated problem noticed along the way with a `later` action instead of losing it in a summary. Entries stay quiet without waking anyone or counting as **Needs you**, deduplicate open titles per team, and appear to the lead on new requests and reports so done or duplicate entries can be closed. Only you decide what happens to an entry. The list button at the top of the team shows how many are open. Open an entry for its details. **Start** creates a task for the lead and links to it; **Dismiss** removes the entry and offers **Undo** until you close the list. The button is hidden when the connected Gate has no backlog.

Removing a member cancels their queued turns. The lead can reassign unfinished work or remove it from the plan.
Cross-machine reviews wait for the author's server to reconnect if its connection drops.

Independent Git assignments can run together. Each member reuses a worktree and gets a fresh branch per assignment.
When the lead updates an unfinished assignment for the same member, they continue in its existing branch.
Gate integrates reviewed changes into the task worktree before dependents and any separate final checks start.
A conflict goes back to the author for resolution and another review. Work outside Git runs one member at a time.

**Automatic cleanup.** Once a task has been complete for an hour, Gate checks its worktrees every ten minutes.
It skips stopped tasks and waits for pending turns, merges and questions to settle. Gate removes a recorded worktree
only when its path and branch still match, it has no uncommitted or untracked files, no merge or rebase is in progress,
no known session is active there, and its commit is on a local branch outside `team/` and `team-work/`.
If archives or directory filters hide session activity, Gate keeps worktrees that might still be in use.
Asking about a stopped task leaves it stopped. New work must finish before the one-hour wait begins again.
**Git-ignored files, including dependencies and build output, are removed with the directory.** Keep anything you
need elsewhere. Gate reports the count in chat, removes `.gate-worktrees` once empty, and keeps the branches and commits.
When you add work to the task, Gate restores the task directory from its branch and recreates member directories as needed.

**When work stalls.** The lead handles confirmed member failures, missing reviewers, paused integrations and disagreements first. After three rejected reviews, the lead can revise, reassign or drop the item, or accept another member's change with a reason. The report flags that exception. The lead cannot accept their own work or waive a failed final check.

Gate asks you if the lead gets stuck, the same item is rejected again after three lead decisions, or the final check fails six times. Gate also asks about uncertain sends, doubts raised by the lead, permanent hires and each additional 40 turns. Members can still ask you directly. The lead asks when authorization or a change to your requirements is needed, or when they cannot decide.

If Gate cannot confirm that a final check started, **Let the lead decide** asks the lead to investigate.
Gate waits for **Try again** before retrying the same check. Only **Accept the result** on the question lets the
team finish without a passing check. Sending a group message leaves that decision open.

If another machine rejects the result or more changes come in while a check is starting, Gate waits for
confirmation and then interrupts the outdated check. If the connection drops or Gate restarts before
confirmation, Gate asks you what to do. The question stays open until you answer. While waiting, the lead
can assign fixes, but Gate cannot start another round of checks or finish the task. **Try again** checks
the latest work on all involved machines.

Members are told to ask before publishing, pushing, merging, or deleting data, and to stay on their own machine. Gate cannot block those commands inside a tool, so give a team only the access you would give an agent working on its own.

## How It Works

When you add an SSH server, Gate installs a self-contained copy of itself on that account — the **account Gate** — and runs your AI tools locally next to their native sessions. Your main Gate reaches it solely through SSH Unix-socket forwarding; no new network ports are opened on the remote host.

- **Zero remote prerequisites:** Gate uploads the matching standalone build (Linux or macOS, `x64` or `arm64`), verifies its SHA-256 checksum, and starts it under `~/.gate/account-v1` (as a detached process on Linux or a desktop-session LaunchAgent on macOS for keychain access). Offline main Gates reuse release `.tar.gz` + `.json` assets placed in `~/.gate/cache/standalone/<version>/`.
- **Automatic version alignment:** account Gates follow your main Gate's version once no conversation on that server is running or waiting, and restart automatically if stopped.
- **One per user and machine:** saved profiles sharing host, port, and username share one account Gate, automatically adopting existing connection IDs, rules, pins, archives, display names, schedules, and todos.

Protocol details stay isolated inside `server/src/agents/`; SSH access, file browsing, repository grouping, and the UI remain tool-agnostic. See [adding an adapter](docs/session-monitor.md#adding-an-adapter).

| Tool | Connection on the account Gate | Native Session Behavior |
| --- | --- | --- |
| **Codex** | Shared native `codex app-server` daemon | Shares live terminal sessions, mid-turn steering, native rename, fork, auto-approved command/file/permission requests, interactive questions, and native usage/rate limits. Closing Gate leaves Codex running. |
| **Antigravity (`agy`)** | Persistent `agy acp --dangerously-skip-permissions` stdio process | Lists/loads native conversations, auto-approves tool permissions, tracks ACP session usage + CLI `/usage` model-group quotas, and supports Gate display renaming. |
| **OpenCode** | Persistent `opencode acp` stdio process | Lists/loads native conversations, streams turns, auto-approves tool permissions, supports cancellation, models, and session usage reported by OpenCode. |
| **Claude Code** | Official Claude Agent SDK with installed `claude` CLI | Lists/loads saved conversations, auto-approves tool and plan requests once per call (no saved local rules), keeps `AskUserQuestion` interactive, preserves per-session model/effort, supports images, native rename, fork, and plan usage. |
| **Qoder CLI** | Official Qoder Agent SDK with installed `qodercli` | Lists/loads conversations, auto-approves tool requests once per call while keeping `AskUserQuestion` interactive, supports fork/rename, models, plan credits, and live context occupancy. |
| **Pi** | Persistent `pi --mode rpc` process per opened session | Discovers saved sessions via Pi SDK, streams replies/tool output, supports mid-turn steering, stop, native rename, fork, auto-confirmed `confirm` prompts, and interactive `select` dialogs. |

> **Saved sessions:** `Saved` represents stored history. Live status tracks Gate-started turns, and each turn must finish or be stopped before sending another message. Finish work in the original terminal before continuing a saved session in Gate. `agy 1.5.16` accepts image input but omits images when replaying history after reconnecting.

---

## Security & Data Storage

- **Authentication:** every HTTP API and WebSocket upgrade requires the instance access token. Browser sign-in uses a 30-day `HttpOnly` cookie and prompts **Sign in again** if access expires in an open tab.
- **Networking:** use HTTPS for browser and inter-Gate traffic outside trusted local networks. Reverse proxies must preserve the `Host` header and forward WebSocket upgrades.
- **Account Gates (`~/.gate/account-v1` on each server):** store that account's tool connections, display preferences, schedules, and todos; listen only on a user-private Unix socket (`0600`) reached over SSH.
- **Local state (`~/.gate/gate.db`):** stores SSH connection settings, peer Gateway addresses/tokens, directory filters, Gate archives, scheduled prompts, and display names. Native tools remain the sole source of conversation history. See [session behavior](docs/session-monitor.md) for architecture details.

---

## Development

Source development uses **Bun 1.4.5** for the Gate server (with Node.js 20+ compatibility verified in CI).

**Install dependencies & run dev servers** (client `:5173`, Bun server `:3030`):

```bash
npm install
```

```bash
npm run dev
```

**Lint, typecheck & build:**

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm run build
```

**Run unit & regression tests:**

```bash
npm test
```

```bash
npm run test:bun --workspace=server
```

```bash
npm run test:client
```

```bash
npx playwright install chromium webkit
```

```bash
npm run test:core
```

```bash
npm run test:ui
```

**Run full verification pipeline:**

```bash
npm run verify
```

Each core regression test starts an isolated Gate with an in-memory database and simulated Codex RPC peer. Add focused cases under `tools/regression/` for changes spanning UI and API:

```bash
npm run test:core -- --project=chromium -g "auto-approves"
```

```bash
npx playwright show-trace <path-to-trace.zip>
```

**Build and verify a local standalone Bun archive:**

```bash
npm ci && npm run build
```

```bash
python3 packaging/build.py dist/standalone
```

```bash
python3 packaging/check.py dist/standalone/gate-bun-linux-x64.tar.gz
```

A source checkout deploys account Gates from `dist/standalone` (or `GATE_STANDALONE_DIR`). Add extra server platforms with `--targets`:

```bash
python3 packaging/build.py dist/standalone --targets linux-arm64,darwin-arm64,darwin-x64
```

Set `GATE_RELEASE_BASE` to a local HTTP server serving `dist/standalone` when testing unpublished installers or updates.

Stack: React, TypeScript, Vite, Tailwind, Ghostty Web (client) · Bun / Node.js, Express, `ssh2`, `ws`, SQLite (server).  
Read [AGENTS.md](AGENTS.md) and [LESSONS.md](LESSONS.md) before making changes.

## License

Licensed under the [Apache License 2.0](LICENSE).
