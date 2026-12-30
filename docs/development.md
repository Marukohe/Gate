# Development

[Documentation](../README.md#documentation) · [中文](zh/development.md)

Source development uses **Bun 1.4.5** for the Gate server (with Node.js 20+ compatibility verified in CI).

**Install dependencies & run dev servers** (client `:5173`, Bun server `:3030`):

```bash
npm install
```

```bash
npm run dev
```

**Lint, typecheck & build:**

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm run build
```

**Run unit & regression tests:**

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

**Run full verification pipeline:**

```bash
npm run verify
```

Each core regression test starts an isolated Gate with an in-memory database and simulated Codex RPC peer. Add focused cases under `tools/regression/` for changes spanning UI and API:

```bash
npm run test:core -- --project=chromium -g "auto-approves"
```

```bash
npx playwright show-trace <path-to-trace.zip>
```

**Build and verify a local standalone Bun archive:**

```bash
npm ci && npm run build
```

```bash
python3 packaging/build.py dist/standalone
```

```bash
python3 packaging/check.py dist/standalone/gate-bun-linux-x64.tar.gz
```

A source checkout deploys account Gates from `dist/standalone` (or `GATE_STANDALONE_DIR`). Add extra server platforms with `--targets`:

```bash
python3 packaging/build.py dist/standalone --targets linux-arm64,darwin-arm64,darwin-x64
```

Set `GATE_RELEASE_BASE` to a local HTTP server serving `dist/standalone` when testing unpublished installers or updates.

Stack: React, TypeScript, Vite, Tailwind, Ghostty Web (client) · Bun / Node.js, Express, `ssh2`, `ws`, SQLite (server).  
Read [AGENTS.md](../AGENTS.md) and [LESSONS.md](../LESSONS.md) before making changes.
