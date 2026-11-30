const maxHighlightLength = 128 * 1024;
const extensions = new Map(Object.entries({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  py: 'python', pyi: 'python', rb: 'ruby', rs: 'rust', go: 'go', c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', cs: 'csharp', java: 'java',
  kt: 'kotlin', kts: 'kotlin', swift: 'swift', php: 'php', lua: 'lua', r: 'r',
  sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup',
  css: 'css', scss: 'scss', sass: 'sass', less: 'less',
  json: 'json', jsonc: 'json', json5: 'json5', yaml: 'yaml', yml: 'yaml',
  ini: 'ini', toml: 'toml', sql: 'sql', md: 'markdown', markdown: 'markdown',
  diff: 'diff', patch: 'diff', cmake: 'cmake', tf: 'hcl', hcl: 'hcl',
}));
const filenames = new Map(Object.entries({
  dockerfile: 'docker', containerfile: 'docker', makefile: 'makefile',
  'cmakelists.txt': 'cmake', '.gitignore': 'ignore', '.dockerignore': 'ignore',
  '.bashrc': 'bash', '.zshrc': 'bash',
}));

export function fileHighlightLanguage(filename: string, textLength: number) {
  if (!textLength || textLength > maxHighlightLength) return undefined;
  const name = filename.toLowerCase();
  const dot = name.lastIndexOf('.');
  return filenames.get(name) ?? (dot > 0 ? extensions.get(name.slice(dot + 1)) : undefined);
}
