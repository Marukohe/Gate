import { posix } from 'node:path';
import type { Client } from 'ssh2';
import { execRemote, quote } from '../ssh.js';
import { checksums, nodeVersion as version, platformKey } from '../node-release.js';

export async function desktopNode(ssh: Client, root: string, existing?: string) {
  if (existing && await execRemote(ssh, `${quote(existing)} -p 'Number(process.versions.node.split(".")[0]) >= 20'`).catch(() => '') === 'true') {
    return existing;
  }

  const machine = await execRemote(ssh, 'uname -m');
  if (machine !== 'arm64' && machine !== 'x86_64') throw new Error('Unsupported Mac architecture: ' + machine);
  const platform = platformKey('darwin', machine);
  const release = `node-${version}-${platform}`;
  const directory = posix.join(root, release);
  const node = posix.join(directory, 'bin/node');
  // Extract in private temporary storage; concurrent deployments only publish complete files.
  const script = `set -eu
umask 077
mkdir -p ${quote(directory + '/bin')}
if [ -x ${quote(node)} ] && [ "$(${quote(node)} --version)" = ${quote(version)} ]; then exit 0; fi
tmp=$(mktemp -d ${quote(directory + '/install.XXXXXX')})
trap 'rm -rf "$tmp"' EXIT
/usr/bin/curl --fail --silent --show-error --location --max-time 180 ${quote('https://nodejs.org/dist/' + version + '/' + release + '.tar.gz')} -o "$tmp/archive"
cd "$tmp"
echo '${checksums.get(platform)}  archive' | /usr/bin/shasum -a 256 -c - >/dev/null
/usr/bin/tar -xzf archive ${quote(release + '/bin/node')} ${quote(release + '/LICENSE')}
./${release}/bin/node --version >/dev/null
mv ${quote(release + '/LICENSE')} ${quote(directory + '/LICENSE')}
mv ${quote(release + '/bin/node')} ${quote(node)}`;
  try { await execRemote(ssh, 'sh -c ' + quote(script), 200_000); }
  catch (error) { throw new Error('Could not install the private Node.js runtime on the Mac: ' + (error as Error).message); }
  return node;
}
