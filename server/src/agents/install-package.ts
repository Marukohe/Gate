import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { checksums, nodeVersion } from '../node-release.js';
import { quote } from '../ssh.js';
import type { CliInstaller, InstallRecipe } from './backend.js';
import { hasProxyEnv, PROXY_ENV_NAMES } from './executable.js';

const run = promisify(execFile);
const RELEASE_CACHE_TTL = 6 * 60 * 60 * 1000;
const releaseCache = new Map<string, { version: string; checkedAt: number }>();
const releaseInFlight = new Map<string, Promise<string>>();

export function parseSemver(value: string | undefined): [number, number, number] | null {
  if (!value) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerVersion(candidate: string | undefined, current: string | undefined): boolean {
  const next = parseSemver(candidate);
  const prev = parseSemver(current);
  if (!next || !prev) return false;
  for (let i = 0; i < 3; i++) {
    if (next[i] !== prev[i]) return next[i] > prev[i];
  }
  return false;
}

async function fetchJsonText(url: string, timeoutMs = 8000, proxyEnv?: Record<string, string>): Promise<string> {
  if (!hasProxyEnv(proxyEnv)) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('Release lookup failed.'), { status: response.status });
      }
      return await response.text();
    } catch (error) {
      if ((error as { status?: number }).status) throw error;
    }
  }
  // Node/Bun fetch ignores shell proxy variables (including ALL_PROXY); use curl with the resolved proxy env.
  const env = proxyEnv && Object.keys(proxyEnv).length ? { ...process.env, ...proxyEnv } : process.env;
  const { stdout } = await run(
    'curl',
    ['--fail', '--silent', '--show-error', '--max-time', String(Math.ceil(timeoutMs / 1000)), url],
    { env },
  );
  return stdout;
}

async function releaseVersion(url: string, proxyEnv?: Record<string, string>) {
  const raw = await fetchJsonText(url, 8000, proxyEnv);
  const { version } = JSON.parse(raw) as { version?: unknown };
  if (typeof version !== 'string' || !parseSemver(version)) throw new Error('Invalid release version.');
  return version;
}

export function releaseUrl(recipe: InstallRecipe, platform: string, current = '0.0.0') {
  const pkg = typeof recipe.npm === 'function' ? recipe.npm(current) : recipe.npm;
  const url = recipe.manifest ? recipe.manifest(platform) : `https://registry.npmjs.org/${pkg!}/latest`;
  return { url, pkg };
}

export async function latestRelease(recipe: InstallRecipe, platform: string, current: string, proxyEnv?: Record<string, string>) {
  const { url, pkg } = releaseUrl(recipe, platform, current);
  const version = await releaseVersion(url, proxyEnv);
  releaseCache.set(url, { version, checkedAt: Date.now() });
  return { version, pkg };
}

export function cachedReleaseVersion(recipe: InstallRecipe, platform: string, current = '0.0.0'): string | undefined {
  const { url } = releaseUrl(recipe, platform, current);
  return releaseCache.get(url)?.version;
}

export async function refreshCachedRelease(
  recipe: InstallRecipe,
  platform: string,
  current = '0.0.0',
  force = false,
  proxyEnv?: Record<string, string>,
): Promise<string | undefined> {
  const { url } = releaseUrl(recipe, platform, current);
  const existing = releaseCache.get(url);
  if (!force && existing && Date.now() - existing.checkedAt < RELEASE_CACHE_TTL) return existing.version;
  let pending = releaseInFlight.get(url);
  if (!pending) {
    pending = releaseVersion(url, proxyEnv).then((version) => {
      releaseCache.set(url, { version, checkedAt: Date.now() });
      return version;
    }).finally(() => { releaseInFlight.delete(url); });
    releaseInFlight.set(url, pending);
  }
  try {
    return await pending;
  } catch {
    return existing?.version;
  }
}

export function clearReleaseCache() {
  releaseCache.clear();
  releaseInFlight.clear();
}

// Pi's launcher looks here for its standalone Node.
function npmRuntime(platform: string, pi = true) {
  const archive = `node-${nodeVersion}-${platform}`;
  const root = pi ? '${XDG_DATA_HOME:-$HOME/.local/share}/pi-node' : '$HOME/.gate/runtimes';
  return `if ! (command -v npm && node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 19 ? 0 : 1)') >/dev/null 2>&1; then
    root="${root}"
    runtime="$root/${archive}"
    if [ ! -x "$runtime/bin/npm" ]; then
      mkdir -p "$root"
      curl -fsSL --max-time 180 'https://nodejs.org/dist/${nodeVersion}/${archive}.tar.gz' -o "$temp/node.tar.gz"
      (cd "$temp"
        if command -v shasum >/dev/null; then
          printf '%s  node.tar.gz\\n' '${checksums.get(platform)}' | shasum -a 256 -c -
        else
          printf '%s  node.tar.gz\\n' '${checksums.get(platform)}' | sha256sum -c -
        fi
        tar -xzf node.tar.gz
        mv ${archive} "$runtime")
    fi
    ${pi ? 'if [ ! -e "$root/current" ]; then ln -s "$runtime" "$root/current"; fi' : ''}
    export PATH="$runtime/bin:$PATH"
  fi`;
}

function officialInstaller(script: CliInstaller) {
  // Finish the download before executing anything. Leave destination and PATH setup to the vendor.
  return `curl -fsSL --max-time 120 ${quote(script.url)} -o "$temp/install"
  ${script.shell} "$temp/install"`;
}

function npmInstall(pkg: string, prefix: string) {
  return `npm install --global --prefix ${prefix} --no-audit --no-fund --loglevel=error ${quote(pkg)}`;
}

function update(file: string, script: CliInstaller, pkg?: string) {
  const dir = posix.dirname(file);
  const prefix = quote(posix.dirname(dir));
  const native = [file, ...script.update].map(quote).join(' ');
  return `export PATH=${quote(dir)}:"$PATH"
  link=$(readlink ${quote(file)} || :)
  case "$link" in
    ${pkg ? `*/lib/node_modules/${pkg}/*) ${npmInstall(pkg + '@latest', prefix)} ;;` : ''}
    ${script.brew ? `*/Cellar/*|*/Caskroom/*) brew upgrade ${quote(script.brew)} ;;` : ''}
    *) ${native} ;;
  esac`;
}

export type InstallPlan = {
  main: boolean;
  file?: string;
  pkg?: string;
  runtimePath?: string;
  env?: Record<string, string>;
};

export function installationScript(platform: string, recipe: InstallRecipe, plan: InstallPlan) {
  const commands = [
    'set -eu',
    'exec </dev/null',
    'temp=$(mktemp -d)',
    `trap 'rm -rf "$temp"' EXIT`,
  ];
  if (plan.env) {
    for (const name of PROXY_ENV_NAMES) {
      const value = plan.env[name];
      if (value && !/[\r\n\0]/.test(value)) commands.push(`export ${name}=${quote(value)}`);
    }
  }
  if (plan.runtimePath) commands.push(`export PATH=${quote(plan.runtimePath)}:"$PATH"`);
  if (plan.main) {
    if (recipe.script.needsNode) commands.push(npmRuntime(platform));
    commands.push(plan.file ? update(plan.file, recipe.script, plan.pkg) : officialInstaller(recipe.script));
  }
  return commands.join('\n');
}
