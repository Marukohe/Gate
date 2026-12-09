# Gate

[English](README.md) | [中文](README_CN.md)

Gate 是一个面向多台 SSH 服务器的浏览器控制台，用于统一监控和继续 **Codex**、**Claude Code**、**Google Antigravity CLI（`agy`）**、**OpenCode**、**Pi** 和 **Qoder CLI** 会话。内置 SFTP 文件浏览器、Ghostty SSH 终端、账号配额查看、定时执行以及多 Gate 聚合能力。

没有任务编排、hook 观察器、会话文件扫描或逐轮启动 CLI：各工具原生管理自己的会话与历史。Gate 会在每个 SSH 账号上安装一个精简的自身副本，由它在本机与工具通信，只通过你的 SSH 连接访问。

![Gate 会话监控与对话面板](assets/session-monitor.png)

## 目录

- [核心特性](#核心特性)
  - [多服务器、多工具统一监控](#多服务器多工具统一监控)
  - [多 Gate 互联（Gateways）](#多-gate-互联gateways)
  - [原生对话、控制与配额查看](#原生对话控制与配额查看)
  - [远端文件浏览器与内置 SSH 终端](#远端文件浏览器与内置-ssh-终端)
  - [定时执行（Scheduled Prompts）](#定时执行scheduled-prompts)
  - [会话待办](#会话待办)
- [工作方式](#工作方式)
- [快速开始](#快速开始)
- [安全与数据存储](#安全与数据存储)
- [开发](#开发)

## 核心特性

### 多服务器、多工具统一监控
- **按 SSH 服务器归并**：相同 SSH 地址与端口的工具连接合并为同一个服务器分组。不同工具的会话在同一仓库卡片内显示，用彩色标签区分。Git worktree 自动归入同一仓库，非 Git 目录按工作路径分组。
- **置顶快捷方式**：通过侧栏顶部的 **Pinned**、会话行或对话详情置顶会话。连接同一台 Gate 的浏览器共享置顶列表。升级后，各浏览器首次打开时会自动合并原有置顶，跳过已在 Gate 上取消置顶的会话。拖动置顶列表的下边缘（或聚焦后用方向键）可以调整显示的行数，双击恢复默认。
- **侧栏布局**：可折叠单个服务器或仓库，拖动左右侧栏边缘调整宽度，双击或使用方向键重置。宽度与折叠状态保存在当前浏览器。
- **状态关注与快捷筛选**：在侧栏点击 **Running** 或 **Needs you** 原地筛选并自动展开匹配会话，同时保留全局统计数。两项都包含当前会话。Codex 边运行边提问时可以同时计入两项，下一条用户消息会清除该提问提醒。在对话顶栏点击状态数即可跨会话跳转；其他会话等待回应或报错时弹出短暂提醒，切换后可通过左／右箭头返回原会话或处理下一条待回应会话。
- **目录过滤与 Gate 归档**：SSH 主机、端口和用户名相同的工具共享目录规则，不同的 SSH 连接配置也适用。父目录规则会覆盖未来新增的子目录。单条会话的归档按工具连接保存。

### 多 Gate 互联（Gateways）
将部署在不同内网、办公室、云端 VPC 或家庭实验室的多台 Gate 汇总到同一个浏览器面板——无需跨网暴露 SSH 端口，也不用层层配置跳板机。

![多 Gate 互联管理弹窗](assets/gateways.png)

- **快速接入对端 Gate**：点击侧栏底部的 **Gateways** → **Add Gate**，填写名称、远端 Gate 的 HTTP(S) 地址及其访问 token 即可完成互联。随时可回到 **Gateways** 更新 token 或断开连接。
- **全功能透传路由**：远端服务器在侧栏直接显示并附带来源标签（即使不同内网使用相同私有地址也不会冲突）。对话消息、实时事件、审批、SFTP 文件预览、Ghostty SSH 终端与定时任务都会自动路由至所属 Gate 执行。
- **直连聚合、防止环路**：每个对端只向互联方提供自身本地服务器，即使两台 Gate 双向互连也只保留一份数据，不会产生中继环路。需要汇总多台 Gate 时分别直连即可；**Add server** 始终向当前登录的 Gate 添加 SSH 账号。
- **故障隔离与凭据安全**：Gate 之间由服务端使用 Bearer token 鉴权，不透传浏览器 Cookie，也不向前端暴露已保存的远端 token。某台对端 Gate 失联时，其已有会话保持 `Unknown` 可见状态，其他 Gate 的监控与操作不受影响。

### 原生对话、控制与配额查看
- **流畅对话体验**：实时流式输出与工具结果展示；向上滚动接近顶部自动加载更早历史并保持阅读位置；支持点击、拖放或在页面任意位置按 `Ctrl+V`／`⌘V` 粘贴图片附件（PNG/JPEG/WebP/GIF，最多 4 张、单张 5 MB、合计 10 MB，可仅发图片）；消息里的本地 Markdown 文件链接（如 `src/main.ts:42`）可直接在新标签页打开并定位行号。
- **主题**：在侧栏 **Settings → Theme** 选择 **System**，即可实时跟随系统外观。选择 **Light** 或 **Dark** 可固定浅色或深色。
- **Mermaid 图表**：助手回复和 Markdown 文件预览中的 `mermaid` 代码块会在本地渲染。点击图表可放大，点 **Source** 可查看源码。解析失败时自动显示源码。
- **Markdown 表格**：`markdown` 和 `md` 代码块中的表格默认显示预览。宽表可左右滚动，点 **Wrap** 自动换行，点 **Source** 查看源码，复制按钮始终复制原始 Markdown。
- **Fork 与接续**：点击对话标题打开会话详情。**Fork** 会把原生对话复制成一个新会话，支持 Codex、Claude Code、Antigravity、OpenCode、Qoder CLI 和 Pi。**Continue in new task** 会把对话摘录预填到新草稿中，可以编辑。摘录包括最初的请求、最多 24k 字符的最近消息，每个工具调用占一行。发送前可以改选任意已连接的工具和目录。
- **简洁模式**：打开侧栏的 **Settings** 并开启 **Simple mode**，即可隐藏工具调用和内联 Shell 命令。Claude Code 的上下文摘要在普通模式下折叠为 **Context compacted**，点击可查看全文。简洁模式会隐藏摘要。最近的对话太少时会自动往前加载几页。AI 工作时显示转圈提示，等待你批准或回答时保留操作入口。设置保存在当前 Gate 上，对连接它的所有浏览器及会话生效。
- **模型、推理强度与重命名**：发送新轮次前从工具原生目录选择模型与推理强度。ACP 工具在选中模型后立即切换原生模型，然后提供该模型自己的推理强度选项。支持加速的 Codex 模型会把推理强度和速度放在同一个菜单中，菜单中可查看各档位的额度消耗说明。点击对话标题可重命名。Codex 和 Pi 保存原生名称，Antigravity、OpenCode 和 Claude Code 在 Gate 中保存显示名，并支持 **Use original name** 恢复原名。
- **内联 `!shell` 命令**：输入 `!pwd`、`!git status` 或任意 `!命令`，直接通过 SSH 在会话工作目录执行，不触发模型推理（独立非交互 shell，60 秒超时、最多保留 128,000 字符，仅存于标签页内存；执行前需移除图片附件）。
- **新建对话草稿**：点击服务器旁的 **+** 打开草稿，可在输入框上方切换已连接工具并直接浏览远端目录，发送首条消息时创建原生会话。
- **发送消息**。点击发送后，文字和图片立即显示在对话里。如果请求失败且会话中还没有这条消息，Gate 会恢复草稿。遇到超时，请先检查会话再决定是否重发。
- **Usage 与账号额度**：推理强度右侧的 **Usage** 按钮直接显示七天额度剩余比例（Antigravity 显示各模型组的剩余比例范围）；展开可查看各时间窗口（如 5h／7d）、重置时间，以及当前会话上下文占用与累计 token。Claude Code 通过该账号的原生 CLI 读取五小时、每周及可用的分模型额度。

![Usage 与账号配额弹窗](assets/usage-popover.png)

### 远端文件浏览器与内置 SSH 终端
在对话右上角独立开关 **文件** 与 **终端**，共用可拖动宽度的右侧栏（同时打开时文件在上、终端在下；手机端全屏展示并提供返回按钮），实时跟随明暗主题切换。

![深色主题下的 SFTP 文件预览与 Ghostty SSH 终端](assets/workspace-files-terminal.png)

- **SFTP 文件侧边栏**：默认进入当前会话工作目录，通过现有 SSH 连接只读浏览，不消耗模型请求（单目录最多 1,000 项、单文件读取上限 10 MB、1 MB 以内文本直接预览）。侧栏和新标签页的源码预览都有语法高亮和原文件行号。侧栏记住 **Wrap lines** 自动换行偏好，新标签页配色跟随系统主题。较大的文件和未知格式用纯文本显示，也支持图片预览与文件下载。
- **搜索**：点击「展开文件」左侧的放大镜，或按 **Ctrl/⌘+K**。直接输入可搜索已连接服务器和 Gateway 的可见会话，`@` 搜文件名和路径，`#` 搜文件内容并可跳到命中行。文件搜索范围为当前会话的 Git Worktree 或工作目录。在非 Git 目录中搜索文件需要会话所在服务器安装 `rg`。
- **在当前文件查找**：焦点在文件面板内时按 **Ctrl/⌘+F**。用 Enter 和 Shift+Enter 在高亮匹配间跳转。
- **在分支上开始开发**。在新对话里选好 Git 目录，点击旁边的分支名。**New branch** 在当前目录创建并切换分支，使用该目录的其他会话也会切换。**New worktree** 在独立目录创建新分支，并自动为草稿选中该目录。两种方式都从当前提交开始，保留已输入的消息。也可以直接选择已有的 Worktree。
- **Git 面板**：点击会话顶部的分支图标，默认打开 **History**。切换到 **Changes** 可查看当前 Worktree 的已暂存、未暂存、未跟踪改动及 Diff。**Pull** 从当前分支的上游快进更新，**Push** 把当前分支推送到该上游。也可查看关联的 Worktree、从当前 HEAD 创建新分支和 Worktree，或在指定 Worktree 中打开新会话草稿。
- **Git 历史**：打开 **History** 默认查看当前分支的历史，包括已合并的提交。切换到 **All branches** 可查看其他本地分支、远程跟踪分支和标签。蓝色轨道从 HEAD 沿第一父提交向前追溯。可加载更早的提交，也可点击提交查看 Diff。合并提交的 Diff 以第一父提交为基准。
- **Markdown 与 HTML 预览**：`.md` 和 `.html` 文件顶部提供 **Source / Preview** 即时切换（复用已读取内容）。Markdown 共用对话渲染器并按文件目录解析相对资源；HTML 通过独立的跨源预览端口（默认 `PORT + 1`，反代场景可配置 `GATE_PREVIEW_ORIGIN`）以短时只读授权直接按目录提供原生态预览（含 JS/CSS/ES Module/`localStorage`，与 Gate 主站跨源隔离），同时提供 **Open tab** 与 **Static** 静态沙箱回退模式。
- **Ghostty Web 终端**：在会话所在服务器启动交互式 SSH shell，支持跨 Gate 连接。手机端可使用输出上方的方向键。点 **Terminal links** 可打开或复制当前屏幕上的网址和最近的 OSC 8 链接。浏览器连接中断后，Gate 会保留原 shell 60 秒供重连。用 `exit` 或 **End terminal** 结束 shell。

### 定时执行（Scheduled Prompts）
会话所属的 Gate 支持当前场景的定时时，点击输入框旁的日历即可创建任务。侧栏底部的日历用于管理已有任务。

![带实时倒计时进度的定时任务列表](assets/scheduled-prompts.png)

- **灵活周期**：支持按 **间隔**（秒、分钟、小时）循环执行，或按指定时区的 **每天／每周** 固定时间触发。
- **延续会话或新建会话**：在现有对话中创建会沿用原会话上下文，若触发时会话正忙则自动跳过；在新对话草稿中创建则每次运行开启一条新会话。
- **进度与管理**：实时展示下一次触发的进度条与倒计时、上次执行状态，支持暂停／恢复、编辑、删除以及一键跳转至关联会话。

### 会话待办

会话支持待办时，点击对话标题打开 **Todo list**。按回车添加待办，也可以一次粘贴多条，每行一条。会话所属的 Gate 会按顺序执行，
轮次正常结束后自动打勾。轮次失败或结果无法确认时，检查会话并移除该项后再继续队列。

## 工作方式

添加 SSH 服务器后，Gate 会在该账号上安装一个精简的自身副本，称为**账号 Gate**，由它在工具所在的机器上运行 AI 工具。你在浏览器里打开的 Gate 通过 SSH 连接访问它，网络上不会多出任何监听端口。

- **远端无需预装任何东西**。Gate 会上传适合该服务器平台（Linux 或 macOS，x64 或 arm64）的自包含构建并校验，服务器不需要 Node.js，这一步也不需要联网。你的 Gate 会从对应版本的 Release 下载一次该平台的构建（设置了 `HTTPS_PROXY` 时走代理）；Gate 所在机器无法联网时，把该平台的 `.tar.gz` 和 `.json` 两个 Release 文件放到 Gate 所在机器的 `~/.gate/cache/standalone/<版本号>/` 即可。在 macOS 上，账号 Gate 运行在已登录的桌面会话里，工具可以使用登录钥匙串。
- **版本始终一致**。账号 Gate 跟随你的 Gate 的版本，等该服务器上没有运行中或待处理的对话时才切换。进程停止后会自动重启。
- **每台机器的每个用户一个**。同一主机、端口和用户名的多条配置共用一个账号 Gate。其他平台（例如 riscv64）会在服务器条目上显示错误。
- **已有配置自动迁移**。连接 ID 保持不变，草稿、置顶、归档、目录规则、显示名称、定时任务和 Todo 都会带过去，之后定时任务和 Todo 由账号 Gate 执行。

协议适配位于 `server/src/agents/` 各自目录，SSH、文件浏览、仓库分组与界面逻辑保持工具无关。扩展新工具见 [添加适配器](docs/session-monitor.md#adding-an-adapter)。

| 工具 | 账号 Gate 上的连接方式 | 原生会话行为 |
| --- | --- | --- |
| **Codex** | 原生 `codex app-server` 共享后台 | 与终端共享实时会话，支持运行中补充指令（steer）、原生重命名、审批与提问、原生 token 与额度统计。关闭 Gate 不影响 Codex 运行。 |
| **Antigravity（`agy`）** | `agy acp --dangerously-skip-permissions` 常驻进程 | 列出与加载原生历史，自动允许工具权限，提供 ACP 会话用量与 CLI `/usage` 模型组配额，支持 Gate 内重命名。实时状态覆盖由 Gate 发起的轮次；断开可能中断这些轮次，不影响其他终端进程。 |
| **OpenCode** | `opencode acp` 常驻进程 | 加载原生历史，创建会话并流式接收回复，支持原生权限审批、停止轮次，以及 OpenCode 报告的模型和会话用量。实时状态覆盖由 Gate 发起的轮次。 |
| **Claude Code** | 官方 Claude Agent SDK，调用已安装的 `claude` | 列出、加载并继续原生会话，支持新建、自动单次允许工具权限（不写入永久规则，计划审批仍需确认）、提问、停止轮次、选择模型和推理强度（会一直保留在该会话上）、图片输入、原生重命名、Fork 和套餐用量。同一对话在多轮之间复用一个原生进程。实时状态覆盖由 Gate 发起的轮次。 |
| **Qoder CLI** | 官方 Qoder Agent SDK，调用已安装的 `qodercli` | 列出会话及其目录，加载历史，新建、继续、Fork 和重命名会话，沿用 Qoder 原生的权限选项和模型，并显示套餐积分，以及会话打开时的上下文占用。发送消息需要 Qoder 账号具备推理权限。 |
| **Pi** | 为打开的会话保持 `pi --mode rpc` 进程 | 通过 Pi SDK 发现账号下已保存的会话。支持续聊、流式回复和工具输出、原生重命名、确认与选择对话框，以及调整或停止 Gate 发起的轮次。 |

> **已保存的会话**：`Saved` 表示已保存的历史，实时状态覆盖 Gate 发起的轮次。请在当前轮次结束或停止后发送下一条消息，并等原终端的工作结束后再从 Gate 继续同一会话。`agy 1.5.16` 支持发送图片，重连时加载的历史没有原附件。

## 快速开始

### 1. 安装并启动 Gate

无需提前安装 Node.js、Bun 或 npm，也不用区分 Intel 还是 ARM——安装脚本会自动识别系统与架构（`x64`／`arm64`）、校验 SHA-256、安装自带私有 Bun 运行时的独立版 Gate，并立即启动。

| 场景 | 用户操作 |
| --- | --- |
| **macOS / Linux 首次使用** | `curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh \| sh` |
| **Windows PowerShell 首次使用** | `irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 \| iex` |
| **安装后再次启动** | `gate` |
| **指定端口 / 监听地址 / 数据目录** | `gate -p 7777`（也支持 `-h 127.0.0.1`、`-d /custom/path`） |
| **更新** | `gate update`，或在网页点 **Update Gate** |

第一条命令即可完成安装并启动，终端会显示访问地址（默认 `http://localhost:3030`）与 token 文件路径（`~/.gate/token`）。重复执行 `gate` 时，如果 Gate 已在运行，会直接显示现有地址，不再启动第二个实例。

- **网页更新与节点升级**：在侧栏点击 **Update Gate**（手机端打开左侧栏点顶部下载箭头）即可查看当前版本、检查并安装新版。更新对端 Gate 时，在 **Gateways** 中勾选节点后点 **Check selected**，或者点 **Check gateways** 检查全部。发现可更新版本后点 **Update selected**，面板会分别展示各节点版本与进度。各 SSH 服务器上的账号 Gate 会自动跟随这台 Gate 的版本。Gate 会等已打开的终端关闭、Gate 托管的轮次结束再在原地址无缝切换，浏览器重连时保留未发送草稿。运行中执行 `gate update` 同样会触发平滑升级。

<details>
<summary>备选方式：通过 npm / GitHub Packages 安装（需要 Node.js 20+）</summary>

从最新的 [GitHub Release](https://github.com/Marukohe/Gate/releases/latest) 安装：

```bash
npm install -g https://github.com/Marukohe/Gate/releases/latest/download/gate.tgz
gate
```

或通过 [GitHub Packages](https://github.com/Marukohe/Gate/packages) 按包名安装（需带 `read:packages` 权限的 classic token）：

```bash
npm login --scope=@marukohe --registry=https://npm.pkg.github.com --auth-type=legacy
npm install -g @marukohe/gate
gate
```

</details>

### 2. 登录并添加服务器

打开 `http://localhost:3030`，输入 `~/.gate/token` 中的访问 token（或环境变量 `GATE_TOKEN`）。点击左下角的 **+**，可直接从本机 `~/.ssh/config` 导入主机（通过 OpenSSH `ssh -G` 解析，包含 `Include` 文件），或选择 **Enter manually…** 手动填写。

- 启动时，Gate 会为每个已保存的 SSH 账号部署账号 Gate，并把工具连接迁移过去。在它响应之前，服务器条目显示 **Setting up Gate…**；失败时显示原因。
- 导入保存的是可编辑副本，不会修改 `~/.ssh/config`。依赖 `ProxyJump`、`ProxyCommand` 或证书的配置无法直接导入，请手动配置可直连主机；密码需单独输入。
- 工具发现会检查远端登录 PATH（并回退到交互 shell 初始化）。若工具位于非标准路径或仅定义了别名，可在服务器设置中指定可执行文件的绝对路径。

### 3. 在目标 SSH 服务器准备编程工具

打开 **Edit server → AI tools**，可以查看版本、连接已有工具、安装、更新或登录。空服务器也会显示 **Install AI tool**。新建对话时，同一服务器、端口和用户名下的多条 SSH 配置共用一个 **AI tools…** 入口，每个工具沿用自己的连接。工具菜单会根据安装和登录状态显示 **Install**、**Sign in** 或 **Connect**。使用本地模型时，即使未登录提供商，也可以选择 **Connect** 连接 OpenCode。Gate 会保留草稿和工作目录，连接成功后选中该工具。点击 **Sign in** 在内置终端完成工具自己的登录流程。Pi 用户输入 `/login` 选择提供商，完成后输入 `/quit`。

账号 Gate 以该 SSH 用户的身份运行各工具的官方安装脚本。脚本使用默认目录，可能会修改 Shell 配置。Gate 会复用已有工具，安装后重新检查可执行文件。更新共用的安装也会更新终端里的 CLI。安装工具时，服务器需要能联网，并提供 curl、tar 和安装脚本所需的 Shell。Pi 需要 Node.js 时，Gate 可以自动下载并校验运行时。

安装期间可以关闭弹窗，重新打开 **AI tools** 查看进度或重试。Gate 会验证新程序并检查工具是否空闲，再切换执行路径，旧版本保留在磁盘上。也可以按以下方式手动配置。

- 支持 `codex app-server daemon` 的 **Codex CLI**（已验证 `0.171.0`）。SSH 服务器需允许 Unix socket 转发，无需公开 Codex 端口。
- **[支持 ACP 的 Antigravity CLI](https://antigravity.google/docs/ide/extensions/acp/)**（已验证 `agy 1.5.16`）。用同一 SSH 账号运行 `agy acp --login`。如果 macOS 本地登录后 ACP 仍提示登录，[检查 SSH 会话能否访问登录钥匙串](https://antigravity.google/docs/cli/troubleshooting/)。
- **[支持 ACP 会话列表和加载的 OpenCode CLI](https://opencode.ai/docs/cli/acp/)**（已验证 `1.1.51` 和 `1.19.6`）。在该服务器配置模型提供商或运行 `opencode auth login` 登录。
- **[Qoder CLI](https://docs.qoder.com/cli)**（已验证 `1.1.107` 和 Qoder Agent SDK `1.0.61`）。在目标 SSH 账号下运行 `qodercli login` 登录。
- **[Claude Code](https://code.claude.com/docs)**（已验证 `2.1.333` 和 Claude Agent SDK `0.3.337`）。在目标 SSH 账号下运行 `claude auth login` 登录，无需 ACP 适配器或 Node.js。
- **[Pi 编程助手](https://docs.pi.dev/latest/quickstart)**（已验证 `1.7.0`）。在 SSH 服务器上配置模型提供商。请等原终端的工作结束后再从 Gate 继续同一会话。

## 安全与数据存储

- **访问认证**：所有 HTTP API 和 WebSocket 升级均需实例 token。浏览器登录后签发 30 天 `HttpOnly` Cookie，登录过期时在当前页面弹出 **Sign in again** 并在重新验证后恢复对话；可通过 **Sign out** 退出。
- **网络部署**：可信内网之外请使用 HTTPS 访问浏览器与远端 Gate。反向代理需保留浏览器 `Host` 请求头并正确转发 WebSocket 升级请求。
- **账号 Gate（各服务器上的 `~/.gate/account-v1`）**：保存该账号的工具连接、显示偏好、定时任务和 Todo，只监听通过你的 SSH 连接访问的用户私有 Unix socket。
- **本地数据（`~/.gate/gate.db`）**：保存 SSH 连接配置、远端 Gate 地址与 token、目录过滤规则、Gate 归档、定时任务与自定义显示名；会话历史始终由原生工具保管。更多架构与状态细节见 [Session 说明](docs/session-monitor.md)。

## 开发

源码开发使用 **Bun 1.4.5** 运行 Gate 后端（CI 同时验证 Node.js 20+ 兼容性）。

```bash
npm install
npm run dev                             # 前端 :5173，Bun 后端 :3030
npm run build
npm run test:bun --workspace=server     # 使用 Bun 1.4.5 运行后端测试
npm test                               # 使用 Node 快速运行后端测试
npm run lint --workspace=client
npx playwright install chromium webkit
npm run test:core                       # 先构建，再跑 Chromium 和 WebKit 核心回归
bun tools/browser-smoke.mjs             # 需先 build（或 npm run test:ui）
npm run verify                          # 依次运行 lint、Node 测试、构建、核心回归和完整浏览器冒烟测试
```

每条核心用例都启动独立的 Gate，使用内存数据库和模拟的 Codex RPC 对端。改动涉及前后端交互时，在
`tools/regression/` 补充对应场景。可用 `npm run test:core -- --project=webkit -g "approval"` 单跑审批用例，
用 `npx playwright show-trace <trace.zip 路径>` 回放失败过程。

发往 `main` 的 PR、合并队列和版本标签都会触发回归测试。在 GitHub 的 `main` 分支规则中将
`regression` 设为必需检查，即可阻止未通过测试的 PR 合并。CI 会保留失败时的跟踪文件和截图 7 天。

在本地打包并校验当前系统／架构的独立 Bun 分发包：

```bash
npm ci && npm run build
python3 packaging/build.py dist/standalone
python3 packaging/check.py dist/standalone/gate-bun-linux-x64.tar.gz
```

源码运行的 Gate 只会用 `dist/standalone`（或 `GATE_STANDALONE_DIR`）里的构建部署账号 Gate。服务器用到其他平台时，用 `--targets` 一并构建，例如 `python3 packaging/build.py dist/standalone --targets linux-arm64,darwin-arm64,darwin-x64`。Gate 会换上 Bun 官方发布的对应平台运行时，并按 Bun 公布的校验值核对。

本地测试未发布的安装脚本或更新流程时，可用本地 HTTP 服务托管 `dist/standalone` 目录并通过 `GATE_RELEASE_BASE` 指定地址。

技术栈：React、TypeScript、Vite、Tailwind、Ghostty Web（前端）· Bun / Node.js、Express、`ssh2`、`ws`、SQLite（后端）。
修改代码前请阅读 [AGENTS.md](AGENTS.md) 和 [LESSONS.md](LESSONS.md)。
