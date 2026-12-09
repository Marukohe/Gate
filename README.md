# Gate

[English](README.md) | [中文](README_CN.md)

Gate is a browser panel for monitoring and continuing **Codex**, **Claude Code**, **Google Antigravity CLI (`agy`)**, **OpenCode**, **Pi**, and **Qoder CLI** sessions across SSH servers. It includes an SFTP file viewer, Ghostty SSH terminal, quota tracking, scheduled prompts, and multi-Gate federation.

No task orchestrator, hook observer, transcript scanner, or per-message CLI process: each tool owns its native sessions and history. Gate installs a small copy of itself on each SSH account to talk to the tools there, reached only through your SSH connection.

![Gate session monitor and conversation](assets/session-monitor.png)

## Contents

- [Highlights](#highlights)
  - [Unified Multi-Server & Multi-Tool Monitor](#unified-multi-server--multi-tool-monitor)
  - [Multi-Gate Federation (Gateways)](#multi-gate-federation-gateways)
  - [Native Conversations, Controls & Quotas](#native-conversations-controls--quotas)
  - [Remote File Browser & Integrated SSH Terminal](#remote-file-browser--integrated-ssh-terminal)
  - [Scheduled Prompts](#scheduled-prompts)
  - [Session Todo List](#session-todo-list)
- [How It Works](#how-it-works)
- [Get Started](#get-started)
- [Security & Data Storage](#security--data-storage)
- [Development](#development)

## Highlights

### Unified Multi-Server & Multi-Tool Monitor
- **One entry per SSH server.** Connections sharing an SSH host and port merge into a single server group. Tool tags distinguish sessions within each repository card. Linked worktrees share their repository group. Non-Git folders group by path.
- **Pinned shortcuts:** pin conversations from **Pinned**, a session row, or conversation details. All browsers connected to the same Gate share pins. On first use after upgrading, each browser adds its existing pins without restoring sessions already unpinned on Gate. Drag the bottom edge of the pinned list (or focus it and use the arrow keys) to show more or fewer rows; double-click it to reset.
- **Sidebar layout:** fold individual servers or repositories and drag either sidebar edge to resize. Double-click or use arrow keys to reset. Widths and collapse states persist in the browser.
- **Attention & quick filters:** filter the sidebar in place by **Running** or **Needs you** while keeping global counts visible. Both counts include the open session. A Codex session that asks an asynchronous question can appear in both until the next user message. In the conversation header, click **Running** or **Needs you** to jump between sessions, receive brief notices when another session waits or errors, and navigate with **Back** / **Next needs you** arrows.
- **Directory rules & Gate archives:** tools with the same SSH host, port, and username share directory rules across connection profiles. Hiding a directory also hides its subdirectories. Archive individual sessions per tool connection in Gate.

### Multi-Gate Federation (Gateways)
Connect multiple Gate instances across isolated networks, offices, cloud VPCs, or home labs into a single browser panel — without exposing SSH ports across networks or chaining jump hosts.

![Connected Gateways panel](assets/gateways.png)

- **One-step peer connection:** click **Gateways** in the sidebar footer, choose **Add Gate**, and enter a name, the peer Gate's HTTP(S) URL, and its access token. Reopen **Gateways** anytime to rotate a token or disconnect a peer.
- **Full remote routing:** remote servers appear directly in your sidebar with a source label (keeping private addresses from different Gates distinct). Conversations, live streaming events, approvals, SFTP file previews, Ghostty SSH terminals, and scheduled prompts all proxy seamlessly through the owning Gate.
- **Direct peering, zero loops:** each peer only publishes its own local servers, so connecting two Gates bidirectionally still produces one copy of each server without relay loops. Connect each remote Gate directly to aggregate its servers (**Add server** always adds SSH accounts to the Gate you signed in to).
- **Isolated & secure:** server-to-server requests authenticate with Bearer tokens stored on the server — browser cookies are never forwarded to peers and stored tokens are never exposed to the browser. If a peer goes offline, its last observed sessions stay visible as `Unknown` while all other Gates continue updating normally.

### Native Conversations, Controls & Quotas
- **Rich native chat:** stream responses and tool output, auto-load earlier history upward while staying anchored, attach images via button, drag-and-drop, or `Ctrl+V` / `⌘V` anywhere in the conversation (PNG/JPEG/WebP/GIF, up to 4 images, 5 MB each / 10 MB total; text optional), and click local Markdown file links such as `src/main.ts:42` to inspect remote files.
- **Theme.** Choose **Settings → Theme → System** to follow device appearance automatically. Use **Light** or **Dark** for a fixed theme.
- **Mermaid diagrams.** Fenced `mermaid` blocks render locally in assistant replies and Markdown file previews. Click a diagram to enlarge it or choose **Source** to view the code. Invalid diagrams fall back to source.
- **Markdown tables.** Gate previews tables inside `markdown` and `md` code blocks. Choose **Wrap** to fit wide tables, **Source** to inspect the text, or **Copy code** to copy the original Markdown.
- **Fork or continue.** Open the session details from the chat title. **Fork** copies the native conversation into a new session with Codex, Claude Code, Antigravity, OpenCode, Qoder CLI or Pi. **Continue in new task** prefills a new draft with an editable excerpt of the conversation. The excerpt contains the opening request, recent messages up to 24k characters, and one line per tool call. Pick any connected tool and folder before sending.
- **Simple mode.** Open **Settings** in the sidebar and enable **Simple mode** to hide tool output and inline shell commands. Claude Code summaries are collapsed under **Context compacted** in the full view and hidden in simple mode. Gate looks back a few pages when the recent history has little visible dialogue. A spinner shows when the AI is working. Gate saves this setting for all conversations and browsers on the instance.
- **Model, reasoning & renaming.** Switch models and supported reasoning efforts from each tool's native catalog before a new turn. ACP tools switch the model as soon as it is chosen, then offer that model's native efforts. When the Codex model offers faster inference, choose a speed in the Reasoning menu. The menu shows the model’s usage trade-offs. Rename conversations from the title menu. Codex and Pi save native titles. Antigravity, OpenCode, and Claude Code save a display name in Gate with **Use original name** to restore it.
- **Inline `!shell` commands:** send `!pwd`, `!git status`, or any `!command` to run directly over SSH in the session's working directory without triggering a model turn (fresh non-interactive shell, 60-second limit, up to 128,000 output chars, kept in tab memory only; remove image attachments first).
- **New conversation drafts:** click **+** beside any server to choose a connected tool and browse remote folders over SSH before sending your first message.
- **Sending messages.** Your message appears immediately, including any attached images. If the request fails before Gate sees the message in the conversation, Gate restores the draft. Check the conversation before retrying a timed-out request.
- **Usage & account quotas:** the **Usage** pill beside the reasoning picker shows your remaining seven-day quota when reported (including the range across model groups for Antigravity). Open it to inspect all quota windows, reset times, latest context size, and cumulative session token counts. Claude Code reads the signed-in account’s five-hour, weekly, and available per-model limits through the native Claude CLI.

![Usage and account quotas popover](assets/usage-popover.png)

### Remote File Browser & Integrated SSH Terminal
Open **Files** and **Terminal** independently in the resizable right sidebar — stacked together on desktop, full-screen with a back arrow on mobile, and synchronized with Gate's light and dark themes.

![Dark mode workspace with SFTP file preview and Ghostty SSH terminal](assets/workspace-files-terminal.png)

- **SFTP File Sidebar:** starts in the session's native working directory and reads through the existing SSH connection without model turns (up to 1,000 entries per directory, 10 MB per file, 1 MB read-only text preview). Source previews have syntax highlighting and line numbers in the sidebar and in new tabs. The sidebar remembers **Wrap lines**, and new tabs follow the system color scheme. Large files and unknown formats use plain text. The sidebar also offers inline image previews and file downloads.
- **Search:** click the magnifier to the left of **Open files** or press **Ctrl/⌘+K**. Search visible sessions across connected servers and Gateways by default, prefix with `@` for file names and paths, or `#` for file contents. File searches use the current session's Git worktree or working directory. Choose a text match to open its source at that line. Outside Git repositories, workspace search requires `rg` on the session server.
- **Find in the open file:** press **Ctrl/⌘+F** while focused in the file pane. Use Enter and Shift+Enter to jump between highlighted matches.
- **Start on a branch.** In **New conversation**, select a Git folder and click its branch name. **New branch** switches the current working tree, affecting every session using that directory. **New worktree** creates a branch in a separate folder and selects it for the draft. You can also choose an existing worktree. Both actions start at the current commit and preserve the draft.
- **Git panel:** the branch icon in a conversation opens **History**. Select **Changes** to see the session worktree's staged, unstaged, and untracked changes and their diffs. **Pull** fast-forwards from the current branch's upstream, and **Push** sends that branch to its upstream. List linked worktrees, create one with a new branch from the current HEAD, or start a conversation draft in a worktree's directory.
- **Git history:** **History** opens on the current branch, including merged commits. Choose **All branches** to include other local branches, remote-tracking branches, and tags. The blue lane follows HEAD and its first parents. Load older commits or select a commit to see its diff. Merge diffs are relative to the first parent.
- **Markdown & HTML preview:** `.md` and `.html` files offer **Source / Preview** without rereading. Markdown shares the chat renderer with file-relative assets; HTML previews natively via a dedicated cross-origin preview port (default `PORT + 1`, or `GATE_PREVIEW_ORIGIN` behind HTTPS proxies) confined to the HTML file's directory, with one-click **Open tab** and a **Static** script-free sandbox fallback.
- **Ghostty Web Terminal:** launches an interactive SSH shell on the owning server, including through Gateways. On mobile, tap the arrows above the terminal output. Use **Terminal links** to open or copy visible URLs and recent OSC 8 links. Gate can resume the same shell within 60 seconds of a dropped browser connection. Use `exit` or **End terminal** to close it.

### Scheduled Prompts
Create recurring prompts with the calendar beside the message input when the owning Gate supports scheduling in that view.
Manage schedules from the calendar in the sidebar footer.

![Scheduled prompts with live countdown progress](assets/scheduled-prompts.png)

- **Flexible cadences:** run on an **interval** (seconds, minutes, or hours) or on a **daily / weekly** wall-clock schedule in your chosen time zone.
- **Session-bound or fresh runs:** scheduling from an existing conversation continues that session's context and skips busy turns; scheduling from a new draft creates a fresh session on every run.
- **Live management:** monitor countdown progress bars and last-run status, pause/resume/edit schedules, or jump directly to the target or most recent session.

### Session Todo List

When the conversation supports **Todo list**, open it from the title menu. Press Enter to add a task, or paste one
task per line to add several together. The owning Gate runs them in order and checks off each task when its turn
finishes normally. If a turn fails or its outcome is unclear, review the conversation and remove that task to continue.

## How It Works

When you add an SSH server, Gate installs a small copy of itself on that account — the **account Gate** — and runs your AI tools there, next to their native sessions. The Gate you open in the browser reaches it through the SSH connection; nothing new listens on the network.

- **Nothing to preinstall.** Gate uploads its own self-contained build for the server's platform (Linux or macOS, x64 or arm64) and verifies its checksum. The server needs neither Node.js nor internet access for this step. Your Gate downloads that build from the matching release once (through `HTTPS_PROXY` when set); without network access, place the `.tar.gz` and `.json` release assets for that platform in `~/.gate/cache/standalone/<version>/` on your Gate's machine. On macOS the account Gate runs in the signed-in desktop session so tools can use the login keychain.
- **Always the same version.** The account Gate follows your Gate's version and waits until no conversation on that server is running or waiting before it switches. It restarts on its own if it stops.
- **One per user and machine.** Saved profiles for the same host, port and username share one account Gate. Other platforms (for example riscv64) show an error on the server entry.
- **Existing setups move over automatically.** Connections keep their IDs, so drafts, pins, archives, directory rules, display names, schedules and todos carry over. Schedules and todos then run on the account Gate.

Protocol details live inside tool adapters under `server/src/agents/`; SSH access, file browsing, repository grouping, and the UI stay tool-agnostic. See [adding an adapter](docs/session-monitor.md#adding-an-adapter).

| Tool | Connection on the account Gate | Native Session Behavior |
| --- | --- | --- |
| **Codex** | Shared native `codex app-server` daemon | Shares live terminal sessions, supports mid-turn steering, native rename, interactive approvals/questions, and native usage/rate limits. Closing Gate leaves Codex running. |
| **Antigravity (`agy`)** | Persistent `agy acp --dangerously-skip-permissions` stdio process | Lists/loads native conversations, auto-approves tool permissions, tracks ACP session usage + CLI `/usage` model-group quotas, and supports Gate display renaming. Live state covers work started through Gate; disconnecting may interrupt that work without affecting other terminal processes. |
| **OpenCode** | Persistent `opencode acp` stdio process | Lists and loads native conversations, starts and streams turns, supports native permission choices and cancellation, and shows models and usage reported by OpenCode. Live state covers turns started through Gate. |
| **Claude Code** | Official Claude Agent SDK with the installed `claude` CLI | Lists saved conversations, loads native history, starts and continues sessions with one-time automatic tool permission (plan approval still asks), questions, cancellation, model and effort selection that stays with the conversation, image input, native rename, fork and plan usage. One native process serves a conversation between turns. Live state covers turns started through Gate. |
| **Qoder CLI** | Official Qoder Agent SDK with the installed `qodercli` | Lists conversations with their folders, loads history, creates, continues, forks and renames sessions, shows Qoder's native permission choices and models, plan credits, and context use while a conversation is open. Sending a prompt requires a Qoder account with access to inference. |
| **Pi** | Persistent `pi --mode rpc` process for each opened session | Discovers the account's saved sessions through the Pi SDK. Continue the active history, stream replies and tool output, steer or stop Gate-started turns, rename natively, and resolve confirm/select dialogs. |

> **Saved sessions:** `Saved` represents stored history. Live status tracks Gate-started turns, and each turn must finish or be stopped before sending another message. Continue a saved session after work in the original terminal finishes. `agy 1.5.16` accepts image input but omits images when replaying history after reconnecting.

## Get Started

### 1. Install and start Gate

No Node.js, Bun, or npm required — the installer automatically detects your OS and CPU (`x64` / `arm64`), verifies the SHA-256 checksum, installs a self-contained Gate with a private Bun runtime, and starts it right away.

| Task | Command / Action |
| --- | --- |
| **macOS / Linux (first run)** | `curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh \| sh` |
| **Windows PowerShell (first run)** | `irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 \| iex` |
| **Start again** | `gate` |
| **Custom port / host / data dir** | `gate -p 7777` (also `-h 127.0.0.1`, `-d /custom/path`) |
| **Update Gate** | `gate update`, or click **Update Gate** in the browser |

The first command installs and starts Gate, then prints the local URL (`http://localhost:3030`) and token path (`~/.gate/token`). Re-running `gate` while an instance is already running prints the existing address instead of launching a second instance.

- **Web & peer updates:** open the sidebar and click **Update Gate** (on mobile, tap the download arrow in the left sidebar) to see the installed version, check for a release, and install it from the browser. Under **Gateways**, select peers and click **Check selected** (or **Check gateways** to check all). Click **Update selected** once an update is available to roll out updates with per-peer progress. Account Gates on your SSH servers follow this Gate's version automatically. Gate switches versions on the same address after open terminals and active Gate-owned turns finish, keeping unsent browser drafts across reconnects. Running `gate update` while Gate is active triggers the same graceful update automatically.

<details>
<summary>Alternative: install via npm / GitHub Packages (requires Node.js 20+)</summary>

Install from the latest [GitHub Release](https://github.com/Marukohe/Gate/releases/latest):

```bash
npm install -g https://github.com/Marukohe/Gate/releases/latest/download/gate.tgz
gate
```

Or install from [GitHub Packages](https://github.com/Marukohe/Gate/packages) (requires a classic PAT with `read:packages`):

```bash
npm login --scope=@marukohe --registry=https://npm.pkg.github.com --auth-type=legacy
npm install -g @marukohe/gate
gate
```

</details>

### 2. Sign in and add a server

Open `http://localhost:3030` and sign in with the token in `~/.gate/token` (or `GATE_TOKEN`). Click the **+** at the bottom left to import a host from local `~/.ssh/config` (resolved via OpenSSH `ssh -G`, including `Include` files) or choose **Enter manually…**.

- On startup, Gate sets up an account Gate for each saved SSH account and moves its tool connections there. The server entry shows **Setting up Gate…** until it answers, or the reason it could not.
- Gate saves an editable copy without modifying `~/.ssh/config`. `ProxyJump`, `ProxyCommand`, and certificate-based hosts cannot be imported directly; enter a directly reachable server manually. Passwords are always entered separately.
- Tool discovery checks the remote login PATH (and interactive startup as fallback). Set an absolute executable path in server settings if a tool lives outside PATH or behind an alias.

### 3. Prepare coding tools on your SSH server(s)

Open **Edit server → AI tools** to check versions, connect an existing CLI, install a missing tool, update it or sign in. Empty servers also show **Install AI tool**. The new conversation menu groups SSH profiles for the same host, port and username under one **AI tools…** entry. Each tool uses its own saved connection. Tools show **Install**, **Sign in** or **Connect** based on the detected installation and login status. OpenCode also offers **Connect** for local models without a provider login. Gate keeps the draft and folder while setup runs, then selects the connected tool. Use **Sign in** to complete the tool’s own login in the embedded terminal. In Pi, enter `/login` and then `/quit`.

The account Gate runs the tool’s official installer as that SSH user. The installer chooses its default location and may update your shell profile. Gate reuses existing tools and checks the executable after installation. Updating a shared installation also updates the CLI you use in the terminal. Installing a tool needs network access, curl, tar and the installer’s shell on the server. For Pi, Gate can fetch a checksum-verified Node.js runtime if needed.

You can close the dialog during installation. Open **AI tools** again to check progress or retry. Gate switches paths after verifying the new executable and checking for active work. The previous installation stays on disk. For manual setup, use the following commands and requirements.

- **Codex CLI** with `codex app-server daemon` support (tested with `0.171.0`). The SSH server must allow Unix socket forwarding; no public Codex port is needed.
- **[Antigravity CLI with ACP](https://antigravity.google/docs/ide/extensions/acp/)** (tested with `agy 1.5.16`). Run `agy acp --login` under the same SSH account. On macOS, if ACP asks you to sign in after a successful local login, [check whether SSH can access the login keychain](https://antigravity.google/docs/cli/troubleshooting/).
- **[OpenCode CLI with ACP session list and load](https://opencode.ai/docs/cli/acp/)** (tested with `1.1.51` and `1.19.6`). Configure a provider or run `opencode auth login` on the server.
- **[Qoder CLI](https://docs.qoder.com/cli)** (tested with `1.1.107` and Qoder Agent SDK `1.0.61`). Sign in with `qodercli login` on the SSH account.
- **[Claude Code](https://code.claude.com/docs)** (tested with `2.1.333` and Claude Agent SDK `0.3.337`). Run `claude auth login` on the SSH account. No ACP bridge or Node.js is needed.
- **[Pi coding agent](https://docs.pi.dev/latest/quickstart)** (tested with `1.7.0`). Configure a model provider on the SSH server. Finish work in the original Pi terminal before continuing its session in Gate.

## Security & Data Storage

- **Authentication:** every HTTP API and WebSocket upgrade requires the instance access token. Browser sign-in uses a 30-day `HttpOnly` cookie and prompts with **Sign in again** if access expires in an open tab. Use **Sign out** to clear the session.
- **Networking:** use HTTPS for browser and inter-Gate access outside trusted local networks. Reverse proxies should preserve the `Host` header and forward WebSocket upgrades.
- **Account Gates (`~/.gate/account-v1` on each server):** hold that account's tool connections, display preferences, schedules and todos. They listen only on a user-private Unix socket reached over your SSH connection.
- **Local state (`~/.gate/gate.db`):** stores SSH connection settings, peer Gateway addresses/tokens, directory filters, Gate archives, scheduled prompts, and display names. Conversation history remains solely in the native tools. See [session behavior](docs/session-monitor.md) for architecture details.

## Development

Source development uses **Bun 1.4.5** for the Gate server (with Node.js 20+ compatibility verified in CI).

```bash
npm install
npm run dev                             # client :5173, Bun server :3030
npm run build
npm run test:bun --workspace=server     # server suite on Bun 1.4.5
npm test                               # fast server suite on Node
npm run lint --workspace=client
npx playwright install chromium webkit
npm run test:core                       # after build, Chromium and WebKit
bun tools/browser-smoke.mjs             # build first (or npm run test:ui)
npm run verify                          # lint, Node tests, build, core and full browser smoke
```

Each core test starts an isolated Gate with an in-memory database and a simulated Codex RPC peer.
Add a focused case in `tools/regression/` for changes spanning the UI and API. Run one with
`npm run test:core -- --project=webkit -g "approval"`. Open a failed run with
`npx playwright show-trace <path-to-trace.zip>`.

PRs targeting `main`, merge queues and release tags run the regression suites.
To block merges on failure, require the `regression` status check in the GitHub ruleset for `main`.
CI keeps failure traces and screenshots for seven days.

To build and verify a standalone Bun archive for the current OS/CPU locally:

```bash
npm ci && npm run build
python3 packaging/build.py dist/standalone
python3 packaging/check.py dist/standalone/gate-bun-linux-x64.tar.gz
```

A source checkout deploys account Gates only from builds in `dist/standalone` (or `GATE_STANDALONE_DIR`). Add the other platforms your servers use with `--targets`, for example `python3 packaging/build.py dist/standalone --targets linux-arm64,darwin-arm64,darwin-x64`. Gate swaps in Bun's official runtime for each target after checking Bun's published checksums.

Set `GATE_RELEASE_BASE` to a local HTTP server serving `dist/standalone` when testing unpublished installers or updates.

Stack: React, TypeScript, Vite, Tailwind, Ghostty Web (client) · Bun / Node.js, Express, `ssh2`, `ws`, SQLite (server).
Read [AGENTS.md](AGENTS.md) and [LESSONS.md](LESSONS.md) before making changes.
