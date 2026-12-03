export const nodeVersion = 'v24.23.0';
// Official nodejs.org/dist/v24.23.0/SHASUMS256.txt, for hosts without suitable npm.
export const checksums = new Map([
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
