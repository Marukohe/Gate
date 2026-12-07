import { posix } from 'node:path';
import type { refractor as RefractorInstance } from 'refractor/core';
import { fileHighlightLanguage } from './file-language.js';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

type SourceNode = ReturnType<typeof RefractorInstance.highlight>['children'][number];
type GrammarModule = { default: Parameters<typeof RefractorInstance.register>[0] };

// Static per-language loaders keep standalone bundles and first-file highlighting lean.
const languageLoaders: Record<string, () => Promise<GrammarModule>> = {
  javascript: () => import('refractor/javascript'),
  jsx: () => import('refractor/jsx'),
  typescript: () => import('refractor/typescript'),
  tsx: () => import('refractor/tsx'),
  python: () => import('refractor/python'),
  ruby: () => import('refractor/ruby'),
  rust: () => import('refractor/rust'),
  go: () => import('refractor/go'),
  c: () => import('refractor/c'),
  cpp: () => import('refractor/cpp'),
  csharp: () => import('refractor/csharp'),
  java: () => import('refractor/java'),
  kotlin: () => import('refractor/kotlin'),
  swift: () => import('refractor/swift'),
  php: () => import('refractor/php'),
  lua: () => import('refractor/lua'),
  r: () => import('refractor/r'),
  bash: () => import('refractor/bash'),
  powershell: () => import('refractor/powershell'),
  markup: () => import('refractor/markup'),
  css: () => import('refractor/css'),
  scss: () => import('refractor/scss'),
  sass: () => import('refractor/sass'),
  less: () => import('refractor/less'),
  json: () => import('refractor/json'),
  json5: () => import('refractor/json5'),
  yaml: () => import('refractor/yaml'),
  ini: () => import('refractor/ini'),
  toml: () => import('refractor/toml'),
  sql: () => import('refractor/sql'),
  markdown: () => import('refractor/markdown'),
  diff: () => import('refractor/diff'),
  cmake: () => import('refractor/cmake'),
  hcl: () => import('refractor/hcl'),
  docker: () => import('refractor/docker'),
  makefile: () => import('refractor/makefile'),
  ignore: () => import('refractor/ignore'),
};

let refractorPromise: Promise<typeof RefractorInstance> | undefined;
const loadedLanguages = new Set<string>();

async function loadRefractor(language: string) {
  const loader = languageLoaders[language];
  if (!loader) return undefined;
  refractorPromise ??= import('refractor/core').then((mod) => mod.refractor);
  const refractor = await refractorPromise;
  if (!loadedLanguages.has(language)) {
    const grammar = await loader();
    refractor.register(grammar.default);
    loadedLanguages.add(language);
  }
  return refractor;
}

function renderLines(nodes: readonly SourceNode[]): string[] {
  const lines = [''];
  for (const node of nodes) {
    let parts: string[];
    if (node.type === 'text') {
      parts = node.value.split('\n').map(escapeHtml);
    } else if (node.type === 'element') {
      const classes = node.properties.className;
      const children = renderLines(node.children);
      // Use only escaped source text and our own spans. Never copy grammar-generated tags or attributes.
      parts = Array.isArray(classes) && classes.length
        ? children.map((line) => line && `<span class="${escapeHtml(classes.join(' '))}">${line}</span>`)
        : children;
    } else {
      throw new Error('Unexpected syntax token');
    }
    lines[lines.length - 1] += parts[0];
    for (let index = 1; index < parts.length; index++) lines.push(parts[index]);
  }
  return lines;
}

async function sourceLines(filename: string, text: string): Promise<string[]> {
  const language = fileHighlightLanguage(filename, text.length);
  if (language) {
    try {
      const refractor = await loadRefractor(language);
      if (refractor) return renderLines(refractor.highlight(text, language).children);
    } catch { /* Keep the source readable if highlighting fails. */ }
  }
  return text.split('\n').map(escapeHtml);
}

export async function renderFileSource(path: string, text: string) {
  const filename = posix.basename(path);
  const lines = (await sourceLines(filename, text)).map((line, index) => {
    const number = index + 1;
    return `<span class="line" id="L${number}"><a href="#L${number}">${number}</a>${line || ' '}</span>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(filename)}</title><style>
    :root {
      color-scheme: light dark;
      --comment: #656b74; --keyword: #a626a4; --string: #407521; --literal: #9a5d00; --name: #1153b1; --property: #b21f2d;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --comment: #9299a6; --keyword: #c678dd; --string: #98c379; --literal: #d19a66; --name: #61afef; --property: #e06c75;
      }
    }
    body { margin: 0; font: 14px/1.6 ui-monospace, monospace; }
    header { padding: 12px 16px; border-bottom: 1px solid #8885; overflow-wrap: anywhere; }
    pre { margin: 0; padding: 12px 0; }
    pre > .line { display: block; min-height: 1.6em; padding-right: 16px; }
    pre > .line:target { background: #eab30840; }
    pre > .line > a { display: inline-block; width: 4em; padding-right: 1em; text-align: right; color: inherit; opacity: .5; text-decoration: none; user-select: none; }
    .token:is(.comment, .prolog, .doctype, .cdata) { color: var(--comment); }
    .token:is(.keyword, .atrule, .important) { color: var(--keyword); }
    .token:is(.string, .char, .attr-value, .selector, .regex, .inserted, .code-snippet, .code-inline) { color: var(--string); }
    .token:is(.number, .boolean, .constant, .class-name, .attr-name) { color: var(--literal); }
    .token:is(.function, .variable, .operator, .url) { color: var(--name); }
    .token:is(.property, .tag, .deleted, .title, .symbol) { color: var(--property); }
    .token.bold { font-weight: bold; }
    .token.italic { font-style: italic; }
    </style></head><body><header>${escapeHtml(path)}</header><pre>${lines}</pre></body></html>`;
}
