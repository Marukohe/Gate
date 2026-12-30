# How Gate works

[Documentation](../README.md#documentation) · [中文](zh/architecture.md)

When you add an SSH server, Gate installs a self-contained copy of itself on that account — the **account Gate** — and runs your AI tools locally next to their native sessions. Your main Gate reaches it solely through SSH Unix-socket forwarding; no new network ports are opened on the remote host.

- **Zero remote prerequisites:** Gate uploads the matching standalone build (Linux or macOS, `x64` or `arm64`), verifies its SHA-256 checksum, and starts it under `~/.gate/account-v1` (as a detached process on Linux or a desktop-session LaunchAgent on macOS for keychain access). Offline main Gates reuse release `.tar.gz` + `.json` assets placed in `~/.gate/cache/standalone/<version>/`.
- **Automatic version alignment:** account Gates follow your main Gate's version once no conversation on that server is running or waiting, and restart automatically if stopped.
- **One per user and machine:** saved profiles sharing host, port, and username share one account Gate, automatically adopting existing connection IDs, rules, pins, archives, display names, schedules, and todos.

Protocol details stay isolated inside `server/src/agents/`; SSH access, file browsing, repository grouping, and the UI remain tool-agnostic. See [adding an adapter](session-monitor.md#adding-an-adapter).

| Tool | Connection on the account Gate | Native Session Behavior |
| --- | --- | --- |
| **Codex** | Shared native `codex app-server` daemon | Shares live terminal sessions, mid-turn steering, native rename, fork, auto-approved command/file/permission requests, interactive questions, and native usage/rate limits. Closing Gate leaves Codex running. |
| **Antigravity (`agy`)** | Persistent `agy acp --dangerously-skip-permissions` stdio process | Lists/loads native conversations, auto-approves tool permissions, tracks ACP session usage + CLI `/usage` model-group quotas, and supports Gate display renaming. |
| **OpenCode** | Persistent `opencode acp` stdio process | Lists/loads native conversations, streams turns, auto-approves tool permissions, supports cancellation, models, and session usage reported by OpenCode. |
| **Claude Code** | Official Claude Agent SDK with installed `claude` CLI | Lists/loads saved conversations, auto-approves tool and plan requests once per call (no saved local rules), keeps `AskUserQuestion` interactive, preserves per-session model/effort, supports images, native rename, fork, and plan usage. |
| **Qoder CLI** | Official Qoder Agent SDK with installed `qodercli` | Lists/loads conversations, auto-approves tool requests once per call while keeping `AskUserQuestion` interactive, supports fork/rename, models, plan credits, and live context occupancy. |
| **Pi** | Persistent `pi --mode rpc` process per opened session | Discovers saved sessions via Pi SDK, streams replies/tool output, supports mid-turn steering, stop, native rename, fork, auto-confirmed `confirm` prompts, and interactive `select` dialogs. |

> **Saved sessions:** `Saved` represents stored history. Live status tracks Gate-started turns, and each turn must finish or be stopped before sending another message. Finish work in the original terminal before continuing a saved session in Gate. `agy 1.5.16` accepts image input but omits images when replaying history after reconnecting.

## Security and data

- **Agents work without approval prompts:** Gate approves tool, command, file and plan requests for every supported tool. Agents act with all the rights of the SSH account you add, so use an account with only the access they need.
- **Listening address:** Gate listens on all network interfaces by default (`0.0.0.0:3030`). Use `gate -h 127.0.0.1` to keep it on this computer.
- **Authentication:** every HTTP API and WebSocket upgrade requires the instance access token. Browser sign-in uses a 30-day `HttpOnly` cookie and prompts **Sign in again** if access expires in an open tab.
- **Networking:** use HTTPS for browser and inter-Gate traffic outside trusted local networks. Reverse proxies must preserve the `Host` header and forward WebSocket upgrades.
- **Account Gates (`~/.gate/account-v1` on each server):** store that account's tool connections, display preferences, schedules, and todos; listen only on a user-private Unix socket (`0600`) reached over SSH.
- **Local state (`~/.gate/gate.db`):** stores SSH connection settings, peer Gateway addresses/tokens, directory filters, Gate archives, scheduled prompts, and display names. Native tools remain the sole source of conversation history. See [session behavior](session-monitor.md) for architecture details.
