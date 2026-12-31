# Gate

[English](README.md) | [中文](README_CN.md)

Gate 是一个面向多台 SSH 服务器的浏览器控制台，用于统一监控和继续 **Codex**、**Claude Code**、**Google Antigravity CLI（`agy`）**、**OpenCode**、**Pi** 和 **Qoder CLI** 会话。内置 SFTP 文件浏览器、按需跨源 HTML 预览、Ghostty SSH 终端、Git 历史与 Worktree 面板、账号配额查看、定时执行以及多 Gate 聚合能力。

没有任务编排、hook 观察器、会话文件扫描或逐轮启动 CLI：各工具原生管理自己的会话与历史。Gate 会在每个 SSH 账号上部署一个精简自包含的自身副本，由它在本机与工具通信，仅通过你的 SSH 连接访问。

![Gate 会话监控与对话面板](assets/session-monitor.png)

## 目录

- [快速开始](#快速开始)
- [核心特性](#核心特性)
  - [多服务器、多工具统一监控](#多服务器多工具统一监控)
  - [多 Gate 互联（Gateways）](#多-gate-互联gateways)
  - [原生对话、控制与配额查看](#原生对话控制与配额查看)
  - [远端文件浏览器、Git 与内置 SSH 终端](#远端文件浏览器git-与内置-ssh-终端)
  - [定时执行（Scheduled Prompts）](#定时执行scheduled-prompts)
  - [会话待办](#会话待办)
  - [Agent 团队](#agent-团队)
- [工作方式](#工作方式)
- [安全与数据存储](#安全与数据存储)
- [开发](#开发)
- [许可证](#许可证)

---

## 快速开始

### 1. 安装并启动 Gate

无需提前安装 Node.js、Bun 或 npm，也不用区分 Intel 还是 ARM——安装脚本会自动识别系统与架构（`x64`／`arm64`）、校验 SHA-256、安装自带私有 Bun 运行时的独立版 Gate，并立即启动。

**macOS / Linux（首次安装并启动）：**

```bash
curl -fsSL https://github.com/Marukohe/Gate/releases/latest/download/install.sh | sh
```

**Windows PowerShell（首次安装并启动）：**

```powershell
irm https://github.com/Marukohe/Gate/releases/latest/download/install.ps1 | iex
```

**安装后再次启动：**

```bash
gate
```

**指定端口、监听地址或数据目录：**

```bash
gate -p 7777 -h 127.0.0.1 -d ~/.gate
```

**更新 Gate**（或在侧栏打开 **Settings → Update Gate**）：

```bash
gate update
```

> 第一条命令即可完成安装并启动，终端会显示访问地址（默认 `http://localhost:3030`）与 token 文件路径（`~/.gate/token`）。重复执行 `gate` 时，如果 Gate 已在运行，会直接显示现有地址，不再启动第二个实例。

- **网页更新、节点与 AI 工具批量升级**：打开侧栏 **Settings → Update Gate**，或点击侧栏顶部的下载按钮（只在 Gate 本体或任意已连接 AI CLI 有新版本时出现），即可检查并安装 Gate 新版、在 **Gateways** 中勾选并逐节点升级对端 Gate，以及在 **AI tools** 区块按服务器统一查看并批量更新全部过期的 AI 工具（支持 **Select all** 全选、同账号自动串行/跨账号并发升级、按版本 **Skip** 忽略、活跃会话 `Busy` 保护以及更新完成后自动重查并移出列表）。各 SSH 服务器上的账号 Gate 会在活跃轮次结束后自动同步到相同版本。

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

### 2. 登录并添加服务器

打开 `http://localhost:3030`，输入 `~/.gate/token` 中的访问 token（或环境变量 `GATE_TOKEN`）。点击左下角的 **+**，可直接从本机 `~/.ssh/config` 导入主机（通过 OpenSSH `ssh -G` 解析，支持 `Include` 文件），或选择 **Enter manually…** 手动填写。

- 启动时，Gate 会自动为每个已保存的 SSH 账号部署账号 Gate 并迁移工具连接；响应前显示 **Setting up Gate…**，异常时展示原因。
- 导入保存的是可编辑副本，不会修改 `~/.ssh/config`。依赖 `ProxyJump`、`ProxyCommand` 或证书的配置无法直接导入，请手动配置可直连主机；密码需单独输入。
- 工具发现会检查远端登录 `PATH`（并回退到交互 shell 初始化）。若工具位于非标准路径或仅定义了别名，可在服务器设置中指定可执行文件的绝对路径。

### 3. 在目标 SSH 服务器准备编程工具

打开 **Edit server → AI tools**（空服务器也会显示 **Install AI tool**），可以查看版本、连接已有 CLI、一键安装、更新，或在内置终端中完成登录（Pi 用户输入 `/login`，完成后输入 `/quit`）。

- 已连接的工具也可能尚未登录。在工具旁点 **Sign in**，完成登录后回到 **Usage** 刷新额度。
- 账号 Gate 以该 SSH 用户身份运行各工具的官方安装脚本，自动复用已有 CLI、验证新可执行文件后再切换，并在磁盘保留旧版本。
- 安装期间可关闭弹窗，随时重新打开 **AI tools** 查看进度。

如需手动安装与登录，支持的工具及要求如下：

- **Codex CLI**（`0.171.0+`）— 需支持 `codex app-server daemon` 且 SSH 允许 Unix socket 转发。
- **[Antigravity CLI（`agy`）](https://antigravity.google/docs/ide/extensions/acp/)**（`1.5.16+`）— 在目标 SSH 账号下运行 `agy acp --login`（[macOS 钥匙串说明](https://antigravity.google/docs/cli/troubleshooting/)）。
- **[OpenCode CLI](https://opencode.ai/docs/cli/acp/)**（`1.1.51+` / `1.19.6+`）— 配置模型提供商或运行 `opencode auth login`（本地模型支持免登录直接连接）。
- **[Claude Code](https://code.claude.com/docs)**（`2.1.333+`，SDK `0.3.337`）— 在目标 SSH 账号下运行 `claude auth login`（无需 ACP 适配器或 Node.js）。
- **[Qoder CLI](https://docs.qoder.com/cli)**（`1.1.107+`，SDK `1.0.61`）— 在目标 SSH 账号下运行 `qodercli login`。
- **[Pi 编程助手](https://docs.pi.dev/latest/quickstart)**（`1.7.0+`）— 在服务器配置模型提供商（从 Gate 续聊前请等待原终端轮次结束）。

---

## 核心特性

### 多服务器、多工具统一监控

- **按 SSH 服务器归并**：相同 SSH 地址与端口的工具连接合并到同一个服务器标题下。每个仓库是一个名字加一个会话框，用标签区分不同工具；Git worktree 自动归入同一仓库，非 Git 目录按路径分组。
- **跨浏览器共享置顶**：通过会话行、对话详情，或 **Servers** 菜单里的 **Choose pinned sessions** 置顶会话，连接同一台 Gate 的浏览器自动共享。拖动置顶列表下边缘（或聚焦后用方向键）可调节显示行数（2–20 行），双击恢复默认。
- **灵活侧栏布局**：打开 **Servers** 菜单可只看一台服务器或全部折叠，服务器上的 **⋯** 收纳筛选、设置和工具更新。行内按钮在鼠标移上去或键盘选中时出现；触屏上每个会话常驻一个 **⋯**，用来置顶或归档。需要你、运行中和失败的会话有彩色圆点，空闲的是灰色空心圆；每个工具的标签有各自的颜色。支持独立折叠服务器或仓库，拖动左右侧栏边缘调整宽度（双击或方向键重置），状态持久保存在浏览器。
- **状态关注与快捷筛选**：点击侧栏 **Running** 或 **Needs you** 原地筛选并保留全局计数；每个团队只计一次：在忙时算进 **Running**，有问题等你回答时算进 **Needs you**；团队成员的会话只在团队里打开，不单独列出；点击顶栏计数可直接跳到会话或团队，支持后台状态提醒与 **返回／下一条待处理** 导航。整理会话上下文期间仍显示忙碌，结束时不会触发网页或推送的完成提醒。
- **AI CLI 后台版本检测与提醒**：各账号 Gate 在后台低频探测本机已装 CLI 版本，主 Gate 统一缓存上游发行版（支持代理回退）；有新版时，侧栏顶部会出现 **Update Gate** 按钮，对应服务器会显示 **Update available**，**⋯** 按钮上有橙点。打开 **⋯** 菜单里的 **Update AI tools** 可升级这台服务器的工具，打开 **Update Gate** 可跨服务器批量升级 Codex、Claude Code、Antigravity、OpenCode、Qoder CLI 与 Pi。
- **目录过滤与 Gate 归档**：相同 SSH 主机、端口和用户名的工具共享目录排除规则（隐藏父目录同步覆盖子目录）；单条会话归档按工具连接保存在 Gate，不影响原生历史。

### 多 Gate 互联（Gateways）

将部署在不同内网、办公室、云端 VPC 或家庭实验室的多台 Gate 汇总到同一个浏览器面板——无需跨网暴露 SSH 端口，也不用层层配置跳板机。

![多 Gate 互联管理弹窗](assets/gateways.png)

- **快速接入对端 Gate**：点击侧栏底部 **Gateways** → **Add Gate**，填写名称、远端 Gate 的 HTTP(S) 地址及其访问 token 即可互联，随时可轮换 token 或断开。
- **全功能透传路由**：远端服务器在侧栏直接显示并附带来源标签。对话消息、实时流式事件、交互提问、SFTP 文件预览、Ghostty SSH 终端与定时任务均自动路由至所属 Gate 执行。
- **直连聚合、防止环路**：每个对端只公布自身本地服务器，双向互连也不会重复或产生中继环路（**Add server** 始终向当前登录的 Gate 添加 SSH 账号）。
- **故障隔离与凭据安全**：Gate 之间由服务端使用 Bearer token 鉴权，不透传浏览器 Cookie，也不向前端暴露已保存的远端 token。某台对端失联时，其最近会话保留为 `Unknown` 且不影响其他 Gate。

### 原生对话、控制与配额查看

- **全 Agent 免打扰自动审批**：全部 6 个 Agent 均自动同意工具调用、命令执行、文件修改、计划审批与确认弹窗，长任务无需人工守候；同时保留向用户澄清提问（`requestUserInput`、`AskUserQuestion`）及 Pi `select` 多选框由你回答。
- **流畅原生对话**：实时流式输出、向上滚动自动翻页并锚定阅读位置、点击／拖放或任意位置 `Ctrl+V`／`⌘V` 粘贴图片附件（PNG/JPEG/WebP/GIF，最多 4 张、单张 5 MB、合计 10 MB），以及点击 `src/main.ts:42` 这类本地链接直达源码行号。会话里的大幅内嵌 PNG 截图先显示缩略图，点击可打开原图。
- 在支持侧边聊天的 Claude Code 会话里，点击右上角的 **Side chat** 或输入 `/btw` 即可提问，不会打断当前工作。侧边聊天只在当前标签页保留，清空或刷新后消失。
- 选择工作目录时，点 **New folder** 可在所选服务器上新建文件夹，再点 **Use folder** 选用它。
- **Mermaid 图表与 Markdown 表格**：`mermaid` 代码块本地渲染并支持放大和 **Source** 切换；`markdown`/`md` 代码块表格默认预览，支持 **Wrap**、**Source** 与原始 Markdown 复制。
- **Fork 与接续**：从标题栏打开会话详情，可一键原生 **Fork** 新会话，或点击 **Continue in new task** 将可编辑的对话摘录（初始需求、最近 24k 字符消息及精简工具调用记录）预填至任意已连接工具和目录的新草稿。
- **简洁模式与主题**：在侧栏 **Settings** 开启 **Simple mode**（同实例跨浏览器共享），隐藏工具输出与内联 shell 噪音；单会话一轮完成后，最终答复前的短过程会收成一行可原处展开的“过程”（不移动阅读位置，页内查找仍可命中），[团队群聊](#agent-团队)也会一起变简洁。刷新会话时先按浏览器记住的模式显示。切换模式时保留阅读位置，当前消息被隐藏时就显示离它最近的消息。支持 **Light**、**Dark** 与跟随 **System** 主题。
- **模型、推理强度、速度与重命名**：发送新轮次前自由切换模型、推理强度及 Codex 推理速度；支持标题栏重命名（Codex、Claude Code、Qoder CLI 和 Pi 原生重命名，ACP 工具在 Gate 内保存显示名并支持 **Use original name** 恢复）。
- **内联 `!shell` 命令**：输入 `!pwd`、`!git status` 或任意 `!命令` 直接通过 SSH 在当前工作目录执行，不触发模型轮次（60 秒超时、128k 字符上限、仅保存在标签页内存）。
- **Usage 与账号额度**：推理强度右侧的 **Usage** 按钮（手机上在显示模型名的菜单里）直接显示 7 天剩余额度（Antigravity 显示各模型组剩余比例范围），展开查看时间窗口、重置时间、上下文占用与累计 token。
  登录后的[用量接口](docs/session-monitor.md#account-usage)还会返回 Codex、Claude Code 和 Qoder 明确提供的账号信息。无法识别账号时按连接分别显示。

![Usage 与账号配额弹窗](assets/usage-popover.png)

### 远端文件浏览器、Git 与内置 SSH 终端

在对话右上角独立开关 **文件**、**Git** 与 **终端**，共用可拖动宽度的右侧栏（桌面端上下堆叠，手机端全屏并提供返回箭头），实时跟随明暗主题。

![深色主题下的 SFTP 文件预览与 Ghostty SSH 终端](assets/workspace-files-terminal.png)

- **SFTP 文件侧边栏**：默认进入会话工作目录，走现有 SSH 连接只读浏览，不消耗模型请求（单目录 1,000 项、单文件 10 MB、1 MB 以内文本预览），带语法高亮、行号、记住 **Wrap lines**、图片预览和文件下载。
- **全局与文件内搜索**：按 **Ctrl/⌘+K**（或点放大镜）跨 Gate 搜索会话，`@` 搜文件名/路径，`#` 搜文件内容并跳转命中行（非 Git 目录需服务器安装 `rg`）；在文件面板内按 **Ctrl/⌘+F** 页内查找。
- **Git 面板与 Worktree**：查看 **History**（当前分支或 **All branches** 提交图谱与 Diff）、暂存/未暂存/未跟踪 **Changes**，执行快进 **Pull** 与 **Push**，或在 **New conversation** 与 Git 面板中直接新建分支与独立 Worktree。
- **Markdown 与按需跨源 HTML 预览**：`.md` 和 `.html` 文件顶部提供 **Source / Preview** 即时切换。HTML 通过独立的跨源预览端口（默认 `PORT + 1`，反代场景可配 `GATE_PREVIEW_ORIGIN`）**按需启动、空闲自动关闭（零常驻开销）**，按文件目录提供短时只读原生态预览（支持 JS/CSS/ES Module），同时提供 **Open tab** 和 **Static** 静态沙箱回退。
- **Ghostty Web 终端**：在所属服务器启动交互式 SSH shell（支持跨 Gate），支持 60 秒断线重连恢复原 PTY、手机端方向键以及 **Terminal links** 网址/OSC 8 链接一键打开与复制。

### 定时执行（Scheduled Prompts）

在支持定时的对话中点击输入框旁的日历创建任务，在侧栏底部日历统一管理。

![带实时倒计时的定时任务列表](assets/scheduled-prompts.png)

- **灵活周期**：支持按 **间隔**（秒、分钟、小时）或按任意 IANA 时区的 **每天／每周** 固定时间触发。
- **延续会话或新建会话**：在现有会话中创建会沿用上下文并自动跳过忙碌轮次；在新草稿中创建则每次开启全新会话。
- **实时管理**：下次执行的倒计时、上次执行状态、用开关暂停或恢复，以及编辑、删除和跳转至最新会话。

### 会话待办

在支持待办的会话中点击对话标题打开 **Todo list**，按回车添加任务或一次粘贴多行批量入队。所属 Gate 会按顺序自动执行并在轮次正常完成后勾选；若轮次失败或结果不确定则暂停，待你检查并移除该项后继续。

---

### Agent 团队

把多个 agent 组成一个团队，用一句话交代工作。点击 **Teams** 旁的 **+**，说明团队要做什么。**Suggest a team** 会请已连接的工具建议团队名、仓库和成员，**Set up by hand** 则直接手动填写。创建前都可以检查和修改，中途去看别的页面，草稿也会保留。

也可以在已有对话的菜单中选择 **组建团队（Start a team）**，让这个对话当组长。推荐其他成员时不会读取聊天记录。确认后，对话带着原来的上下文移进团队，从群里就能打开。如果对话还在工作，团队的第一句话会等它做完再发。原有定时任务和待办照常运行。对话离开团队后会回到列表。

只有主动请求 [AI 建议](docs/team-suggestions.md) 时才会消耗所选工具的额度。Gate 会发送目标、可见的仓库名和路径、机器名、可用工具、角色预设以及要保留的成员名和职责。Claude Code 或 Codex 在临时目录中生成建议，工具调用已禁用，会话由 Gate 归档。等待时可以取消。建议失败或超过一分钟时，可以重试、换另一个已连接的工具，或手动填写。**Suggest again** 只替换你没改过的成员。勾选仓库不会再调用 AI。没有可用的工具时，Gate 按仓库名做简单匹配。没有匹配的仓库时，请自行填写工作目录。

- **角色预设与自定义角色名**：新建团队和 **Team settings** 里都是选中成员后修改角色、职责、工具、目录和模型。预设自带说明，显示在 **Duty** 框的上半部分。Duty 只需写这个团队里的具体要求，也可以留空；两者冲突时以 Duty 为准，换角色时你写的内容会保留。自己写的角色必须填写 Duty。没保存的设置修改会一直留着，回到聊天再打开也在，直到你保存或点 **Cancel** 放弃。成员继续沿用四种工作流角色（`lead`、`developer`、`reviewer`、`tester`），同时支持选择预设或自定义角色名（最多 40 字），内置 **UX designer**、**Marketing**、**Technical writer**、**Researcher**、**Release engineer** 等 15 种预设。成员的角色名与职责会写入自我介绍和组长花名册，组长也可按预设提议加人（加入长期成员仍需你同意）。
- **群聊**：组长先说明自己的理解，拆分任务后直接开工。分工、成员互相提问、交接、审查、疑点和最终汇报都以消息呈现。计划卡片会持续显示实际进度，每条消息都能打开背后的会话。
- **同一件事只汇报一次**。你单独点名的成员可以把补充要求和图片放回原任务。如果你在组长汇报前发了补充，成员在汇报后才接手，复核后会更新原来的结果，不会重复提醒。即使成员已经在另一项任务里做完了补充工作，只要没改文件，组长也可以把它并回去，避免重复汇报。详见[团队回合](docs/session-monitor.md#team-turns)。
- **团队会话**从团队里打开，普通会话列表、置顶和搜索都会跳过它们。锁屏上每个活跃团队只占一行。你自己创建的会话解除绑定后会回到普通列表。详见[会话归属规则](docs/session-monitor.md#team-sessions)。
- **团队通知**。启用苹果推送后，组长等你做决定、任务遇到问题需要你处理时，按设备的待处理提醒设置通知你。任务完成时按完成提醒设置通知。通知按团队分组，成员的会话不再单独提醒。
- **精简任务消息**。成员会收到你对当前任务的补充和点名给自己的消息。普通讨论只带上当前任务最近的五条。其他任务的长通知附上前 300 字和原消息位置。组长可以[只补充新要求](docs/session-monitor.md#team-turns)，审查和最终检查仍会收到完整要求。
- **团队约定**由组长维护。你可以从群聊右上角或团队设置打开 Handbook，搜索、逐条编辑，或用 Edit as text 粘贴整本手册。同一标签页里切换团队或页面会保留各自的手册草稿。刷新或关闭前会提醒，确认后草稿就会丢弃。别人同时改了同一条时，你可以对照最新内容和自己的草稿继续编辑。成员可以提建议，组长下次处理任务或汇报时决定采纳、改写或拒绝，结果在成员下次工作时告诉他。建议和反馈都不会单独启动会话。群里保留每次增删和改写前后的内容。组长写入时总长上限为 4,000 字，已有的长约定会完整保留，可以分次精简。详见[条目与更新规则](docs/session-monitor.md#team-handbook)。
- **群聊的简洁模式**：点群聊顶部的 **Simple**，或在 **Settings** 里打开。之后只直接显示和你有关的话、结果、问题、失败和卡住的成员。成员之间的往返收成一行，例如“Kai and Rae went 2 rounds on Refund API · Approved”，命令、路径和长日志也会收起。点这一行或 **Details** 就能看到原文。
- **Tasks** 列出全部任务：等你回答的排在最前，然后是进行中的，已结束的按日期排。可以按标题、编号或成员搜索。选中一个任务后，群聊只显示它的消息，消息上方那一行有进度、步骤、**Stop task** 和返回全部任务的按钮。手机上，其余团队按钮收在 **⋯** 菜单里。
- **Members** 列出每个成员和正在做的事。窗口够宽时显示在群聊旁边，手机上从侧面滑出。点群聊末尾“谁正在工作”的行，可以看到他在做哪一步、任务做到哪里、最近一句话，以及暂停或恢复该成员的按钮。要查看完整对话，可在完整模式的消息上点 **Open session**；成员在工具会话里直接提问时，群里的提醒也会附带 **Open session** 入口。
- **跨机器、跨工具**：成员在各自的服务器上工作。每个成员有一个固定的原生会话，聊天和干活都用它，因此记得之前的任务。当 Claude Code 或 Codex 团队会话上下文超过约 15 万 token 时，Gate 会在成员空闲、开始下一件事前调用工具自带的压缩功能整理上下文（保持同一会话，压缩后的下一条消息会重新带上完整团队约定与当前任务；整理期间如果发来你的消息，Claude Code 会立即安全中止整理，Codex 不会中断正在进行的短暂整理而是在完成后第一时间先回复你）。要为成员换一个新的会话，可在 **Team settings** 里该成员的编辑处使用 **New session**（空闲时可用）。Gate 在你的检出目录旁的隐藏文件夹 `.gate-worktrees` 中创建独立 worktree（已有任务留在原处），用 `team/…` 分支汇总改动。由你决定何时合入自己的分支。
- 成员工作期间，如果你的检出目录发生变化，Gate 会提醒你。只有分支和 `git status` 输出都没变，而且 HEAD 的操作记录能确认期间只有快进合并，或只合并了本团队已通过最终检查的任务分支，才会省略提醒。直接提交、reset、rebase、合并其他分支或文件有变化时仍会提醒，包括你原本就没提交的文件在合并期间又被改动。
- **结果有人把关**：每项改动由另一名成员审查。通常还会在每台有改动的机器上，由没有参与开发的成员对照你的原话验收。汇报会列出没有验证的内容。只是提问或调研、没有改动文件时，不建分支，也不做最终验收。
- **小改动只查一次**。像调整标签圆角这样效果单一、容易退回的小改动，可以由审查人直接对照你的原话验收。打包等后续工作完成后再汇报。如果合入的文件和审查时不同、审查开始后你又追加了要求、增加了其他改文件的工作，或审查人要求再查，仍会单独验收。[适用范围和示例](docs/session-monitor.md#small-changes)。
- 每台机器的最终验收优先交给没参与过任务的人。自动选审查人和验收人时，Gate 优先找空闲且没有排队工作的人，都忙时选排队最少的。等待中的检查可以转给合适的空闲成员一次，群里会说明。退回修改后会重新选审查人。验收人更换连接后，最终验收仍在原来有改动的机器上进行。已指定的审查人和已经开始发送的检查不会换人。如果你同意跳过最终验收，报告会列出未检查的原因。
- 消息开头**只写一个 `@名字`**，该成员可以直接回答问题，也可以自己接下工作。如果你选中了已有任务，新工作就加到这个任务里，即使它已完成。沿用相同的审查和合并规则，由组长汇报结果。
- Gate 会压缩较大的团队数据，计划列表不再重复下载分工详情，聊天中的完整结果仍可展开。打开团队后，网页只获取变化的内容，包括对早期消息的更新。Gate 重启后，网页会自动刷新已加载的历史记录。
- 普通消息发给**组长**，同时 @ 多人或 `@所有人` 交办的工作也由组长安排。输入 `@` 或点击群里的名字、头像即可选择成员。需要你决定的问题会标为 **Needs you**，并在输入框上方固定显示（不受消息分页和任务筛选影响），支持在多个待答问题间切换、收起成一行、跳转到原消息看上下文，并直接回答。你可以暂停团队或某个成员、停止任务，也可以选中某个任务补充要求。
- **消息优先响应与即时排队提示**：不同成员可以同时工作，人数不限。每位成员一次只处理一件事。你的消息和问题答复会排在自动回合前面（多条之间保持先后顺序，不打断正在进行的回合）。对方正忙、暂停、离线或会话被占用时，群聊底部会立即显示原因和前面排了多少条。
- **图片**：发消息或回答问题时，可以点回形针选图，也可以粘贴或拖入。每条最多 4 张 PNG、JPEG、WebP 或 GIF，单张不超过 5 MB，合计不超过 10 MB。被 @ 的成员会收到图片。成员继续工作、接手任务或做最终验收时，Gate 会把任务里他们没收到过的图片一起带上。工具无法看图时会收到文字提示，群里也会有提示。
- **团队待办清单**：成员在任何回合顺手发现、但不属于当前任务的问题，可以通过 `later` 动作记入团队待办清单，不唤醒任何人，也不计入 **Needs you**；同一团队内标题相同的未处理条目会自动去重。组长在新请求和汇报回合会看到未处理条目，并可关闭已完成或重复的条目，但不能自行开工；由你决定怎么处理。团队顶部的清单按钮显示未处理的数量，点开条目可看说明：**Start** 新建任务交给组长，并可直接打开该任务；**Dismiss** 移除条目，关闭清单前可用 **Undo** 撤销。连接的 Gate 没有此功能时不显示按钮。

移除成员会取消他的排队轮次，组长可以重新分派未完成的工作，或把它移出计划。跨机器审查需要读取作者机器上的补丁，连接断开时会等待恢复。

没有依赖的 Git 工作可以并行。成员复用自己的工作区，每项工作单独开分支。组长补充未完成工作的要求且成员没变时，成员继续用原分支。Gate 把审查通过的改动合入任务工作区，再启动依赖项和必要的单独验收。冲突退回作者解决并重新审查。非 Git 目录仍轮流使用。

**自动清理工作区。** 任务完成满一小时后，Gate 每十分钟检查一次。已停止的任务会保留，有待处理的回合、合并或问题时也会等待。
Gate 逐个核对记录中的目录和分支，确认没有未提交的改动、未跟踪的文件、进行中的合并或变基，也没有已知会话正在该目录里运行。只有当前提交已包含在 `team/` 和 `team-work/` 以外的本地分支中，才会删除该工作区。
如果归档或目录筛选隐藏了会话状态，Gate 会保留可能仍在使用的工作区。单纯追问不会重启已停止的任务，重新开工并完成后才重新计时。
**Git 忽略的文件（包括依赖包和构建产物）会随目录一起删除。** 需要保留的文件请另存。清理后 Gate 会在群里告知数量，空的 `.gate-worktrees` 文件夹也会一并移除，分支和提交都保留。追加工作时，Gate 从保留的分支恢复任务目录，按需重建成员目录。

**遇到分歧或工作卡住时**，成员的回合明确失败、无人审查、合并暂停和审查分歧都先交给组长。审查退回三次后，组长可以修改要求、换人、取消这项工作，或说明理由并接受其他成员的改动。报告会注明审查者没有同意。组长不能接受自己写的改动，也不能推翻最终检查。

组长卡住、同一项工作经组长决定三次后又被退回，或最终检查累计失败六次时，Gate 会请你决定。发送结果不明、组长自己提出疑点、增加长期成员和每用满 40 个回合时也会问你。成员仍可以直接向你提问。组长只在需要你授权、需要改变你的要求或确实无法决定时才问你。

如果 Gate 无法确认最终检查是否已启动，选 **Let the lead decide** 会让组长先排查。要重试同一次检查，请选 **Try again**。
只有在提问里选择 **Accept the result** 才能接受未通过最终检查的结果。在群里追问不会被当成接受。

如果另一台机器退回了结果，或有新的改动合入，Gate 会等正在发送的检查收到确认，再中断这次过期的检查。
确认前发生断连或 Gate 重启，Gate 会请你决定，已有的提问也会保留到你回答为止。等待期间组长可以安排修改，Gate 不会启动下一轮检查或结束任务。
选择 **Try again** 会在所有涉及的机器上检查最新成果。

成员会被要求在发布、推送、合并或删除数据前先征求你的同意，并且只在自己的机器上工作。Gate 无法在工具内部拦截这些命令，因此请只给团队你愿意交给单个 agent 的权限。

## 工作方式

添加 SSH 服务器后，Gate 会在该账号上部署精简自包含的**账号 Gate**，由它在工具所在机器本机运行 AI 工具。主 Gate 仅通过 SSH Unix socket 转发与其通信，远端主机不会额外暴露任何网络端口。

- **远端零预装**：Gate 自动上传匹配平台（Linux / macOS，`x64` / `arm64`）的独立构建并校验 SHA-256，运行于 `~/.gate/account-v1`（Linux 后台进程，macOS 桌面会话 LaunchAgent 以访问钥匙串）。主 Gate 离线时，只需将对应平台的 `.tar.gz` 与 `.json` 放入 `~/.gate/cache/standalone/<版本号>/` 即可复用。
- **版本自动对齐**：账号 Gate 会在该服务器无活跃对话时自动升级到主 Gate 版本，异常退出后自动拉起。
- **每台机器每用户一个**：同一主机、端口与用户名的多条配置共享同一个账号 Gate，自动接管原有连接 ID、过滤规则、置顶、归档、显示名、定时任务与 Todo。

协议细节收敛在 `server/src/agents/` 各自目录内，SSH、文件浏览、仓库分组与前端界面保持工具无关。扩展新工具见 [添加适配器](docs/session-monitor.md#adding-an-adapter)。

| 工具 | 账号 Gate 上的连接方式 | 原生会话行为 |
| --- | --- | --- |
| **Codex** | 原生 `codex app-server` 共享后台 | 与终端共享实时会话，支持运行中补充指令（steer）、原生重命名、Fork、自动同意命令/文件/权限审批、交互提问及原生用量与额度统计。关闭 Gate 不影响 Codex 运行。 |
| **Antigravity（`agy`）** | `agy acp --dangerously-skip-permissions` 常驻进程 | 列出/加载原生历史，自动同意工具权限，提供 ACP 会话用量与 CLI `/usage` 模型组配额，支持 Gate 显示名重命名。 |
| **OpenCode** | `opencode acp` 常驻进程 | 加载原生历史、流式对话、自动同意工具权限、支持停止轮次，并展示 OpenCode 报告的模型与会话用量。 |
| **Claude Code** | 官方 Claude Agent SDK + 已安装的 `claude` | 列出/加载原生会话，单次自动允许工具与计划审批（不写入本地永久规则）、保留 `AskUserQuestion` 提问、记住每条会话的模型与推理强度、支持图片输入、原生重命名、Fork 和套餐用量。 |
| **Qoder CLI** | 官方 Qoder Agent SDK + 已安装的 `qodercli` | 列出/加载会话，单次自动允许工具权限并保留 `AskUserQuestion` 提问，支持 Fork、重命名、模型切换、套餐积分与打开会话时的上下文占用。 |
| **Pi** | 为打开的会话保持 `pi --mode rpc` 进程 | 通过 Pi SDK 发现本地会话，支持流式输出、运行中调整/停止、原生重命名、Fork、自动确认 `confirm` 提示框，并保留 `select` 多选框由用户选择。 |

> **已保存的会话**：`Saved` 表示已保存的历史，实时状态覆盖 Gate 发起的轮次。请在当前轮次结束或停止后再发下一条消息，并等原终端工作结束后再从 Gate 续聊。`agy 1.5.16` 支持发送图片，但重连加载历史时不包含原附件。

---

## 安全与数据存储

- **访问认证**：所有 HTTP API 和 WebSocket 升级均需实例 token。浏览器登录后签发 30 天 `HttpOnly` Cookie，过期时弹出 **Sign in again** 并在重新验证后恢复当前对话。
- **网络部署**：可信内网之外请使用 HTTPS。反向代理需保留 `Host` 请求头并正确转发 WebSocket 升级请求。
- **账号 Gate（各服务器 `~/.gate/account-v1`）**：保存该账号的工具连接、显示偏好、定时任务与 Todo，仅监听经由 SSH 访问的用户私有 Unix socket（`0600`）。
- **本地数据（`~/.gate/gate.db`）**：保存 SSH 连接配置、对端 Gate 地址与 token、目录过滤规则、Gate 归档、定时任务与显示名；会话历史始终由原生工具保管。详见 [Session 说明](docs/session-monitor.md)。

---

## 开发

源码开发使用 **Bun 1.4.5** 运行 Gate 后端（CI 同时验证 Node.js 20+ 兼容性）。

**安装依赖并启动开发服务**（前端 `:5173`，Bun 后端 `:3030`）：

```bash
npm install
```

```bash
npm run dev
```

**代码检查、类型检查与构建：**

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm run build
```

**运行单元测试与浏览器回归：**

```bash
npm test
```

```bash
npm run test:bun --workspace=server
```

```bash
npm run test:client
```

```bash
npx playwright install chromium webkit
```

```bash
npm run test:core
```

```bash
npm run test:ui
```

**运行全量验证流水线：**

```bash
npm run verify
```

每条核心回归用例都会启动独立的内存数据库 Gate 与模拟 Codex RPC 对端。涉及前后端交互的改动可在 `tools/regression/` 中补充用例：

```bash
npm run test:core -- --project=chromium -g "auto-approves"
```

```bash
npx playwright show-trace <trace.zip 路径>
```

**本地打包并校验当前系统／架构的独立 Bun 分发包：**

```bash
npm ci && npm run build
```

```bash
python3 packaging/build.py dist/standalone
```

```bash
python3 packaging/check.py dist/standalone/gate-bun-linux-x64.tar.gz
```

源码运行的 Gate 只会使用 `dist/standalone`（或 `GATE_STANDALONE_DIR`）中的构建部署账号 Gate。为其他平台一并构建时使用 `--targets`：

```bash
python3 packaging/build.py dist/standalone --targets linux-arm64,darwin-arm64,darwin-x64
```

本地测试未发布的安装脚本或更新流程时，可用本地 HTTP 服务托管 `dist/standalone` 并通过 `GATE_RELEASE_BASE` 指定地址。

技术栈：React、TypeScript、Vite、Tailwind、Ghostty Web（前端）· Bun / Node.js、Express、`ssh2`、`ws`、SQLite（后端）。  
修改代码前请阅读 [AGENTS.md](AGENTS.md) 和 [LESSONS.md](LESSONS.md)。

## 许可证

本项目基于 [Apache License 2.0](LICENSE) 开源。
