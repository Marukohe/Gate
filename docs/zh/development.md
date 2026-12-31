# 开发

[文档](../../README_CN.md#文档) · [English](../development.md)

从源码构建需要 Node.js 20.19 及以上的 20.x 版本，或 Node.js 22.12 及以上版本。开发时用 **Bun 1.4.5** 运行后端。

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
npm ci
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
修改代码前请阅读 [AGENTS.md](../../AGENTS.md) 和 [LESSONS.md](../../LESSONS.md)。
