# Gateways

[文档](../../README_CN.md#文档) · [English](../gateways.md)

将部署在不同内网、办公室、云端 VPC 或家庭实验室的多台 Gate 汇总到同一个浏览器面板——无需跨网暴露 SSH 端口，也不用层层配置跳板机。

- **快速接入对端 Gate**：点击侧栏底部 **Gateways** → **Add Gate**，填写名称、远端 Gate 的 HTTP(S) 地址及其访问 token 即可互联，随时可轮换 token 或断开。
- **全功能透传路由**：远端服务器在侧栏直接显示并附带来源标签。对话消息、实时流式事件、交互提问、SFTP 文件预览、Ghostty SSH 终端与定时任务均自动路由至所属 Gate 执行。
- **直连聚合、防止环路**：每个对端只公布自身本地服务器，双向互连也不会重复或产生中继环路（**Add server** 始终向当前登录的 Gate 添加 SSH 账号）。
- **故障隔离与凭据安全**：Gate 之间由服务端使用 Bearer token 鉴权，不透传浏览器 Cookie，也不向前端暴露已保存的远端 token。某台对端失联时，其最近会话保留为 `Unknown` 且不影响其他 Gate。
