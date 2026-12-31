<h1 align="center">Gate</h1>

<p align="center"><b>所有服务器上的编程 agent，都在一个网页里。</b></p>

<p align="center">
  查看进度、继续对话、组队分工，支持 Codex、Claude Code、Antigravity、OpenCode、Qoder CLI 和 Pi。<br>
  自己部署，手机浏览器也能用。
</p>

<p align="center"><a href="#安装">安装</a> · <a href="#文档">文档</a> · <a href="README.md">English</a></p>

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/team-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/team-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/team-dark.svg">
  <img src="assets/team-light.svg" alt="Gate 团队群聊：一句需求、成员分工、一项通过的改动和一个等用户回答的问题">
</picture>

<p align="center">需求只说一遍。团队自己分工、互相检查，该你决定时再来问你。</p>

## 为什么用 Gate

- **会话都在一处。** 服务器、仓库和工具共用一个侧边栏，哪里在等你一眼就能看到。
- **让 agent 组队干活。** 目标只说一遍，组长拆分任务，成员分头做、互相审查。
- **手机就够用。** 在手机浏览器里回答问题、发截图、交代新任务。
- **代码就在旁边。** 对话旁可以看文件、查 Git 改动，也能打开终端。
- **离开后继续工作。** 定时发送提示词，或排好待办，一项项做完。
- **用自己的机器和登录。** 工具在你的 SSH 账号下运行，没有托管服务。

## 安装

**macOS 和 Linux**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

安装包自带运行环境，无需安装 Node.js。安装后，输入以下命令启动 Gate。

```bash
gate
```

1. 打开 `gate` 打印的登录链接（勿转发他人；同一网络下还会给一条手机用的链接），或打开 `http://localhost:3030` 用 `~/.gate/token` 登录。
2. 点 **Servers** 旁的 **+**，选一台 SSH 主机，或手动填写。要用本机的 agent，也这样添加本机。
3. Gate 会找出服务器上已有的编程工具。缺少的工具可以在 **AI tools** 里安装，登录也在这里完成。
4. 打开已有会话，或新建一个。

**从 2.0.0 起**，无论是全新安装还是从旧版升级，在交互式终端输入 `gate` 都会让 Gate 在后台运行，关掉终端也不会停。默认在开机或登录系统时自动启动。用 `gate autostart off` 关闭自启，用 `gate stop` 停止当前实例。如需前台运行，用 `gate --foreground` 启动。

再次输入 `gate` 可获取登录链接，`gate status` 查看状态，`gate update` 更新，`gate uninstall` 卸载。

要用手机访问，打开运行 Gate 那台电脑的 3030 端口。不在可信网络里时，[请使用 HTTPS](docs/zh/architecture.md#安全和数据)。

用 npm 安装、更换端口、前台运行、自启说明、工具版本要求、更新和卸载方法，见[安装和设置](docs/zh/install.md)。

## 看看界面

### 会话都在一处

服务器、工具和团队共用一个侧边栏。发一张截图，结果也在同一个对话里看。

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/sessions-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/sessions-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/sessions-dark.svg">
  <img src="assets/sessions-light.svg" alt="Gate 侧边栏列出不同工具的会话，右侧对话里 Claude Code 根据截图修好了商店横幅">
</picture>

### 手机就够用

用手机浏览器看进展，问题点一下就能回答。

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/phone-small-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/phone-small-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/phone-dark.svg">
  <img src="assets/phone-light.svg" alt="手机上的 Gate，点一下就能回答问题">
</picture>

## 支持的工具和系统

| 工具 | 连接方式 |
| --- | --- |
| Codex | Codex app server |
| Claude Code | Claude Agent SDK 和你安装的 CLI |
| Antigravity CLI（`agy`） | Agent Client Protocol |
| OpenCode | Agent Client Protocol |
| Qoder CLI | Qoder Agent SDK 和你安装的 CLI |
| Pi | Pi RPC 模式 |

| | 系统（x64 和 arm64） |
| --- | --- |
| Gate 本身 | macOS、Linux、Windows |
| 接入的服务器 | macOS、Linux |

## 工作方式

```text
浏览器 ── Gate ── SSH ── 每台服务器上的小型 Gate ── Codex、Claude Code……
```

Gate 会把自己复制到你添加的每个 SSH 账号上，在那里运行工具，不会在服务器上开放新的网络端口。

对话保存在各工具自己的历史里，回到终端也能接着聊。

**使用前请了解**

- Agent 执行操作时不会等你审批，并拥有所用 SSH 账号的全部权限。请使用权限合适的账号。
- 访问 Gate 需要 token。它默认监听所有网络接口，只在本机使用时请用 `gate -h 127.0.0.1` 启动。
- 各工具仍会把提示词和代码发给你在其中配置的模型服务商。

## 文档

- [安装和设置](docs/zh/install.md)
- [使用指南](docs/zh/guide.md)：会话、模型、文件、Git、终端和定时执行
- [Agent 团队](docs/zh/teams.md)
- [连接多台 Gate](docs/zh/gateways.md)
- [工作方式、安全和数据](docs/zh/architecture.md)
- [开发](docs/zh/development.md)和[技术参考（英文）](docs/session-monitor.md)

## 许可证

[Apache License 2.0](LICENSE)
