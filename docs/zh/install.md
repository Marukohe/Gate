# 安装和设置

[文档](../../README_CN.md#文档) · [English](../install.md)

## 1. 安装并启动 Gate

无需提前安装 Node.js、Bun 或 npm，也不用区分 Intel 还是 ARM——安装脚本会自动识别系统与架构（`x64`／`arm64`）、在终端里显示下载进度、校验 SHA-256，并安装自带私有 Bun 运行时的独立版 Gate。安装完成后不会自动启动，而是提示下一步命令。

**macOS / Linux（安装）：**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell（安装）：**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

**启动 Gate（若已在运行，则重新输出登录链接）：**

```bash
gate
```

### 从 1.x 升级

运行 `gate update`，或在网页打开 **Settings → Update Gate**。正在运行的独立版会等到空闲时再更新。
如果命令提示重启，先停掉旧进程。旧版在前台运行时，在原终端按 Ctrl+C 停止。用系统服务管理 Gate 的，仍通过原服务重启。

从 2.0.0 起，升级后下次在交互式终端输入 `gate`，Gate 会在后台运行，关掉终端也不会停，默认还会在开机或登录系统时自动启动。

- 想沿用旧版的前台运行方式，直接用 `gate --foreground` 启动。这条命令不改变自启设置。
- 已经在后台启动过的，先用 `gate autostart off` 关闭自启，再用 `gate stop` 停掉当前实例，然后运行 `gate --foreground`。
- 非交互式启动和已有系统服务仍在前台运行。通过环境变量提供 `GATE_TOKEN` 时，Gate 会跳过自动配置自启。

### 登录链接

在交互式终端启动后台服务后，Gate 会等到服务可以访问再打印登录链接。

- **本机启动（默认监听 `0.0.0.0`）**：输出本机 `localhost` 链接；若默认网卡有内网 IPv4，会同时给出第二条局域网链接供同一网络里的手机和其他电脑打开（若其他设备连不上，请检查本机防火墙是否放行 `3030` 端口）。
- **只让本机打开（`gate -h 127.0.0.1`）**：只输出 `localhost` 链接，并提示如何改回允许其他设备（`gate stop && gate -h 0.0.0.0`，PowerShell 用 `;`）。选过的监听地址会记住，之后直接输入 `gate` 和开机启动都会沿用。
- **通过 SSH 安装在另一台机器上**：同处内网时直接给出该机器的内网链接；外网、NAT 后或只监听 `127.0.0.1` 时，先给出 `ssh -L` 端口转发命令再给 `localhost` 链接，不把口令以明文 HTTP 暴露到外网。

请勿将登录链接转发给他人，拿到链接即可控制你的服务器；口令不会写入日志、系统服务文件或进程参数。

### 常用管理命令

```bash
gate status              # 查看运行状态、访问地址与开机自启状态
gate stop                # 仅停止当前数据目录对应的 Gate
gate autostart off       # 关闭开机／登录自启（更新或重装后保持关闭）
gate autostart on        # 重新开启开机／登录自启
gate update              # 更新 Gate（或在侧栏打开 Settings → Update Gate）
gate uninstall           # 停止 Gate、移除自启并删除程序（保留 ~/.gate 数据）
```

**指定端口、监听地址、数据目录或前台运行：**

```bash
gate -p 7777 -h 127.0.0.1 -d ~/.gate
gate --foreground        # 强制前台运行（输入或输出不接终端时默认前台运行）
```

> **开机／登录自启：** 默认情况下，首次在交互式终端启动后台服务时，Gate 会以当前用户权限配置自启（无需管理员密码）——Linux 使用 `systemd --user` 用户服务（Gate 会尝试启用 linger，成功后开机启动，否则登录后启动），macOS 使用 LaunchAgent（登录后启动），Windows 使用当前用户登录启动项（登录后启动）。若检测到已有其他服务在管理同一数据目录，不会重复创建。自定义的 `-p`、`-h`、`-d` 参数会自动保留；执行 `gate autostart off` 关闭后，再次运行、更新或重装都不会重新打开。在不支持用户服务的系统上，Gate 仍会正常在后台运行并提示原因。

- **网页更新、节点与 AI 工具批量升级**：打开侧栏 **Settings → Update Gate**，或点击侧栏顶部的下载按钮（只在 Gate 本体或任意已连接 AI CLI 有新版本时出现），即可检查并安装 Gate 新版、在 **Gateways** 中勾选并逐节点升级对端 Gate，以及在 **AI tools** 区块按服务器统一查看并批量更新全部过期的 AI 工具（支持 **Select all** 全选、同账号自动串行/跨账号并发升级、按版本 **Skip** 忽略、活跃会话 `Busy` 保护以及更新完成后自动重查并移出列表）。各 SSH 服务器上的账号 Gate 会在活跃轮次结束后自动同步到相同版本；网页更新只在同一托管服务内重启工作进程，不会重复拉起第二个实例。

<details>
<summary>备选方式：通过 npm / GitHub Packages 安装（需要 Node.js 20+）</summary>

从最新的 [GitHub Release](https://github.com/Marukohe/Gate/releases/latest) 安装：

```bash
npm install -g https://github.com/Marukohe/Gate/releases/latest/download/gate.tgz
```

```bash
gate
```

或通过 [GitHub Packages](https://github.com/Marukohe/Gate/packages) 按包名安装（需带 `read:packages` 权限的 classic token）：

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

## 2. 登录并添加服务器

打开 `http://localhost:3030`，输入 `~/.gate/token` 中的访问 token（或环境变量 `GATE_TOKEN`）。点击 **Servers** 旁的 **+**，可直接从本机 `~/.ssh/config` 导入主机（通过 OpenSSH `ssh -G` 解析，支持 `Include` 文件），或选择 **Enter manually…** 手动填写。

- 启动时，Gate 会自动为每个已保存的 SSH 账号部署账号 Gate 并迁移工具连接；响应前显示 **Setting up Gate…**，异常时展示原因。
- 导入保存的是可编辑副本，不会修改 `~/.ssh/config`。依赖 `ProxyJump`、`ProxyCommand` 或证书的配置无法直接导入，请手动配置可直连主机。请单独输入密码或私钥口令，Gate 会将它们和 SSH 账号一起保存在运行 Gate 的机器上。
- 工具发现会检查远端登录 `PATH`（并回退到交互 shell 初始化）。若工具位于非标准路径或仅定义了别名，可在服务器设置中指定可执行文件的绝对路径。

## 3. 在目标 SSH 服务器准备编程工具

打开 **Edit server → AI tools**（空服务器也会显示 **Install AI tool**），可以查看版本、连接已有 CLI、一键安装、更新，或在内置终端中完成登录（Pi 用户输入 `/login`，完成后输入 `/quit`）。已连接的工具也可能尚未登录：点它旁边的 **Sign in**，完成后回到 **Usage** 刷新额度。

- 账号 Gate 以该 SSH 用户身份运行各工具的官方安装脚本，自动复用已有 CLI、验证新可执行文件后再切换，并在磁盘保留旧版本。
- 安装期间可关闭弹窗，随时重新打开 **AI tools** 查看进度。

如需手动安装与登录，支持的工具及要求如下：

- **Codex CLI**（`0.171.0+`）— 需支持 `codex app-server daemon` 且 SSH 允许 Unix socket 转发。
- **[Antigravity CLI（`agy`）](https://antigravity.google/docs/ide/extensions/acp/)**（`1.5.16+`）— 在目标 SSH 账号下运行 `agy acp --login`（[macOS 钥匙串说明](https://antigravity.google/docs/cli/troubleshooting/)）。
- **[OpenCode CLI](https://opencode.ai/docs/cli/acp/)**（`1.1.51+` / `1.19.6+`）— 配置模型提供商或运行 `opencode auth login`（本地模型支持免登录直接连接）。
- **[Claude Code](https://code.claude.com/docs)**（`2.1.333+`，SDK `0.3.337`）— 在目标 SSH 账号下运行 `claude auth login`（无需 ACP 适配器或 Node.js）。
- **[Qoder CLI](https://docs.qoder.com/cli/quickstart)**（`1.1.107+`，SDK `1.0.61`）— 在目标 SSH 账号下运行 `qodercli login`。
- **[Pi 编程助手](https://docs.pi.dev/latest/quickstart)**（`1.7.0+`）— 在服务器配置模型提供商（从 Gate 续聊前请等待原终端轮次结束）。
