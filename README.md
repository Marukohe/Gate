<h1 align="center">Gate</h1>

<p align="center"><b>All your coding agents, on all your servers, in one browser tab.</b></p>

<p align="center">
  Watch, chat with and team up Codex, Claude Code, Antigravity, OpenCode, Qoder CLI and Pi.<br>
  Self-hosted, and it works from your phone.
</p>

<p align="center"><a href="#install">Install</a> · <a href="#documentation">Documentation</a> · <a href="README_CN.md">中文</a></p>

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/team-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/team-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/team-dark.svg">
  <img src="assets/team-light.svg" alt="A team chat in Gate: one request, the split between members, an approved change and a question for the user">
</picture>

<p align="center">Say it once. The team splits the work, checks each other and asks you when a decision is yours.</p>

## Why Gate

- **One place for every session.** Servers, repositories and tools share one sidebar.
- **Teams of agents.** Say the goal once. A lead splits the work, and members check each other.
- **Your phone is enough.** Answer questions, send screenshots or start new work.
- **The workspace comes along.** Browse files, review Git changes or open a terminal beside the chat.
- **Work that continues without you.** Schedule prompts, or queue tasks to be done one by one.
- **Your machines, your logins.** Tools run under your own SSH account. No hosted service.

## Install

**macOS and Linux**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

The installer includes its own runtime. No Node.js required. After installation, start Gate with

```bash
gate
```

1. Open the sign-in link `gate` prints (keep links private; on the same network it also prints a link for your phone), or open `http://localhost:3030` and sign in with `~/.gate/token`.
2. Click **+** next to **Servers** and pick an SSH host, or enter one. To use this computer, add it the same way.
3. Gate finds the coding tools on that server. Install missing ones or sign in under **AI tools**.
4. Open a saved session or start a new one.

**Upgrading to 2.0.0?** On both new installs and upgrades, running `gate` in an interactive terminal now starts Gate in the background and enables autostart at boot or sign-in by default. Closing the terminal leaves Gate running. Use `gate autostart off` to disable autostart and `gate stop` to stop the running instance. To run in the foreground, start with `gate --foreground`.

Run `gate` again for a sign-in link, `gate status` to check the service, `gate update` to update, or `gate uninstall` to remove Gate.

To use your phone, open port 3030 of the computer that runs Gate. [Use HTTPS](docs/architecture.md#security-and-data) outside a trusted network.

See [installation and setup](docs/install.md) for npm, other ports, foreground mode, autostart details, tool versions, updates and uninstalling.

## A closer look

### Every session in one place

Servers, tools and teams share one sidebar. Send a screenshot, and see the result in the same chat.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/sessions-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/sessions-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/sessions-dark.svg">
  <img src="assets/sessions-light.svg" alt="The Gate sidebar with sessions from different tools, and a chat where Claude Code fixes a shop banner from a screenshot">
</picture>

### In your pocket

Read what happened and answer with one tap, from any phone browser.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/phone-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/phone-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/phone-dark.svg">
  <img src="assets/phone-light.svg" alt="Gate on a phone, with a question that can be answered with one tap">
</picture>

## Supported tools and systems

| Tool | How Gate connects |
| --- | --- |
| Codex | Codex app server |
| Claude Code | Claude Agent SDK and your installed CLI |
| Antigravity CLI (`agy`) | Agent Client Protocol |
| OpenCode | Agent Client Protocol |
| Qoder CLI | Qoder Agent SDK and your installed CLI |
| Pi | Pi RPC mode |

| | Systems (x64 and arm64) |
| --- | --- |
| Gate itself | macOS, Linux, Windows |
| Servers you connect | macOS, Linux |

## How it works

```text
Browser ── Gate ── SSH ── small Gate on each server ── Codex, Claude Code, …
```

Gate copies itself to every SSH account you add and runs the tools there, without opening new network ports.

Conversations stay in each tool's own history, so you can also continue them in the terminal.

**Before you start**

- Agents act without approval prompts, so use an SSH account with only the access they need.
- Signing in needs Gate's access token. Gate listens on all networks; `gate -h 127.0.0.1` keeps it local.
- The tools still send your prompts and code to the model providers you set up in them.

## Documentation

- [Install and set up](docs/install.md)
- [Use Gate](docs/guide.md): sessions, models, files, Git, terminal and schedules
- [Agent teams](docs/teams.md)
- [Connect several Gates](docs/gateways.md)
- [How Gate works, security and data](docs/architecture.md)
- [Development](docs/development.md) and [technical reference](docs/session-monitor.md)

## License

[Apache License 2.0](LICENSE)
