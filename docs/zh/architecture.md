# 工作方式与安全

[文档](../../README_CN.md#文档) · [English](../architecture.md)

添加 SSH 服务器后，Gate 会在该账号上部署精简自包含的**账号 Gate**，由它在工具所在机器本机运行 AI 工具。主 Gate 仅通过 SSH Unix socket 转发与其通信，远端主机不会额外暴露任何网络端口。

- **远端零预装**：Gate 自动上传匹配平台（Linux / macOS，`x64` / `arm64`）的独立构建并校验 SHA-256，运行于 `~/.gate/account-v1`（Linux 后台进程，macOS 桌面会话 LaunchAgent 以访问钥匙串）。主 Gate 离线时，只需将对应平台的 `.tar.gz` 与 `.json` 放入 `~/.gate/cache/standalone/<版本号>/` 即可复用。
- **版本自动对齐**：账号 Gate 会在该服务器无活跃对话时自动升级到主 Gate 版本，异常退出后自动拉起。
- **每台机器每用户一个**：同一主机、端口与用户名的多条配置共享同一个账号 Gate，自动接管原有连接 ID、过滤规则、置顶、归档、显示名、定时任务与 Todo。

协议细节收敛在 `server/src/agents/` 各自目录内，SSH、文件浏览、仓库分组与前端界面保持工具无关。扩展新工具见 [添加适配器](../session-monitor.md#adding-an-adapter)。

| 工具 | 账号 Gate 上的连接方式 | 原生会话行为 |
| --- | --- | --- |
| **Codex** | 原生 `codex app-server` 共享后台 | 与终端共享实时会话，支持运行中补充指令（steer）、原生重命名、Fork、自动同意命令/文件/权限审批、交互提问及原生用量与额度统计。关闭 Gate 不影响 Codex 运行。 |
| **Antigravity（`agy`）** | `agy acp --dangerously-skip-permissions` 常驻进程 | 列出/加载原生历史，自动同意工具权限，提供 ACP 会话用量与 CLI `/usage` 模型组配额，支持 Gate 显示名重命名。 |
| **OpenCode** | `opencode acp` 常驻进程 | 加载原生历史、流式对话、自动同意工具权限、支持停止轮次，并展示 OpenCode 报告的模型与会话用量。 |
| **Claude Code** | 官方 Claude Agent SDK + 已安装的 `claude` | 列出/加载原生会话，单次自动允许工具与计划审批（不写入本地永久规则）、保留 `AskUserQuestion` 提问、记住每条会话的模型与推理强度、支持图片输入、原生重命名、Fork 和套餐用量。 |
| **Qoder CLI** | 官方 Qoder Agent SDK + 已安装的 `qodercli` | 列出/加载会话，单次自动允许工具权限并保留 `AskUserQuestion` 提问，支持 Fork、重命名、模型切换、套餐积分与打开会话时的上下文占用。 |
| **Pi** | 为打开的会话保持 `pi --mode rpc` 进程 | 通过 Pi SDK 发现本地会话，支持流式输出、运行中调整/停止、原生重命名、Fork、自动确认 `confirm` 提示框，并保留 `select` 多选框由用户选择。 |

> **已保存的会话**：`Saved` 表示已保存的历史，实时状态覆盖 Gate 发起的轮次。请在当前轮次结束或停止后再发下一条消息，并等原终端工作结束后再从 Gate 续聊。`agy 1.5.16` 支持发送图片，但重连加载历史时不包含原附件。

## 安全和数据

- **Agent 不等审批**：对所有支持的工具，Gate 都会自动同意工具调用、命令、文件修改和计划。Agent 拥有所添加 SSH 账号的全部权限，请使用权限合适的账号。
- **监听地址**：Gate 默认监听所有网络接口（`0.0.0.0:3030`）。只在本机使用时，用 `gate -h 127.0.0.1` 启动。
- **访问认证**：所有 HTTP API 和 WebSocket 升级均需实例 token。浏览器登录后签发 30 天 `HttpOnly` Cookie，过期时弹出 **Sign in again** 并在重新验证后恢复当前对话。
- **网络部署**：可信内网之外请使用 HTTPS。反向代理需保留 `Host` 请求头并正确转发 WebSocket 升级请求。
- **账号 Gate（各服务器 `~/.gate/account-v1`）**：保存该账号的工具连接、显示偏好、定时任务与 Todo，仅监听经由 SSH 访问的用户私有 Unix socket（`0600`）。
- **本地数据（`~/.gate/gate.db`）**：保存 SSH 连接配置、对端 Gate 地址与 token、目录过滤规则、Gate 归档、定时任务与显示名；会话历史始终由原生工具保管。详见 [Session 说明](../session-monitor.md)。
