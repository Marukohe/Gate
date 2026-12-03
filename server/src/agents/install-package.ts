import { posix } from 'node:path';
import { checksums, nodeVersion } from '../node-release.js';
import { quote } from '../ssh.js';
import type { CliInstaller, InstallRecipe } from './backend.js';

async function releaseVersion(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok) throw new Error('Release lookup failed.');
  const { version } = await response.json() as { version: string };
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version.');
  return version;
}

export async function latestRelease(recipe: InstallRecipe, platform: string, current: string) {
  const npm = (name: string) => releaseVersion('https://registry.npmjs.org/' + name + '/latest');
  const pkg = typeof recipe.npm === 'function' ? recipe.npm(current) : recipe.npm;
  const [version, companionVersion] = await Promise.all([
    recipe.manifest ? releaseVersion(recipe.manifest(platform)) : npm(pkg!),
    recipe.companion && npm(recipe.companion.npm),
  ]);
  return { version, companionVersion, pkg };
}

// Pi's launcher looks here for its standalone Node. The ACP bridge instead uses
// npm's own prefix alongside the fallback runtime, with node on its launch PATH.
function npmRuntime(platform: string, pi: boolean) {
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
  companion: boolean;
  file?: string;
  companionFile?: string;
  pkg?: string;
  runtimePath?: string;
};

export function installationScript(platform: string, recipe: InstallRecipe, plan: InstallPlan) {
  const commands = [
    'set -eu',
    'exec </dev/null',
    'temp=$(mktemp -d)',
    `trap 'rm -rf "$temp"' EXIT`,
  ];
  if (plan.runtimePath) commands.push(`export PATH=${quote(plan.runtimePath)}:"$PATH"`);
  if (plan.companion && recipe.companion) {
    const { script, npm } = recipe.companion;
    commands.push(plan.companionFile ? update(plan.companionFile, script, npm) : officialInstaller(script));
  }
  if (plan.main) {
    if (!recipe.script || recipe.script.needsNode) commands.push(npmRuntime(platform, !!recipe.script?.needsNode));
    if (recipe.script) {
      commands.push(plan.file ? update(plan.file, recipe.script, plan.pkg) : officialInstaller(recipe.script));
    } else {
      // The ACP bridge is a separate npm package with no shell installer.
      commands.push(plan.file ? `prefix=${quote(posix.dirname(posix.dirname(plan.file)))}` : `prefix=$(npm prefix -g)
      if [ ! -w "$prefix" ]; then prefix="$HOME/.local"; fi`,
        npmInstall(recipe.npm + '@latest', '"$prefix"'),
        `printf '\\ngate-bridge:%s\\n' "$prefix/bin/claude-agent-acp"`);
    }
  }
  return commands.join('\n');
}
