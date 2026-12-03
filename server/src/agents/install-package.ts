import { checksums, nodeVersion } from '../node-release.js';
import { quote } from '../ssh.js';
import type { InstallRecipe } from './backend.js';
import type { ToolDefinition } from '../types.js';

type RunScript = (script: string, timeout?: number) => Promise<string>;
type Release = { version: string; companionVersion?: string; url?: string; sha512?: string };

async function releaseMetadata(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok) throw new Error('Release lookup failed.');
  const { version, url: download, sha512 } = await response.json() as Release;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version.');
  return { version, url: download, sha512 };
}

export async function latestRelease(recipe: InstallRecipe, platform: string): Promise<Release> {
  if (!recipe.archive) {
    const npm = (name: string) => releaseMetadata('https://registry.npmjs.org/' + name + '/latest');
    const [main, cli] = await Promise.all([npm(recipe.npm), recipe.companion && npm(recipe.companion.npm)]);
    return { version: main.version, companionVersion: cli?.version };
  }
  const { version, url: download, sha512 } = await releaseMetadata(recipe.archive.manifest(platform));
  if (!download?.startsWith(recipe.archive.prefix) || typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(sha512)) {
    throw new Error('Invalid download metadata.');
  }
  return { version, url: download, sha512 };
}

function npmRuntime(platform: string) {
  const archive = `node-${nodeVersion}-${platform}`;
  return `if ! (command -v npm && node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 19 ? 0 : 1)') >/dev/null 2>&1; then
    runtime="$root/${archive}"
    if [ ! -x "$runtime/bin/npm" ]; then
      curl -fsSL --max-time 180 'https://nodejs.org/dist/${nodeVersion}/${archive}.tar.gz' -o node.tar.gz
      verify 256 '${checksums.get(platform)}' node.tar.gz
      tar -xzf node.tar.gz
      if ! mv ${archive} "$runtime"; then [ -x "$runtime/bin/npm" ] || exit 1; fi
      rm node.tar.gz
    fi
    export PATH="$runtime/bin:$PATH"
  fi
  ln -s "$(command -v node)" bin/node`;
}

export async function installPackage(run: RunScript, platform: string, tool: ToolDefinition, recipe: InstallRecipe,
  release: Release, companion?: string) {
  const packages = recipe.npm ? [recipe.npm + '@' + release.version] : [];
  if (recipe.companion && !companion) packages.push(recipe.companion.npm + '@' + release.companionVersion);
  const install = !recipe.archive ? `${npmRuntime(platform)}
  npm install --global --prefix "$dir" --registry=https://registry.npmjs.org --no-audit --no-fund --loglevel=error ${packages.map(quote).join(' ')}
  ${companion && recipe.companion ? `ln -s ${quote(companion)} bin/${recipe.companion.executable}` : ''}`
    : `curl -fsSL --max-time 240 ${quote(release.url!)} -o payload
  verify 512 ${quote(release.sha512!)} payload
  tar -xzf payload ${quote(recipe.archive.member)}
  mv ${quote(recipe.archive.member)} bin/${tool.executable}
  chmod 700 bin/${tool.executable}
  rm -f payload`;
  // Each installation has its own prefix. Only the verified path is published in SQLite.
  const result = await run(`set -eu
  umask 077
  root="$HOME/.gate/tools"
  mkdir -p "$root"
  dir=$(mktemp -d "$root/${tool.id}.XXXXXXXX")
  trap 'rm -rf "$dir"' EXIT
  cd "$dir"
  mkdir bin
  exec </dev/null
  verify() {
    if command -v shasum >/dev/null; then
      printf '%s  %s\\n' "$2" "$3" | shasum -a "$1" -c - >/dev/null
    else
      printf '%s  %s\\n' "$2" "$3" | "sha$1sum" -c - >/dev/null
    fi
  }
  ${install}
  export PATH="$dir/bin:$PATH"
  "$dir/bin/${tool.executable}" --version </dev/null >/dev/null
  ${recipe.companion ? `"$dir/bin/${recipe.companion.executable}" --version </dev/null >/dev/null` : ''}
  trap - EXIT
  printf '\\ngate-file:%s\\n' "$dir/bin/${tool.executable}"`, 480_000);
  const file = result.trimEnd().split('\n').at(-1)?.match(/^gate-file:(\/[^\0\r\n]+)$/)?.[1];
  if (!file) throw new Error('Missing installation path.');
  return file;
}
