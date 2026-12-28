import type { Item, TeamActivityDoing } from '../types.js';

// Hold a newly observed category for one poll cycle (3s) so rapid tool transitions do not flicker.
export const DOING_HOLD_MS = 3_000;

export interface DoingStabilityState {
  doing?: TeamActivityDoing;
  pending?: TeamActivityDoing;
  pendingSince?: number;
}

const PRIORITY: Record<TeamActivityDoing, number> = {
  thinking: 0,
  compacting: 0,
  reading: 1,
  searching: 2,
  running: 3,
  browsing: 4,
  editing: 5,
  testing: 6,
};

const SETUP_COMMANDS = new Set([
  'cd', 'pushd', 'popd', 'export', 'unset', 'set', 'shopt', 'setopt', 'unalias', 'alias',
  'source', '.', 'pwd', 'echo', 'printf', 'true', 'false', 'sleep', 'test', '[', '[[',
  'ulimit', 'umask', 'hash', 'date', 'uname', 'which', 'type', 'fi', 'done', 'esac',
  'for', 'in', 'return', 'exit', ':', 'shift', 'wait', 'trap',
]);

const LEADING_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'while', 'until', 'if', '!']);

const DIRECT_TEST_RUNNERS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'tap', 'pytest', 'py.test', 'rspec', 'phpunit',
  'ctest', 'tox', 'nox', 'cypress', 'karma', 'jasmine', 'bats', 'k6', 'newman',
]);

const SEARCH_COMMANDS = new Set([
  'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'ugrep', 'ug',
  'find', 'fd', 'fdfind', 'locate', 'mdfind',
]);

const READ_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'wc', 'file', 'stat',
  'readlink', 'realpath', 'ls', 'dir', 'tree', 'du', 'df', 'diff', 'cmp', 'comm',
  'cut', 'jq', 'yq', 'xxd', 'hexdump', 'strings', 'od', 'awk', 'gawk',
]);

const READ_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree',
  'shortlog', 'describe', 'merge-base', 'cat-file', 'whatchanged', 'reflog', 'name-rev',
]);

const READ_TOOLS = new Set([
  'read', 'read_file', 'readfile', 'view_file', 'viewfile', 'view_file_outline', 'view_code_item',
  'notebookread', 'notebook_read', 'ls', 'list_dir', 'list_directory', 'list_files',
  'listmcpresourcestool', 'readmcpresourcetool', 'read_terminal', 'view_image', 'imageview', 'viewimage', 'get_file',
]);

const EDIT_TOOLS = new Set([
  'edit', 'multiedit', 'multi_edit', 'write', 'write_file', 'writefile', 'write_to_file',
  'edit_file', 'editfile', 'file_edit', 'filechange', 'file_change',
  'replace_file_content', 'multi_replace_file_content', 'notebookedit', 'notebook_edit',
  'create_file', 'delete_file', 'apply_patch', 'str_replace', 'str_replace_editor', 'patch_file', 'save_file',
]);

const SEARCH_TOOLS = new Set([
  'grep', 'grep_search', 'glob', 'glob_search', 'find', 'find_by_name', 'find_files',
  'search_files', 'codebase_search', 'ripgrep', 'toolsearch', 'tool_search', 'file_search', 'search_code',
]);

const BROWSE_TOOLS = new Set([
  'websearch', 'web_search', 'search_web', 'webfetch', 'web_fetch', 'fetch_url', 'fetch',
  'read_url_content', 'browser', 'browser_subagent', 'open_browser', 'web_browse', 'navigate_page',
]);

const THINK_TOOLS = new Set([
  'todowrite', 'todoread', 'todo_write', 'todo_read', 'enterplanmode', 'exitplanmode',
  'plan', 'think', 'thinking', 'taskcreate', 'taskupdate', 'tasklist', 'taskget',
]);

const SHELL_TOOLS = new Set([
  'bash', 'shell', 'terminal', 'run_command', 'execute_command', 'command_execution',
  'commandexecution', 'exec_command', 'run_terminal_cmd', 'run_shell_command',
]);

const COMPLETED_STATUSES = new Set([
  'completed', 'failed', 'error', 'cancelled', 'canceled', 'declined', 'aborted', 'unconfirmed', 'timed out',
]);

const RUNNING_STATUSES = new Set([
  'in_progress', 'inprogress', 'running', 'running…', 'running...', 'pending', 'started', 'queued',
]);

function basename(token: string): string {
  const slash = token.lastIndexOf('/');
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase();
}

// Parse one POSIX shell word starting at the beginning of `text`, concatenating adjacent
// single-quoted, double-quoted, ANSI-C-quoted, backslash-escaped, and unquoted segments (e.g. `quote()` `'a'\''b'`).
function readShellWord(text: string): { word: string; end: number } {
  let i = 0;
  const len = text.length;
  let word = '';
  while (i < len) {
    const ch = text[i];
    if (/\s/.test(ch) || ch === '>' || ch === '<' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
      break;
    }
    if (ch === '$' && text[i + 1] === "'") {
      i += 2;
      while (i < len && text[i] !== "'") {
        if (text[i] === '\\' && i + 1 < len) { i++; word += text[i++]; }
        else word += text[i++];
      }
      if (i < len && text[i] === "'") i++;
    } else if (ch === "'") {
      i++;
      while (i < len && text[i] !== "'") word += text[i++];
      if (i < len && text[i] === "'") i++;
    } else if (ch === '"') {
      i++;
      while (i < len && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < len && '"\\$`'.includes(text[i + 1])) {
          i++;
          word += text[i++];
        } else {
          word += text[i++];
        }
      }
      if (i < len && text[i] === '"') i++;
    } else if (ch === '\\') {
      if (i + 1 < len) {
        i++;
        word += text[i++];
      } else {
        i++;
      }
    } else {
      word += text[i++];
    }
  }
  return { word, end: i };
}

// Unwrap outer shells such as `/bin/zsh -lc '...'`, `/bin/sh -c "..."`, or `/usr/bin/env bash -c '...'`.
function unwrapShell(raw: string): string {
  let current = raw.trim();
  if (current.startsWith('$ ')) current = current.slice(2).trim();
  for (let depth = 0; depth < 4; depth++) {
    const match = /^(?:(?:\/usr\/bin\/)?env\s+(?:-\S+\s+)*)?(?:(?:\/[\w./-]+)?\/)?(?:"?\$SHELL"?|(?:ba|z|da|k|a)?sh)\s+(?:--?[A-Za-z-]+\s+)*-[A-Za-z]*c\s+([\s\S]+)$/.exec(current);
    if (!match) break;
    const body = match[1].trim();
    const { word, end } = readShellWord(body);
    const rest = body.slice(end).trim();
    // If another shell list/pipeline operator follows at the outer level (e.g. `sh -c 'echo ok' && npm test`),
    // stop unwrapping here so splitSegments classifies every outer segment.
    if (/^(?:&&|\|\||[;|\n])/.test(rest)) break;
    const next = word.trim();
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

// Strip multiline heredoc bodies so embedded script text does not skew command classification.
function stripMultilineHeredocs(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let delim: string | null = null;
  for (const line of lines) {
    if (delim !== null) {
      if (line.trim() === delim) delim = null;
      continue;
    }
    const match = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (match) {
      kept.push(line.slice(0, match.index).trimEnd());
      delim = match[2];
    } else {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

// Split a shell line into command segments on &&, ||, ;, |, and newlines while respecting quotes.
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    // Compacted single-line heredoc (e.g. `cat > f <<'E' ...`): end the segment at `<<` and stop scanning its body.
    if (ch === '<' && command[i + 1] === '<') {
      const seg = command.slice(start, i).trim();
      if (seg) segments.push(seg);
      return segments;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      const seg = command.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
    } else if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      const seg = command.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 2;
      i++;
    } else if (ch === '|') {
      const seg = command.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
    }
  }
  const tail = command.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

// Tokenize a single command segment into words, tracking whether it redirects output to a real file.
function tokenizeSegment(segment: string): { tokens: string[]; hasFileWriteRedir: boolean } {
  const tokens: string[] = [];
  let hasFileWriteRedir = false;
  let i = 0;
  const len = segment.length;

  const readWord = (): string => {
    let out = '';
    while (i < len && !/\s/.test(segment[i])) {
      const ch = segment[i];
      if (ch === '$' && segment[i + 1] === "'") {
        i += 2;
        while (i < len && segment[i] !== "'") {
          if (segment[i] === '\\' && i + 1 < len) { i++; out += segment[i++]; }
          else out += segment[i++];
        }
        if (i < len && segment[i] === "'") i++;
      } else if (ch === "'" || ch === '"') {
        const q = ch;
        i++;
        while (i < len && segment[i] !== q) {
          if (q === '"' && segment[i] === '\\' && i + 1 < len && '"\\$`'.includes(segment[i + 1])) { i++; out += segment[i++]; }
          else out += segment[i++];
        }
        if (i < len && segment[i] === q) i++;
      } else if (ch === '\\' && i + 1 < len) {
        i++;
        out += segment[i++];
      } else if (ch === '>' || ch === '<' || ch === ')' || ch === '}') {
        break;
      } else {
        out += segment[i++];
      }
    }
    return out;
  };

  while (i < len) {
    while (i < len && (/\s/.test(segment[i]) || segment[i] === '(' || segment[i] === '{' || segment[i] === ')' || segment[i] === '}')) i++;
    if (i >= len) break;
    // Handle redirections like `2>&1`, `>/dev/null`, `> file.txt`, `1>>out.log`, `< in.txt`.
    const redirMatch = /^(\d*)([<>]+)(&?\S*)/.exec(segment.slice(i));
    if (redirMatch && (redirMatch[1] === '' || /^\d+$/.test(redirMatch[1]))) {
      const fd = redirMatch[1];
      const op = redirMatch[2];
      let target = redirMatch[3];
      i += redirMatch[0].length;
      if (!target) {
        while (i < len && /\s/.test(segment[i])) i++;
        target = readWord();
      }
      if (op.startsWith('>') && fd !== '2' && target && !target.startsWith('&') && target !== '/dev/null') {
        hasFileWriteRedir = true;
      }
      continue;
    }
    const word = readWord();
    if (word) tokens.push(word);
  }
  return { tokens, hasFileWriteRedir };
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

// Strip transparent wrappers (`FOO=1`, `env`, `timeout 30`, `time`, `nice`, `nohup`, `command`, `npx`, etc.).
function stripWrappers(rawTokens: string[]): string[] {
  let idx = 0;
  const len = rawTokens.length;
  while (idx < len) {
    const tok = rawTokens[idx];
    const base = basename(tok);
    if (LEADING_KEYWORDS.has(base) || isEnvAssignment(tok)) {
      idx++;
      continue;
    }
    if (base === 'env') {
      idx++;
      while (idx < len) {
        const arg = rawTokens[idx];
        if (arg === '-u' || arg === '-C' || arg === '-S') { idx += 2; continue; }
        if (arg.startsWith('-') || isEnvAssignment(arg)) { idx++; continue; }
        break;
      }
      continue;
    }
    if (base === 'timeout') {
      idx++;
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if ((flag === '-s' || flag === '-k' || flag === '--signal' || flag === '--kill-after') && idx < len) idx++;
      }
      // Consume the duration argument (e.g. `30`, `30s`, `2m`).
      if (idx < len) idx++;
      continue;
    }
    if (base === 'nice') {
      idx++;
      if (idx < len && rawTokens[idx] === '-n') idx += 2;
      else if (idx < len && /^-\d+$/.test(rawTokens[idx])) idx++;
      continue;
    }
    if (base === 'sudo') {
      idx++;
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if ((flag === '-u' || flag === '-g' || flag === '-C') && idx < len) idx++;
      }
      continue;
    }
    if (base === 'stdbuf') {
      idx++;
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if ((flag === '-i' || flag === '-o' || flag === '-e') && idx < len) idx++;
      }
      continue;
    }
    if (base === 'time' || base === 'nohup' || base === 'command' || base === 'builtin' || base === 'exec' || base === 'setsid' || base === 'caffeinate' || base === 'xvfb-run') {
      idx++;
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if (base === 'command' && (flag === '-v' || flag === '-V')) return ['command', flag, ...rawTokens.slice(idx)];
      }
      continue;
    }
    if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
      idx++;
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if ((flag === '-p' || flag === '--package') && idx < len) idx++;
      }
      continue;
    }
    break;
  }
  return rawTokens.slice(idx);
}

function isTestScriptName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'test' || lower === 'verify' || lower.startsWith('test:') || lower.startsWith('test-')
    || lower.endsWith(':test') || lower.endsWith('-test') || lower === 'e2e' || lower.startsWith('e2e:');
}

function classifyGit(args: string[]): TeamActivityDoing {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i++];
    if ((flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree' || flag === '--namespace') && i < args.length) i++;
  }
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  if (!sub) return 'running';
  if (sub === 'grep') return 'searching';
  if (READ_GIT_SUBCOMMANDS.has(sub)) return 'reading';
  if (sub === 'branch') {
    const mutating = rest.some((arg) => /^-[dDmMcC]$/.test(arg) || arg === '--delete' || arg === '--move' || arg === '--copy');
    const positional = rest.filter((arg) => !arg.startsWith('-'));
    return !mutating && positional.length === 0 ? 'reading' : 'running';
  }
  if (sub === 'worktree') return rest[0]?.toLowerCase() === 'list' ? 'reading' : 'running';
  if (sub === 'stash') return rest[0]?.toLowerCase() === 'list' || rest[0]?.toLowerCase() === 'show' ? 'reading' : 'running';
  if (sub === 'tag') {
    const positional = rest.filter((arg) => !arg.startsWith('-'));
    return rest.includes('-l') || rest.includes('--list') || positional.length === 0 ? 'reading' : 'running';
  }
  if (sub === 'remote') {
    const positional = rest.filter((arg) => !arg.startsWith('-'));
    return positional.length === 0 || positional[0]?.toLowerCase() === 'show' ? 'reading' : 'running';
  }
  if (sub === 'config') {
    return rest.some((arg) => arg === '--get' || arg === '--get-all' || arg === '--list' || arg === '-l') ? 'reading' : 'running';
  }
  if (sub === 'apply') return 'editing';
  return 'running';
}

function classifySimpleCommand(tokens: string[], hasFileWriteRedir: boolean): TeamActivityDoing | null {
  if (!tokens.length) return null;
  const cmd = basename(tokens[0]);
  const args = tokens.slice(1);
  const lowerArgs = args.map((arg) => arg.toLowerCase());

  if (cmd === 'command' && (args[0] === '-v' || args[0] === '-V')) return null;
  if (SETUP_COMMANDS.has(cmd)) {
    if ((cmd === 'echo' || cmd === 'printf') && hasFileWriteRedir) return 'editing';
    return null;
  }

  // 1. Testing
  if (DIRECT_TEST_RUNNERS.has(cmd)) return 'testing';
  if (cmd === 'playwright') {
    const sub = lowerArgs.find((arg) => !arg.startsWith('-'));
    return !sub || sub === 'test' ? 'testing' : 'running';
  }
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    const nonFlag = lowerArgs.filter((arg) => !arg.startsWith('-'));
    const first = nonFlag[0] ?? '';
    const second = nonFlag[1] ?? '';
    if (first === 'test' || first === 't') return 'testing';
    if (first === 'run' && isTestScriptName(second)) return 'testing';
    if ((cmd === 'yarn' || cmd === 'pnpm' || cmd === 'bun') && isTestScriptName(first)) return 'testing';
    return 'running';
  }
  if (cmd === 'swift') return lowerArgs[0] === 'test' ? 'testing' : 'running';
  if (cmd === 'xcodebuild') {
    return lowerArgs.some((arg) => arg === 'test' || arg === 'test-without-building' || arg === 'build-for-testing') ? 'testing' : 'running';
  }
  if (cmd === 'cargo') return lowerArgs[0] === 'test' || lowerArgs[0] === 'nextest' ? 'testing' : 'running';
  if (cmd === 'go') return lowerArgs[0] === 'test' ? 'testing' : 'running';
  if (cmd === 'dotnet' || cmd === 'mix' || cmd === 'flutter' || cmd === 'dart' || cmd === 'deno') {
    return lowerArgs[0] === 'test' ? 'testing' : 'running';
  }
  if (cmd === 'mvn' || cmd === 'mvnw' || cmd === 'gradle' || cmd === 'gradlew' || cmd === 'make' || cmd === 'ninja') {
    return lowerArgs.some((arg) => arg === 'test' || arg === 'check' || arg === 'verify') ? 'testing' : 'running';
  }
  if (cmd === 'zig') return lowerArgs[0] === 'test' || (lowerArgs[0] === 'build' && lowerArgs[1] === 'test') ? 'testing' : 'running';
  if (cmd === 'python' || cmd === 'python3') {
    const mIdx = lowerArgs.indexOf('-m');
    if (mIdx >= 0 && (lowerArgs[mIdx + 1] === 'pytest' || lowerArgs[mIdx + 1] === 'unittest')) return 'testing';
    return 'running';
  }
  if (cmd === 'uv') {
    const nonFlag = lowerArgs.filter((arg) => !arg.startsWith('-'));
    if (nonFlag[0] === 'run' && (nonFlag[1] === 'pytest' || (nonFlag[1]?.startsWith('python') && nonFlag.includes('pytest')))) return 'testing';
    return 'running';
  }
  if (cmd === 'node') return lowerArgs.includes('--test') ? 'testing' : 'running';

  // 2. Editing
  if (cmd === 'apply_patch' || cmd === 'patch') return 'editing';
  if (cmd === 'sed') {
    const inPlace = args.some((arg) => arg === '--in-place' || arg.startsWith('--in-place=') || (/^-[^-]*i/.test(arg)));
    return inPlace || hasFileWriteRedir ? 'editing' : 'reading';
  }
  if (cmd === 'perl') {
    const inPlace = args.some((arg) => /^-[^-]*i/.test(arg));
    return inPlace ? 'editing' : 'running';
  }
  if (cmd === 'tee') {
    const writesFile = args.some((arg) => !arg.startsWith('-') && arg !== '/dev/null');
    return writesFile ? 'editing' : 'running';
  }
  if (cmd === 'cat') return hasFileWriteRedir ? 'editing' : 'reading';

  // 3. Searching
  if (SEARCH_COMMANDS.has(cmd)) return 'searching';

  // 4. Git & GitHub CLI
  if (cmd === 'git') return classifyGit(args);
  if (cmd === 'gh') {
    const scope = lowerArgs[0] ?? '';
    const action = lowerArgs[1] ?? '';
    if (['pr', 'issue', 'run', 'repo'].includes(scope) && ['view', 'diff', 'list', 'status', 'checks'].includes(action)) return 'reading';
    return 'running';
  }

  // 5. Reading
  if (READ_COMMANDS.has(cmd)) return hasFileWriteRedir ? 'editing' : 'reading';

  // 6. Browsing
  if (cmd === 'terminal-browser') return 'browsing';
  if ((cmd === 'open' || cmd === 'xdg-open') && args.some((arg) => /^https?:\/\//i.test(arg))) return 'browsing';

  return 'running';
}

export function classifyCommand(command: string): TeamActivityDoing {
  const unwrapped = stripMultilineHeredocs(unwrapShell(command));
  if (!unwrapped.trim()) return 'running';
  const segments = splitSegments(unwrapped);
  let best: TeamActivityDoing | null = null;
  for (const segment of segments) {
    const { tokens, hasFileWriteRedir } = tokenizeSegment(segment);
    const stripped = stripWrappers(tokens);
    // Unwrap nested shell invocation inside a compound segment (e.g. `cd /repo && timeout 30 /bin/sh -c 'npm test'`).
    const firstBase = stripped.length ? basename(stripped[0]) : '';
    const cFlag = /^(?:ba|z|da|k|a)?sh$/.test(firstBase) ? stripped.findIndex((tok, i) => i > 0 && /^-[A-Za-z]*c$/.test(tok)) : -1;
    const kind = cFlag > 0 && stripped[cFlag + 1]
      ? classifyCommand(stripped[cFlag + 1])
      : classifySimpleCommand(stripped, hasFileWriteRedir);
    if (kind && (!best || PRIORITY[kind] > PRIORITY[best])) best = kind;
  }
  return best ?? 'running';
}

function extractInputCommand(input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined;
  for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
    if (typeof input[key] === 'string' && input[key].trim()) return input[key];
  }
  return undefined;
}

export function classifyToolName(name: string, input?: Record<string, unknown>): TeamActivityDoing {
  const trimmed = name.trim();
  if (!trimmed) return 'running';
  const lower = trimmed.toLowerCase();
  if (SHELL_TOOLS.has(lower)) {
    const cmd = extractInputCommand(input);
    return cmd ? classifyCommand(cmd) : 'running';
  }
  if (READ_TOOLS.has(lower)) return 'reading';
  if (EDIT_TOOLS.has(lower)) return 'editing';
  if (SEARCH_TOOLS.has(lower)) return 'searching';
  if (BROWSE_TOOLS.has(lower)) return 'browsing';
  if (THINK_TOOLS.has(lower)) return 'thinking';

  // Handle MCP-style names (`mcp__server__tool_name` or `server · tool_name`).
  const leaf = lower.includes('__') ? lower.split('__').at(-1) ?? lower
    : lower.includes('·') ? lower.split('·').at(-1)?.trim() ?? lower
      : lower;
  if (leaf !== lower) {
    const mapped = classifyToolName(leaf, input);
    if (mapped !== 'running') return mapped;
  }
  if (/(?:^|[_-])(web|browser|fetch|browse|navigate|open_url)(?:$|[_-])/.test(leaf)) return 'browsing';
  if (/(?:^|[_-])(test|tests|spec)(?:$|[_-])/.test(leaf)) return 'testing';
  if (/(?:^|[_-])(search|grep|glob|find)(?:$|[_-])/.test(leaf)) return 'searching';
  if (/(?:^|[_-])(write|edit|patch|replace|create_file|delete_file)(?:$|[_-])/.test(leaf)) return 'editing';
  if (/(?:^|[_-])(read|view|list_dir|list_files|inspect)(?:$|[_-])/.test(leaf)) return 'reading';
  return 'running';
}

// Fallback classifier when an Item has no native `activity` (for example from an older account Gate).
export function classifyItemTitle(title: string, text?: string): TeamActivityDoing {
  const trimmed = title.trim();
  if (!trimmed) return 'running';
  if (trimmed === 'File changes') return 'editing';
  if (trimmed === 'Plan') return 'thinking';
  if (trimmed.startsWith('$ ')) return classifyCommand(trimmed.slice(2));
  if (trimmed.includes(' · ')) {
    const tool = trimmed.split(' · ').at(-1)?.trim() ?? '';
    if (tool) return classifyToolName(tool);
  }
  // Antigravity ACP file title without native `update.kind`.
  if (/^File\s+\S/.test(trimmed)) {
    return text && (/(?:^|\n)@@\s/.test(text) || (text.includes('\n--- ') && text.includes('\n+++ '))) ? 'editing' : 'running';
  }
  const space = trimmed.search(/\s/);
  const head = space >= 0 ? trimmed.slice(0, space) : trimmed;
  const rest = space >= 0 ? trimmed.slice(space + 1).trim() : '';
  const headLower = head.toLowerCase();
  if (SHELL_TOOLS.has(headLower)) return rest ? classifyCommand(rest) : 'running';
  if (READ_TOOLS.has(headLower)) return 'reading';
  if (EDIT_TOOLS.has(headLower)) return 'editing';
  if (SEARCH_TOOLS.has(headLower)) return 'searching';
  if (BROWSE_TOOLS.has(headLower)) return 'browsing';
  if (THINK_TOOLS.has(headLower)) return 'thinking';
  // If it's a single known MCP/custom tool word (no spaces and not a shell command), classify as tool name.
  if (space < 0 && !trimmed.includes('/')) {
    const byName = classifyToolName(trimmed);
    if (byName !== 'running') return byName;
  }
  return classifyCommand(trimmed);
}

export function classifyItem(item: Pick<Item, 'kind' | 'title' | 'text' | 'activity'>): TeamActivityDoing {
  if (item.kind !== 'tool') return 'thinking';
  if (item.activity) return item.activity;
  if (item.title) return classifyItemTitle(item.title, item.text);
  return 'running';
}

export function isToolCompleted(status?: string): boolean {
  if (!status) return false;
  const lower = status.trim().toLowerCase();
  return COMPLETED_STATUSES.has(lower) || lower.startsWith('exit ') || lower.startsWith('signal ');
}

export function isToolRunning(status?: string): boolean {
  if (!status) return false;
  return RUNNING_STATUSES.has(status.trim().toLowerCase());
}

export function inferActivityDoing(items: Item[], progressed: boolean): TeamActivityDoing {
  const last = items.findLast(({ kind }) => kind === 'tool' || kind === 'assistant');
  if (!last || last.kind === 'assistant') return 'thinking';
  const active = items.findLast((item) => item.kind === 'tool' && isToolRunning(item.status));
  if (active) return classifyItem(active);
  if (isToolCompleted(last.status) && !progressed) return 'thinking';
  return classifyItem(last);
}

export function stabilizeDoing(
  state: DoingStabilityState,
  next: TeamActivityDoing,
  now: number,
  holdMs = DOING_HOLD_MS,
): DoingStabilityState {
  if (!state.doing) return { doing: next };
  if (next === state.doing) return { doing: state.doing };
  if (holdMs <= 0) return { doing: next };
  if (state.pending !== next) return { doing: state.doing, pending: next, pendingSince: now };
  if (now - (state.pendingSince ?? now) >= holdMs) return { doing: next };
  return state;
}
