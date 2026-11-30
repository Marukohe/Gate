import { posix } from 'node:path';
import type { refractor } from 'refractor/all';
import { fileHighlightLanguage } from './file-language.js';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

type SourceNode = ReturnType<typeof refractor.highlight>['children'][number];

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
      const { refractor } = await import('refractor/all');
      return renderLines(refractor.highlight(text, language).children);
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
