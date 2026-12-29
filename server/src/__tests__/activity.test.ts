import { describe, expect, it } from 'vitest';
import {
  classifyCommand,
  classifyItem,
  classifyItemTitle,
  classifyToolName,
  DOING_HOLD_MS,
  inferActivityDoing,
  isToolCompleted,
  isToolRunning,
  stabilizeDoing,
} from '../agents/activity.js';
import { acpToolActivity } from '../agents/acp/backend.js';
import { itemFromCodex } from '../agents/codex/backend.js';
import { PiTimeline } from '../agents/pi/timeline.js';
import { Transcript } from '../agents/sdk/transcript.js';
import { quote, shellCommand } from '../ssh.js';

describe('classifyCommand', () => {
  it('recognizes testing commands including wrappers, env prefixes, and compound chains', () => {
    expect(classifyCommand('npm test')).toBe('testing');
    expect(classifyCommand('cd /repo && export PATH="/usr/local/bin:$PATH" && npm run test:core')).toBe('testing');
    expect(classifyCommand('WEBKIT_PATH=/cache/run-webkit timeout 120 npx playwright test --config tools/regression/playwright.config.mjs')).toBe('testing');
    expect(classifyCommand('env NODE_ENV=test vitest run server/src/__tests__/activity.test.ts')).toBe('testing');
    expect(classifyCommand('/bin/zsh -lc "cd /repo && swift test --filter GateKitTests"')).toBe('testing');
    expect(classifyCommand('/bin/zsh -lc "xcodebuild -project Gate.xcodeproj -scheme Gate test -destination platform=iOS"')).toBe('testing');
    expect(classifyCommand('/bin/sh -c "cargo test --all-targets"')).toBe('testing');
    expect(classifyCommand('timeout -s TERM 60s python3 -m unittest discover -s scripts')).toBe('testing');
    expect(classifyCommand('cd /repo && npm run build && npm test | tail -n 30')).toBe('testing');
    expect(classifyCommand('bun test')).toBe('testing');
    expect(classifyCommand('go test ./...')).toBe('testing');
    expect(classifyCommand('node --test test/basic.mjs')).toBe('testing');
  });

  it('recognizes searching commands', () => {
    expect(classifyCommand('rg "TeamActivity" server/src/')).toBe('searching');
    expect(classifyCommand('cd /repo && grep -rn "kind: \'tool\'" server/src/ | head -n 20')).toBe('searching');
    expect(classifyCommand('find /repo/client/src -name "*Search*"')).toBe('searching');
    expect(classifyCommand('fd SessionView client/src')).toBe('searching');
    expect(classifyCommand('git -C /repo grep TeamActivity')).toBe('searching');
    expect(classifyCommand('timeout 10 env FOO=1 /bin/zsh -lc "rg -n observe server/src/teams"')).toBe('searching');
  });

  it('recognizes reading commands without misclassifying writes or in-place edits', () => {
    expect(classifyCommand('cat package.json')).toBe('reading');
    expect(classifyCommand('/bin/zsh -lc "cat README.md Package.swift"')).toBe('reading');
    expect(classifyCommand("sed -n '1,110p' client/src/App.tsx")).toBe('reading');
    expect(classifyCommand('cd /repo && git diff --stat')).toBe('reading');
    expect(classifyCommand('git -C /repo --no-pager diff HEAD~1')).toBe('reading');
    expect(classifyCommand('git status && git log --oneline -5')).toBe('reading');
    expect(classifyCommand("/bin/zsh -lc 'tail -5 /tmp/demo-simulator-build.log'")).toBe('reading');
    expect(classifyCommand('/bin/zsh -lc \'pwd; git status --short --branch; git log -3\'')).toBe('reading');
    expect(classifyCommand('ls -la /home/dev/projects/app')).toBe('reading');
    expect(classifyCommand('jq .version package.json')).toBe('reading');
    expect(classifyCommand('gh pr diff 123')).toBe('reading');
  });

  it('recognizes editing commands and ignores heredoc bodies', () => {
    expect(classifyCommand("sed -i 's/foo/bar/g' src/a.ts")).toBe('editing');
    expect(classifyCommand("sed -i'' -e 's/a/b/' src/a.ts")).toBe('editing');
    expect(classifyCommand('apply_patch < fix.patch')).toBe('editing');
    expect(classifyCommand('git apply fix.patch')).toBe('editing');
    expect(classifyCommand('cat > /tmp/perf29.spec.mjs <<\'E\'\nimport { test } from "playwright/test";\nE')).toBe('editing');
    // Single-line compacted heredoc from tool title compaction must still classify as editing, not testing.
    expect(classifyCommand("cat >/tmp/perf29.spec.mjs <<'E' import { expect } from 'playwright/test'; npx vitest")).toBe('editing');
    expect(classifyCommand('echo "hello" > /tmp/out.txt')).toBe('editing');
    expect(classifyCommand('printf "x" | tee out.txt')).toBe('editing');
  });

  it('falls back to running for builds, installs, git writes, scripts, and ambiguous commands', () => {
    expect(classifyCommand('npm run build')).toBe('running');
    expect(classifyCommand('npm ci --no-audit')).toBe('running');
    expect(classifyCommand('npm run lint')).toBe('running');
    expect(classifyCommand('/bin/zsh -lc "xcodebuild -project SampleApp.xcodeproj -scheme SampleApp -destination \'platform=macOS\'')).toBe('running');
    expect(classifyCommand('git commit -m "feat: add doing"')).toBe('running');
    expect(classifyCommand('curl -sS https://example.com')).toBe('running');
    expect(classifyCommand('python3 scripts/check.py')).toBe('running');
    expect(classifyCommand('cd /repo')).toBe('running');
    expect(classifyCommand('')).toBe('running');
  });

  it('recognizes explicit browser commands', () => {
    expect(classifyCommand('terminal-browser action snapshot')).toBe('browsing');
    expect(classifyCommand('open https://example.com/docs')).toBe('browsing');
  });

  it('unwraps POSIX concatenated quoted shell arguments from quote() and shellCommand()', () => {
    // Exact regressions with embedded single quotes inside /bin/zsh -lc '...'
    const withExport = `/bin/zsh -lc ${quote("git status && export MODE='dev' && timeout 60 npm test")}`;
    const withCd = `/bin/zsh -lc ${quote("cd '/work dir' && timeout 120 npm test")}`;
    expect(classifyCommand(withExport)).toBe('testing');
    expect(classifyCommand(withCd)).toBe('testing');
    expect(itemFromCodex({ id: 'q1', type: 'commandExecution', command: withExport, status: 'inProgress' })?.activity).toBe('testing');
    expect(itemFromCodex({ id: 'q2', type: 'commandExecution', command: withCd, status: 'inProgress' })?.activity).toBe('testing');
    expect(classifyCommand(shellCommand('/work dir', "export MODE='dev' && npm test"))).toBe('testing');
    expect(classifyCommand(`/bin/zsh -lc 'cd '"'"'/work dir'"'"' && npm test'`)).toBe('testing');
    expect(classifyCommand(`/bin/sh -c 'echo ok' && npm test`)).toBe('testing');
    expect(classifyCommand(`/bin/zsh -lc ${quote(`/bin/sh -c ${quote("cd '/work dir' && rg 'foo bar' src/")}`)}`)).toBe('searching');

    // All 12 testing/searching/reading commands under quoted cd and export prefixes.
    const cases: Array<[string, 'testing' | 'searching' | 'reading']> = [
      ['npm test', 'testing'],
      ['npm run test:core', 'testing'],
      ['vitest run', 'testing'],
      ['npx playwright test', 'testing'],
      ['swift test --filter GateKitTests', 'testing'],
      ['cargo test --all-targets', 'testing'],
      ['pytest -q', 'testing'],
      ['go test ./...', 'testing'],
      ["rg 'TeamActivity' server/src/", 'searching'],
      ["grep -rn 'doing' server/src/", 'searching'],
      ["find server/src -name '*.ts'", 'searching'],
      ['git status && git diff --stat', 'reading'],
      ["cat 'README.md'", 'reading'],
    ];
    for (const [cmd, expected] of cases) {
      expect(classifyCommand(`/bin/zsh -lc ${quote(`cd '/work dir' && ${cmd}`)}`), `cd + ${cmd}`).toBe(expected);
      expect(classifyCommand(`/bin/zsh -lc ${quote(`export MODE='dev' && ${cmd}`)}`), `export + ${cmd}`).toBe(expected);
    }
  });
});

describe('native adapter activity classification across all six tools', () => {
  it('classifies Codex items from native type and commandExecution', () => {
    expect(itemFromCodex({ id: 'c1', type: 'commandExecution', command: "/bin/zsh -lc 'tail -5 /tmp/build.log'", status: 'inProgress' })?.activity).toBe('reading');
    expect(itemFromCodex({ id: 'c2', type: 'commandExecution', command: '/bin/zsh -lc "cd /repo && npm test"', status: 'inProgress' })?.activity).toBe('testing');
    expect(itemFromCodex({ id: 'c3', type: 'fileChange', changes: [{ path: 'a.ts', diff: '+x' }], status: 'completed' })?.activity).toBe('editing');
    const webSearch = itemFromCodex({ id: 'c4', type: 'webSearch', query: 'Codex docs', status: 'inProgress' });
    expect(webSearch?.title).toBe('webSearch');
    expect(webSearch?.activity).toBe('browsing');
    expect(itemFromCodex({ id: 'c5', type: 'mcpToolCall', server: 'cua_repl', tool: 'js', status: 'completed' })?.activity).toBe('running');
    expect(itemFromCodex({ id: 'c6', type: 'mcpToolCall', server: 'docs', tool: 'search_docs', status: 'inProgress' })?.activity).toBe('searching');
    expect(itemFromCodex({ id: 'c7', type: 'imageView', status: 'completed' })?.activity).toBe('reading');
  });

  it('classifies Claude Code and Qoder SDK transcript items from tool name and input', () => {
    const transcript = new Transcript();
    transcript.apply({ type: 'assistant', uuid: 'a1', message: { content: [
      { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: '/tmp/k-light.png' } },
      { type: 'tool_use', id: 'edit1', name: 'Edit', input: { file_path: 'server/src/types.ts' } },
      { type: 'tool_use', id: 'write1', name: 'Write', input: { file_path: '/tmp/sdk-qoder.txt' } },
      { type: 'tool_use', id: 'grep1', name: 'Grep', input: { pattern: 'TeamActivity' } },
      { type: 'tool_use', id: 'glob1', name: 'Glob', input: { pattern: '**/*.ts' } },
      { type: 'tool_use', id: 'web1', name: 'WebFetch', input: { url: 'https://example.com' } },
      { type: 'tool_use', id: 'web2', name: 'WebSearch', input: { query: 'grok group chat' } },
      { type: 'tool_use', id: 'plan1', name: 'TodoWrite', input: { todos: [] } },
      { type: 'tool_use', id: 'bash1', name: 'Bash', input: { command: 'cd /repo && npx vitest run' } },
      { type: 'tool_use', id: 'bash2', name: 'Bash', input: { command: 'git status && git diff --stat' } },
      { type: 'tool_use', id: 'q1', name: 'grep_search', input: { query: 'activity' } },
      { type: 'tool_use', id: 'q2', name: 'execute_command', input: { command: 'rg foo src/' } },
    ] } });
    // Tool result must preserve the tool's classified activity.
    transcript.apply({ type: 'user', uuid: 'u1', message: { content: [
      { type: 'tool_result', tool_use_id: 'bash1', content: 'ok', is_error: false },
    ] } });
    const byId = new Map(transcript.items.map((item) => [item.id, item.activity]));
    expect(byId.get('tool-read1')).toBe('reading');
    expect(byId.get('tool-edit1')).toBe('editing');
    expect(byId.get('tool-write1')).toBe('editing');
    expect(byId.get('tool-grep1')).toBe('searching');
    expect(byId.get('tool-glob1')).toBe('searching');
    expect(byId.get('tool-web1')).toBe('browsing');
    expect(byId.get('tool-web2')).toBe('browsing');
    expect(byId.get('tool-plan1')).toBe('thinking');
    expect(byId.get('tool-bash1')).toBe('testing');
    expect(byId.get('tool-bash2')).toBe('reading');
    expect(byId.get('tool-q1')).toBe('searching');
    expect(byId.get('tool-q2')).toBe('searching');
  });

  it('classifies Antigravity and OpenCode ACP tool calls from kind, rawInput, diff content, and title', () => {
    // Antigravity: `File <path>` is ambiguous by title alone, so ACP `kind` disambiguates read vs edit.
    const readActivity = acpToolActivity({ kind: 'read', title: 'File projects/app/client/src/App.tsx' });
    expect(readActivity).toBe('reading');
    expect(acpToolActivity({ kind: 'edit', title: 'File projects/app/client/src/App.tsx' })).toBe('editing');
    // Subsequent tool_call_update without `kind` keeps the initial activity for the same title.
    expect(acpToolActivity({ title: 'File projects/app/client/src/App.tsx', status: 'completed' },
      { title: 'File projects/app/client/src/App.tsx', activity: readActivity })).toBe('reading');
    expect(acpToolActivity({ kind: 'search', title: 'grep -rn foo src/' })).toBe('searching');
    expect(acpToolActivity({ kind: 'fetch', title: 'https://example.com' })).toBe('browsing');
    expect(acpToolActivity({ kind: 'think', title: 'Plan steps' })).toBe('thinking');
    expect(acpToolActivity({ kind: 'execute', title: 'Run tests', rawInput: { CommandLine: 'cd /repo && npm run test:core' } })).toBe('testing');
    // Subsequent execute tool_call_update without rawInput keeps the previously classified testing activity.
    expect(acpToolActivity({ kind: 'execute', status: 'in_progress' }, { title: 'Run tests', activity: 'testing' })).toBe('testing');
    expect(acpToolActivity({ kind: 'execute', title: 'Run command', status: 'in_progress' }, { title: 'Run command', activity: 'testing' })).toBe('testing');
    // Command arriving later in rawInput upgrades a previously generic running execute call.
    expect(acpToolActivity({ rawInput: { command: 'npm test' }, status: 'in_progress' }, { title: 'Run command', activity: 'running' })).toBe('testing');
    expect(acpToolActivity({ kind: 'execute', rawInput: { command: 'npm test' }, status: 'in_progress' }, { title: 'Run command', activity: 'running' })).toBe('testing');
    expect(acpToolActivity({ content: [{ type: 'diff', path: 'a.ts', newText: 'x' }] })).toBe('editing');
    // OpenCode real titles without kind.
    expect(acpToolActivity({ title: 'read' })).toBe('reading');
    expect(acpToolActivity({ title: 'edit' })).toBe('editing');
    expect(acpToolActivity({ title: 'webfetch' })).toBe('browsing');
    expect(acpToolActivity({ title: 'skill' })).toBe('running');
    expect(acpToolActivity({ title: 'git status && git log --oneline -5' })).toBe('reading');
    expect(acpToolActivity({ title: 'grep -ri "failed" ~/.config/opencode/plugins' })).toBe('searching');
  });

  it('classifies Pi timeline tool executions and bash executions', () => {
    const timeline = new PiTimeline();
    const startBash = timeline.update({ type: 'tool_execution_start', toolCallId: 'p1', toolName: 'bash', args: { command: 'cd /repo && vitest run' } });
    expect(startBash?.activity).toBe('testing');
    const endBash = timeline.update({ type: 'tool_execution_end', toolCallId: 'p1', toolName: 'bash', result: { content: 'passed' } });
    expect(endBash?.activity).toBe('testing');
    expect(timeline.update({ type: 'tool_execution_start', toolCallId: 'p2', toolName: 'read' })?.activity).toBe('reading');
    expect(timeline.update({ type: 'tool_execution_start', toolCallId: 'p3', toolName: 'edit' })?.activity).toBe('editing');
    expect(timeline.update({ type: 'tool_execution_start', toolCallId: 'p4', toolName: 'grep' })?.activity).toBe('searching');
    expect(timeline.update({ type: 'tool_execution_start', toolCallId: 'p5', toolName: 'find' })?.activity).toBe('searching');
    timeline.load([{ role: 'bashExecution', command: 'git diff --stat', output: '', exitCode: 0 }]);
    expect([...timeline.items.values()][0]?.activity).toBe('reading');
  });

  it('classifies fallback titles from older account Gates without Item.activity', () => {
    expect(classifyItemTitle('Bash cd /repo && npm test')).toBe('testing');
    expect(classifyItemTitle('Read /home/dev/file.ts')).toBe('reading');
    expect(classifyItemTitle('Write /home/dev/file.ts')).toBe('editing');
    expect(classifyItemTitle('Grep TeamActivity')).toBe('searching');
    expect(classifyItemTitle('WebFetch https://example.com')).toBe('browsing');
    expect(classifyItemTitle('File changes')).toBe('editing');
    expect(classifyItemTitle('Plan')).toBe('thinking');
    expect(classifyItemTitle('$ rg foo src/')).toBe('searching');
    expect(classifyItemTitle('File projects/app/a.ts')).toBe('running');
    expect(classifyItemTitle('File projects/app/a.ts', '@@ -1,2 +1,2 @@\n-a\n+b')).toBe('editing');
    expect(classifyToolName('mcp__github__search_code')).toBe('searching');
    expect(classifyItem({ kind: 'assistant', text: 'Working on it' })).toBe('thinking');
    expect(classifyItem({ kind: 'tool', title: 'Unknown custom tool', text: '' })).toBe('running');
  });
});

describe('inferActivityDoing and stabilizeDoing', () => {
  it('returns thinking when no tool is running, assistant is writing, or a completed tool has not progressed', () => {
    expect(isToolCompleted('completed')).toBe(true);
    expect(isToolCompleted('Exit 0')).toBe(true);
    expect(isToolCompleted('in_progress')).toBe(false);
    expect(isToolCompleted('running')).toBe(false);
    expect(isToolRunning('in_progress')).toBe(true);
    expect(isToolRunning('inProgress')).toBe(true);
    expect(isToolRunning('running')).toBe(true);
    expect(isToolRunning('pending')).toBe(true);
    expect(isToolRunning('completed')).toBe(false);
    expect(isToolRunning(undefined)).toBe(false);

    expect(inferActivityDoing([], false)).toBe('thinking');
    expect(inferActivityDoing([{ id: 'a1', kind: 'assistant', text: 'Drafting response' }], true)).toBe('thinking');
    expect(inferActivityDoing([{ id: 't1', kind: 'tool', title: 'Read a.ts', activity: 'reading', status: 'in_progress', text: '' }], false)).toBe('reading');
    // Fast tool that just finished on this poll still reports its category once, then settles to thinking on unchanged polls.
    expect(inferActivityDoing([{ id: 't1', kind: 'tool', title: 'Read a.ts', activity: 'reading', status: 'completed', text: 'ok' }], true)).toBe('reading');
    expect(inferActivityDoing([{ id: 't1', kind: 'tool', title: 'Read a.ts', activity: 'reading', status: 'completed', text: 'ok' }], false)).toBe('thinking');
    // Parallel tools finishing out of order still report the tool that remains running.
    expect(inferActivityDoing([
      { id: 't1', kind: 'tool', title: 'Bash npm test', activity: 'testing', status: 'in_progress', text: '' },
      { id: 't2', kind: 'tool', title: 'Read README.md', activity: 'reading', status: 'completed', text: 'docs' },
    ], false)).toBe('testing');
    expect(inferActivityDoing([
      { id: 't1', kind: 'tool', title: 'Bash npm test', activity: 'testing', status: 'in_progress', text: '' },
      { id: 't2', kind: 'tool', title: 'Read README.md', activity: 'reading', status: 'completed', text: 'docs' },
    ], true)).toBe('testing');
    // Assistant text output still reports thinking even if an earlier tool entry was never closed.
    expect(inferActivityDoing([
      { id: 't1', kind: 'tool', title: 'Bash npm test', activity: 'testing', status: 'in_progress', text: '' },
      { id: 'a1', kind: 'assistant', text: 'Writing answer' },
    ], false)).toBe('thinking');
  });

  it('prevents rapid flicker by requiring a new category to persist for DOING_HOLD_MS', () => {
    let state = stabilizeDoing({}, 'reading', 0, DOING_HOLD_MS);
    expect(state).toEqual({ doing: 'reading' });

    // Brief switch to searching (< 3s) does not change displayed doing.
    state = stabilizeDoing(state, 'searching', 1_000, DOING_HOLD_MS);
    expect(state.doing).toBe('reading');
    expect(state.pending).toBe('searching');

    // Switching back to reading cancels the pending transition without flicker.
    state = stabilizeDoing(state, 'reading', 2_500, DOING_HOLD_MS);
    expect(state).toEqual({ doing: 'reading' });

    // Sustained switch to testing promotes once held for DOING_HOLD_MS.
    state = stabilizeDoing(state, 'testing', 3_000, DOING_HOLD_MS);
    expect(state.doing).toBe('reading');
    state = stabilizeDoing(state, 'testing', 5_500, DOING_HOLD_MS);
    expect(state.doing).toBe('reading');
    state = stabilizeDoing(state, 'testing', 6_000, DOING_HOLD_MS);
    expect(state).toEqual({ doing: 'testing' });
  });
});
