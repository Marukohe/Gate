import { quote } from '../ssh.js';
import type { InstallRecipe } from './backend.js';
import type { ToolDefinition } from '../types.js';

export type RunScript = (script: string, timeout?: number) => Promise<string>;
export type Release = { version: string; url?: string; sha512?: string };

const nodeVersion = 'v24.23.0';
// Official nodejs.org/dist/v24.23.0/SHASUMS256.txt, for hosts without suitable npm.
const checksums = new Map([
  ['darwin-arm64', 'fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6'],
  ['darwin-x64', 'fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666'],
  ['linux-arm64', 'bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd'],
  ['linux-x64', '87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a'],
]);

export function platformKey(os: string, machine: string) {
  const arch = machine === 'x86_64' ? 'x64' : machine === 'aarch64' ? 'arm64' : machine;
  const key = os.toLowerCase() + '-' + arch;
  if (!checksums.has(key)) throw new Error('Install requires Linux or macOS on x64 or arm64.');
  return key;
}

export async function latestRelease(recipe: InstallRecipe, platform: string): Promise<Release> {
  const target = platform.replace('-x64', '_amd64').replace('-arm64', '_arm64');
  const url = recipe.npm ? 'https://registry.npmjs.org/' + recipe.npm + '/latest'
    : `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${target}.json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok) throw new Error('Release lookup failed.');
  const { version, url: download, sha512 } = await response.json() as Release;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version.');
  if (recipe.npm) return { version };
  if (!download?.startsWith('https://storage.googleapis.com/antigravity-public/') || !sha512 || !/^[a-f0-9]{128}$/.test(sha512)) {
    throw new Error('Invalid Antigravity release.');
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
  const packages = [recipe.npm + '@' + release.version];
  if (recipe.companion && !companion) packages.push(recipe.companion.npm + '@latest');
  const install = recipe.npm ? `${npmRuntime(platform)}
  npm install --global --prefix "$dir" --registry=https://registry.npmjs.org --no-audit --no-fund --loglevel=error ${packages.map(quote).join(' ')}
  ${companion && recipe.companion ? `ln -s ${quote(companion)} bin/${recipe.companion.executable}` : ''}`
    : `curl -fsSL --max-time 240 ${quote(release.url!)} -o payload
  verify 512 ${quote(release.sha512!)} payload
  ${release.url!.includes('.tar.gz') ? 'tar -xzf payload antigravity && mv antigravity bin/agy' : 'mv payload bin/agy'}
  chmod 700 bin/agy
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
  ${recipe.companion ? '"$dir/bin/claude" --version </dev/null >/dev/null' : ''}
  trap - EXIT
  printf '\\ngate-file:%s\\n' "$dir/bin/${tool.executable}"`, 480_000);
  const file = result.trimEnd().split('\n').at(-1)?.match(/^gate-file:(\/[^\0\r\n]+)$/)?.[1];
  if (!file) throw new Error('Missing installation path.');
  return file;
}
