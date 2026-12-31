<h1 align="center">Gate</h1>

<p align="center"><b>All your coding agents, on all your servers, in one browser tab.</b></p>

<p align="center">
  Watch, chat with and team up Codex, Claude Code, Antigravity, OpenCode, Qoder CLI and Pi.<br>
  Self-hosted, and it works from your phone.
</p>

<p align="center"><a href="#install">Install</a> · <a href="#documentation">Documentation</a> · <a href="README_CN.md">中文</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/main-dark.png">
  <img src="assets/main-light.png" alt="Gate with teams, pinned sessions and three servers on the left, and a Codex conversation on the right">
</picture>

## Why Gate

- **One place for every session.** Servers, repositories and tools share one sidebar. **Needs you** and **Running** show where to look next.
- **Teams of agents.** Describe the goal once. A lead splits the work, members on different machines and tools build it, and another member reviews each change.
- **Your phone is enough.** Answer a question, send a screenshot or start new work from a mobile browser.
- **The workspace comes along.** Browse files, review Git changes, work in branches and worktrees, and open a terminal beside the chat.
- **Work that continues without you.** Schedule prompts, or queue tasks for a session to do one after another.
- **Your machines, your logins.** Each tool runs under your own SSH account and keeps its own history. Gate has no hosted service.

## Install

**macOS and Linux**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

This installs and starts Gate. You do not need Node.js. Later, start it with `gate` and update it with `gate update`.

1. Open `http://localhost:3030` and sign in with the token from `~/.gate/token`.
2. Click **+** next to **Servers** and pick a host from your SSH config, or enter one. To use agents on this computer, add it over SSH too.
3. Gate finds the coding tools on that server. Install missing ones or sign in under **AI tools**.
4. Open a saved session or start a new one.

To use your phone, open port 3030 of the computer that runs Gate. [Use HTTPS](docs/architecture.md#security-and-data) outside a trusted network.

See [installation and setup](docs/install.md) for npm, other ports, tool versions and updates.

## A closer look

### A team that checks its own work

Members ask each other questions, return work that is not ready and come to you when a decision is yours.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/team-dark.png">
  <img src="assets/team-light.png" alt="Team chat where a reviewer returns a change, approves the fix, and the lead asks the user a question">
</picture>

### Code beside the conversation

![A conversation and the source file it changed, side by side in the dark theme](assets/files.png)

### In your pocket

<p align="center">
  <img src="assets/phone-sidebar.png" width="31%" alt="Teams, pinned sessions and servers at phone width">
  <img src="assets/phone-question.png" width="31%" alt="Answering a question from Claude Code at phone width">
  <img src="assets/phone-team.png" width="31%" alt="Team chat at phone width">
</p>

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

Gate copies itself to every SSH account you add and runs the tools there. It opens no new network ports on those servers. Conversations stay in each tool's own history, so you can also continue them in the terminal.

**Before you start**

- Agents work without approval prompts, with all the rights of the SSH account. Use an account with only the access they need.
- Signing in needs Gate's access token. Gate listens on all network interfaces. Use `gate -h 127.0.0.1` to keep it on this computer.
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
