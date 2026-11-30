import { memo, type CSSProperties, type ReactNode } from 'react';
import { createElement, PrismAsyncLight, type SyntaxHighlighterProps } from 'react-syntax-highlighter';
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { codeLanguageAliases } from '@/lib/code-languages';
import { useUIStore } from '@/stores/ui-store';

const maxHighlightLength = 128 * 1024;
const extensions = new Map(Object.entries({
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx',
  py: 'py', pyi: 'py', rb: 'rb', rs: 'rust', go: 'go', c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', cs: 'cs', java: 'java',
  kt: 'kotlin', kts: 'kotlin', swift: 'swift', php: 'php', lua: 'lua', r: 'r',
  sh: 'sh', bash: 'bash', zsh: 'bash', ps1: 'powershell',
  html: 'html', htm: 'html', xml: 'xml', svg: 'svg', vue: 'markup',
  css: 'css', scss: 'scss', sass: 'sass', less: 'less',
  json: 'json', jsonc: 'json', json5: 'json5', yaml: 'yaml', yml: 'yaml',
  ini: 'ini', toml: 'toml', sql: 'sql', md: 'md', markdown: 'markdown',
  diff: 'diff', patch: 'diff', cmake: 'cmake', tf: 'hcl', hcl: 'hcl',
}));
const filenames = new Map(Object.entries({
  dockerfile: 'dockerfile', containerfile: 'dockerfile', makefile: 'makefile',
  'cmakelists.txt': 'cmake', '.gitignore': 'gitignore', '.dockerignore': 'gitignore',
  '.bashrc': 'bash', '.zshrc': 'bash',
}));

function fileLanguage(filename: string) {
  const name = filename.toLowerCase();
  const dot = name.lastIndexOf('.');
  const language = filenames.get(name) ?? (dot > 0 ? extensions.get(name.slice(dot + 1)) : undefined);
  return language && (codeLanguageAliases[language] ?? language);
}

// One row per source line keeps the gutter aligned through wrapping and out of copied text.
function sourceLine(content: ReactNode, index: number) {
  return <span className="file-line" key={index}>
    <span className="file-line-number" aria-hidden="true">{index + 1}</span>
    <span className="file-line-content">{content}</span>
  </span>;
}

function plainLines(text: string) {
  const lines = text.split('\n');
  return lines.map((line, index) => sourceLine(index < lines.length - 1 ? `${line}\n` : line, index));
}

const renderHighlightedLines: NonNullable<SyntaxHighlighterProps['renderer']> = ({ rows, stylesheet, useInlineStyles }) =>
  rows.map((row, index) => sourceLine(createElement({ node: row, stylesheet, useInlineStyles, key: index }), index));

function SourceContent({ children }: { children: ReactNode }) {
  return children;
}

function SourceCode({ children }: { children: ReactNode }) {
  // Prism passes through source text until its asynchronous tokenizer is ready.
  return typeof children === 'string' ? plainLines(children) : children;
}

export const FileSource = memo(function FileSource({ filename, text, wrap }: { filename: string; text: string; wrap: boolean }) {
  const dark = useUIStore((state) => state.darkMode);
  const language = text.length > 0 && text.length <= maxHighlightLength ? fileLanguage(filename) : undefined;
  const lineCount = text.split('\n').length;

  return <pre aria-label="File content" className="file-text" data-wrap={wrap} tabIndex={0}
    style={{ '--line-number-width': `${Math.max(2, String(lineCount).length)}ch` } as CSSProperties}>
    {language
      ? <PrismAsyncLight language={language} style={dark ? oneDark : oneLight} PreTag={SourceContent} CodeTag={SourceCode}
          renderer={renderHighlightedLines}>{text}</PrismAsyncLight>
      : plainLines(text)}
  </pre>;
});
