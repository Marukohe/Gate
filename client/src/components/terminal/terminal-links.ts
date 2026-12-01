import type { Terminal } from 'ghostty-web';
import { messageUrl } from '@/lib/message-url';
import type { TerminalTarget } from './TerminalPane';

export type TerminalLink = { url: string; href: string };

const oscPrefix = '\x1b]8;';
// eslint-disable-next-line no-control-regex -- OSC uses BEL or ST as its terminator.
const oscEnd = /\x07|\x1b\\/;
// eslint-disable-next-line no-control-regex -- OSC delimiters are terminal control characters.
const oscLink = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b\r\n]*)(?:\x07|\x1b\\)/g;

export function createTerminalOutput() {
  const decoder = new TextDecoder();
  const links = new Set<string>();
  let pending = '';
  let discard = false;
  return {
    links,
    read(data: ArrayBuffer) {
      let text = pending + decoder.decode(data, { stream: true });
      pending = '';
      if (discard) {
        const end = oscEnd.exec(text);
        if (!end) {
          if (text.endsWith('\x1b')) pending = '\x1b';
          return '';
        }
        text = text.slice(end.index + end[0].length);
        discard = false;
      }
      const start = text.lastIndexOf(oscPrefix);
      const lastEscape = text.lastIndexOf('\x1b');
      const suffix = lastEscape >= 0 ? text.slice(lastEscape) : '';
      let split = text.length;
      if (start >= 0 && !oscEnd.test(text.slice(start + oscPrefix.length))) split = start;
      else if (suffix && oscPrefix.startsWith(suffix)) split = lastEscape;
      pending = text.slice(split);
      if (pending.length > 8_192) {
        discard = true;
        pending = pending.endsWith('\x1b') ? '\x1b' : '';
      }
      // Ghostty Web 0.4 cannot return the target URI and can stall on reuse after OSC 8.
      // Keep the displayed link labels and handle the destinations outside the renderer.
      return text.slice(0, split).replace(oscLink, (_sequence, url: string) => {
        if (url) {
          links.delete(url);
          links.add(url);
          const oldest = links.values().next().value;
          if (links.size > 100 && oldest) links.delete(oldest);
        }
        return '';
      });
    },
  };
}

export function readTerminalLinks(terminal: Terminal, target: TerminalTarget, recentLinks: Set<string>): TerminalLink[] {
  const buffer = terminal.buffer.active;
  const firstRow = Math.max(0, buffer.length - terminal.rows - Math.floor(terminal.getViewportY()));
  const lastRow = Math.min(buffer.length, firstRow + terminal.rows);
  const endpoint = `/api/servers/${encodeURIComponent(target.serverId)}/sessions/${encodeURIComponent(target.threadId)}/file`;
  const links = new Map<string, TerminalLink>();
  const add = (value: string) => {
    if (!value || links.size >= 100) return;
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') links.set(value, { url: value, href: url.href });
      else if (url.protocol === 'file:') {
        const href = messageUrl(value, endpoint);
        if (href) links.set(value, { url: value, href });
      }
    } catch { /* The canvas can contain partial or malformed URL text. */ }
  };
  let text = '';
  for (let row = firstRow; row < lastRow; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    // Ghostty sets isWrapped on the continuation row.
    text += (line.isWrapped ? '' : '\n') + line.translateToString(true);
  }
  for (const [url] of text.matchAll(/(?:https?:\/\/|file:\/\/)[^\s<>"'`\\\u2500-\u257f]+/gi)) {
    add(url.replace(/[.,;!]+$/, ''));
  }
  for (const url of [...recentLinks].reverse()) add(url);
  return [...links.values()];
}
