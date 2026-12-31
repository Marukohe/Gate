# Install and set up Gate

[Documentation](../README.md#documentation) · [中文](zh/install.md)

## 1. Install and start Gate

No Node.js, Bun, or npm required — the installer detects your OS and CPU (`x64` / `arm64`), shows download progress in a terminal, verifies the SHA-256 checksum, and installs a self-contained Gate with a private Bun runtime. It does not start Gate automatically.

**macOS / Linux (install):**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell (install):**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

**Start Gate (or print the sign-in link if already running):**

```bash
gate
```

### Upgrading from 1.x

Run `gate update` or use **Settings → Update Gate**. A running standalone Gate handles the update when idle.
If the command asks you to restart, stop the previous process first. For a 1.x foreground process, use Ctrl+C
in its terminal. If you use a service manager, restart Gate through that service.

Starting with 2.0.0, the next time you start `gate` in an interactive terminal it runs in the background
and enables autostart at boot or sign-in by default. Closing the terminal leaves it running.

- To keep the old foreground behavior, start with `gate --foreground`. This leaves autostart settings unchanged.
- If you already started in the background, run `gate autostart off` to disable future automatic starts
  and `gate stop` to stop the current instance. Then run `gate --foreground`.
- Non-interactive launches and existing system services continue to run in the foreground. Gate skips automatic
  service setup when you supply `GATE_TOKEN` through the environment.

### Sign-in links

Once Gate is reachable, the interactive background command prints sign-in links.

- **Local computer (default `0.0.0.0`):** prints a `localhost` link and, when a private LAN IPv4 is available on the default network interface, a second link for your phone or another computer on the same network (allow port `3030` in your firewall if another device cannot reach it).
- **This computer only (`gate -h 127.0.0.1`):** prints only the `localhost` link and shows how to switch back (`gate stop && gate -h 0.0.0.0`; on PowerShell use `;`). Your chosen address is remembered for future `gate` starts and autostart.
- **Over SSH:** on the same local network, prints a direct link to the server's LAN address; from a remote/public network (or when bound to `127.0.0.1`), prints an `ssh -L` port-forwarding command and a `localhost` link so the token is never sent in plain HTTP across the internet.

Keep sign-in links private — anyone with one can control your servers. The token is never written to logs, service files, or process arguments.

### Manage Gate

```bash
gate status              # Running state, address, and autostart status
gate stop                # Stop Gate for this data directory
gate autostart off       # Disable start with this computer (stays off across updates)
gate autostart on        # Re-enable start with this computer
gate update              # Update Gate (or use Settings → Update Gate in the web UI)
gate uninstall           # Stop Gate, remove autostart, delete program (keeps ~/.gate)
```

**Custom port, host, data directory, or foreground mode:**

```bash
gate -p 7777 -h 127.0.0.1 -d ~/.gate
gate --foreground        # Run in the foreground (also the default with non-interactive input or output)
```

> **Start at boot/login:** By default, the first interactive background start sets up user-level autostart without requiring administrator privileges — a `systemd --user` service on Linux (Gate tries to enable lingering so it starts at boot, otherwise it starts at sign-in), a LaunchAgent on macOS (at sign-in), or a current-user Run entry on Windows (at sign-in). If another service already manages the same data directory, Gate will not create a duplicate. Custom `-p`, `-h`, and `-d` settings are preserved. Turning autostart off (`gate autostart off`) is remembered across restarts, updates, and reinstalls. On systems without a supported user service manager, Gate still runs in the background and lets you know.

- **Web, peer & AI tool updates:** open **Settings → Update Gate**, or the download button that appears in the sidebar header when Gate or any connected AI CLI has a newer release, to check and install Gate updates, roll out updates to selected **Gateways**, or batch-update outdated **AI tools** across all servers with **Select all**, **Update selected**, per-version **Skip**, automatic post-update recheck, and busy-session guards. Account Gates on SSH servers follow this Gate's version automatically once active turns finish. Web updates restart only the worker inside the same managed service without creating duplicate instances.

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
