<h1 align="center">Gate</h1>

<p align="center"><b>所有服务器上的编程 agent，都在一个网页里。</b></p>

<p align="center">
  查看进度、继续对话、组队分工，支持 Codex、Claude Code、Antigravity、OpenCode、Qoder CLI 和 Pi。<br>
  自己部署，手机浏览器也能用。
</p>

<p align="center"><a href="#安装">安装</a> · <a href="#文档">文档</a> · <a href="README.md">English</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/main-dark.png">
  <img src="assets/main-light.png" alt="Gate 主界面：左侧是团队、置顶会话和三台服务器，右侧是 Codex 对话">
</picture>

## 为什么用 Gate

- **会话都在一处。** 服务器、仓库和工具共用一个侧边栏。看 **Needs you** 和 **Running**，就知道哪里在等你、哪里还在跑。
- **让 agent 组队干活。** 目标只说一遍，组长负责拆分，成员可以分布在不同机器、使用不同工具，每项改动都由另一名成员审查。
- **手机就够用。** 在手机浏览器里回答问题、发截图、交代新任务。
- **代码就在旁边。** 对话旁可以浏览文件、查看 Git 改动、使用分支和 worktree，也能打开终端。
- **离开后继续工作。** 定时发送提示词，或给会话排好待办，让它一项项做完。
- **用自己的机器和登录。** 工具在你的 SSH 账号下运行，各自保存历史。Gate 没有托管服务。

## 安装

**macOS 和 Linux**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

装好后 Gate 会直接启动，不需要 Node.js。以后用 `gate` 启动，用 `gate update` 更新。

1. 打开 `http://localhost:3030`，用 `~/.gate/token` 里的 token 登录。
2. 点 **Servers** 旁的 **+**，从 SSH 配置里选一台主机，也可以手动填写。要使用本机的 agent，同样通过 SSH 添加本机。
3. Gate 会找出服务器上已有的编程工具。缺少的工具可以在 **AI tools** 里安装，登录也在这里完成。
4. 打开已有会话，或新建一个。

要用手机访问，打开运行 Gate 那台电脑的 3030 端口。不在可信网络里时，[请使用 HTTPS](docs/zh/architecture.md#安全和数据)。

用 npm 安装、更换端口、工具版本要求和更新方法，见[安装和设置](docs/zh/install.md)。

## 看看界面

### 会互相检查的团队

成员之间会提问、退回没做好的工作，需要你拿主意时再来找你。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/team-dark.png">
  <img src="assets/team-light.png" alt="团队群聊：审查人退回改动、通过修正，组长向用户提问">
</picture>

### 对话旁边就是代码

![深色主题下并排显示对话和它修改的源文件](assets/files.png)

### 装进口袋

<p align="center">
  <img src="assets/phone-sidebar.png" width="31%" alt="手机宽度下的团队、置顶会话和服务器">
  <img src="assets/phone-question.png" width="31%" alt="在手机宽度下回答 Claude Code 的问题">
  <img src="assets/phone-team.png" width="31%" alt="手机宽度下的团队群聊">
</p>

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

Gate 会把自己复制到你添加的每个 SSH 账号上，在那里运行工具，不会在服务器上开放新的网络端口。对话保存在各工具自己的历史里，回到终端也能接着聊。

**使用前请了解**

- Agent 执行操作时不会等你审批，并拥有所用 SSH 账号的全部权限。请使用权限合适的账号。
- 访问 Gate 需要 token。它 默认监听所有网络接口，只在本机使用时请用 `gate -h 127.0.0.1` 启动。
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
