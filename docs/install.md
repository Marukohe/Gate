# Install and set up Gate

[Documentation](../README.md#documentation) · [中文](zh/install.md)

## 1. Install and start Gate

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

## 2. Sign in and add a server

Open `http://localhost:3030` and sign in with the token in `~/.gate/token` (or `GATE_TOKEN`). Click **+** next to **Servers** to import a host from local `~/.ssh/config` (resolved via OpenSSH `ssh -G`, including `Include` files) or choose **Enter manually…**.

- On startup, Gate automatically deploys an account Gate for each saved SSH account and migrates its tool connections. The server entry shows **Setting up Gate…** until it answers (or displays any error).
- Gate imports an editable snapshot without modifying `~/.ssh/config`. `ProxyJump`, `ProxyCommand`, and certificate-based hosts cannot be imported directly; enter directly reachable servers manually. Enter passwords and private key passphrases separately. Gate saves them with the SSH account on the machine running Gate.
- Tool discovery checks the remote login `PATH` (falling back to interactive shell startup). Set an absolute executable path in server settings if a tool lives outside `PATH` or behind an alias.

## 3. Prepare coding tools on your SSH server(s)

Open **Edit server → AI tools** (or **Install AI tool** on an empty server) to check versions, connect existing CLIs, install missing tools, update them, or sign in through the embedded terminal (in Pi, run `/login` then `/quit`). A connected tool can still need a login: choose **Sign in** beside it, then refresh **Usage** to see its limits.

- Account Gates run each tool's official installer as that SSH user, reuse existing CLIs, verify executables before switching paths, and keep previous installations on disk.
- You can close the dialog while an installation runs and reopen **AI tools** anytime to check progress.

For manual setup, Gate supports:

- **Codex CLI** (`0.171.0+`) — requires `codex app-server daemon` and SSH Unix socket forwarding.
- **[Antigravity CLI (`agy`)](https://antigravity.google/docs/ide/extensions/acp/)** (`1.5.16+`) — sign in with `agy acp --login` under the SSH account ([macOS keychain note](https://antigravity.google/docs/cli/troubleshooting/)).
- **[OpenCode CLI](https://opencode.ai/docs/cli/acp/)** (`1.1.51+` / `1.19.6+`) — configure a provider or run `opencode auth login` (local models can connect without provider login).
- **[Claude Code](https://code.claude.com/docs)** (`2.1.333+`, SDK `0.3.337`) — sign in with `claude auth login` (no ACP bridge or Node.js required).
- **[Qoder CLI](https://docs.qoder.com/cli/quickstart)** (`1.1.107+`, SDK `1.0.61`) — sign in with `qodercli login`.
- **[Pi coding agent](https://docs.pi.dev/latest/quickstart)** (`1.7.0+`) — configure a model provider on the server (finish active work in the original Pi terminal before continuing in Gate).
