import { messageUrl } from './message-url';
import type { FilePreview } from '../../../server/src/types';

export interface HtmlPreviewResult {
  html: string;
  hasScripts: boolean;
}

const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_ASSETS = 24;

function posixDirname(path: string) {
  const clean = path.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

function resolveRelativePath(baseDir: string, specifier: string) {
  const parts = (specifier.startsWith('/') ? specifier : `${baseDir.replace(/\/$/, '')}/${specifier}`).split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return '/' + resolved.join('/');
}

function localCandidates(raw: string, directory: string): string[] {
  const trimmed = raw.trim().split(/[?#]/)[0];
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//') || /[\0\r\n]/.test(trimmed)) return [];
  let decoded = trimmed;
  try { decoded = decodeURIComponent(trimmed); } catch { /* Keep literal percent signs. */ }
  if (decoded.startsWith('/')) {
    const underDir = resolveRelativePath(directory, decoded.slice(1));
    return underDir === decoded ? [decoded] : [underDir, decoded];
  }
  return [resolveRelativePath(directory, decoded)];
}

function toBase64Utf8(text: string) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Parse inside a template's inert document: original resource URLs never load in Gate's document.
// The result belongs only in an opaque sandboxed iframe (never allow-same-origin), never in the app DOM.
export async function htmlPreview(
  text: string,
  endpoint: string,
  directory: string,
  signal: AbortSignal,
  options: { allowScripts?: boolean } = {},
): Promise<HtmlPreviewResult> {
  const allowScripts = !!options.allowScripts;
  const inert = document.createElement('template').content.ownerDocument;
  const html = inert.createElement('html');
  html.innerHTML = text;
  let hasScripts = html.querySelector('script') !== null;
  if (!hasScripts) {
    for (const node of html.querySelectorAll('*')) {
      for (const attr of node.attributes) {
        if (/^on/i.test(attr.name)) { hasScripts = true; break; }
      }
      if (hasScripts) break;
    }
  }
  html.querySelectorAll(allowScripts
    ? 'iframe,object,embed,base,meta'
    : 'script,iframe,object,embed,base,link,meta,template').forEach((node) => node.remove());

  const imageSources = new Set(['data:']);
  const scriptSources = new Set<string>();
  const styleSources = new Set<string>();
  const fontSources = new Set<string>();
  const fileEndpoint = new URL(endpoint, location.href);
  const images = new Map<string, Promise<string>>();
  const textCache = new Map<string, Promise<{ path: string; text: string } | null>>();
  const moduleDataUrls = new Map<string, Promise<string | null>>();
  const embedded: Promise<void>[] = [];

  const readLocalText = (raw: string, baseDir: string): Promise<{ path: string; text: string } | null> => {
    const candidates = localCandidates(raw, baseDir);
    if (!candidates.length) return Promise.resolve(null);
    const cacheKey = `${baseDir}\0${raw}`;
    let pending = textCache.get(cacheKey);
    if (!pending) {
      if (textCache.size >= MAX_LOCAL_ASSETS) return Promise.resolve(null);
      pending = (async () => {
        for (const candidate of candidates) {
          const url = `${endpoint}?${new URLSearchParams({ path: candidate, view: 'preview' })}`;
          try {
            const response = await fetch(url, { signal, redirect: 'error' });
            if (!response.ok) { await response.body?.cancel(); continue; }
            const payload = await response.json() as FilePreview;
            if (payload.kind === 'text' && payload.text.length <= MAX_ASSET_BYTES) {
              return { path: candidate, text: payload.text };
            }
          } catch {
            if (signal.aborted) return null;
          }
        }
        return null;
      })();
      textCache.set(cacheKey, pending);
    }
    return pending;
  };

  const inlineModuleSource = async (source: string, moduleDir: string, stack = new Set<string>()): Promise<string> => {
    const matches: { full: string; start: number; end: number; specifier: string; replace: (nextUrl: string) => string }[] = [];
    const patterns: [RegExp, (m: RegExpExecArray, nextUrl: string) => string][] = [
      [/\b(from\s*)(['"])((?:\.\.?\/|\/)[^'"]+)\2/g, (m, nextUrl) => `${m[1]}${m[2]}${nextUrl}${m[2]}`],
      [/\b(import\s*)(['"])((?:\.\.?\/|\/)[^'"]+)\2/g, (m, nextUrl) => `${m[1]}${m[2]}${nextUrl}${m[2]}`],
      [/\b(import\s*\(\s*)(['"])((?:\.\.?\/|\/)[^'"]+)\2(\s*\))/g, (m, nextUrl) => `${m[1]}${m[2]}${nextUrl}${m[2]}${m[4]}`],
    ];
    for (const [regex, build] of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(source)) !== null) {
        const current = match;
        matches.push({
          full: current[0],
          start: current.index,
          end: current.index + current[0].length,
          specifier: current[3],
          replace: (nextUrl) => build(current, nextUrl),
        });
      }
    }
    if (!matches.length) return source;
    matches.sort((a, b) => a.start - b.start);
    const resolved = await Promise.all(matches.map(async (item) => {
      const target = await readLocalText(item.specifier, item.specifier.startsWith('/') ? directory : moduleDir);
      if (!target || stack.has(target.path)) return null;
      let dataUrlPromise = moduleDataUrls.get(target.path);
      if (!dataUrlPromise) {
        const nextStack = new Set(stack);
        nextStack.add(target.path);
        dataUrlPromise = inlineModuleSource(target.text, posixDirname(target.path), nextStack)
          .then((rewritten) => `data:text/javascript;base64,${toBase64Utf8(rewritten)}`)
          .catch(() => null);
        moduleDataUrls.set(target.path, dataUrlPromise);
      }
      return dataUrlPromise;
    }));
    let out = '';
    let cursor = 0;
    for (let i = 0; i < matches.length; i++) {
      const item = matches[i];
      if (item.start < cursor) continue;
      const nextUrl = resolved[i];
      if (!nextUrl) continue;
      out += source.slice(cursor, item.start) + item.replace(nextUrl);
      cursor = item.end;
    }
    return out + source.slice(cursor);
  };

  const inlineLocalImage = (raw: string, node: Element, attribute: string) => {
    const candidates = allowScripts && raw.trim().startsWith('/') && !raw.trim().startsWith('//')
      ? localCandidates(raw, directory).map((path) => `${endpoint}?${new URLSearchParams({ path })}`)
      : [messageUrl(raw, endpoint, directory)];
    const valid = candidates.filter((url) => url && !url.startsWith('#'));
    if (!valid.length) { node.removeAttribute(attribute); return; }
    try {
      const first = new URL(valid[0], location.href);
      if (!['http:', 'https:', 'data:'].includes(first.protocol)) { node.removeAttribute(attribute); return; }
      if (first.origin === fileEndpoint.origin && first.pathname === fileEndpoint.pathname) {
        const cacheKey = valid.join('\0');
        // An opaque iframe cannot use the browser's sign-in cookie. Read images in the parent first.
        if (!images.has(cacheKey) && images.size < 12) {
          images.set(cacheKey, (async () => {
            for (const url of valid) {
              const src = await inlineImage(new URL(url, location.href).href, signal);
              if (src) return src;
            }
            return '';
          })());
        }
        embedded.push((images.get(cacheKey) ?? Promise.resolve('')).then((src) => {
          if (src) node.setAttribute(attribute, src); else node.removeAttribute(attribute);
        }));
      } else {
        node.setAttribute(attribute, first.href);
        if (first.protocol !== 'data:') imageSources.add(first.origin + first.pathname);
      }
    } catch { node.removeAttribute(attribute); }
  };

  for (const node of [...html.querySelectorAll('*')]) {
    for (const attribute of [...node.attributes]) {
      if ((!allowScripts && /^on/i.test(attribute.name)) || ['srcdoc', 'srcset', 'ping', 'autofocus'].includes(attribute.name)) {
        node.removeAttribute(attribute.name);
      }
    }
    if (allowScripts && node.tagName === 'LINK') {
      const rel = (node.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      const href = node.getAttribute('href') ?? '';
      if (rel.includes('stylesheet') && href) {
        const local = localCandidates(href, directory);
        if (local.length) {
          embedded.push(readLocalText(href, directory).then((file) => {
            if (!file) { node.remove(); return; }
            const style = inert.createElement('style');
            style.textContent = file.text.replace(/<\/style/gi, '<\\/style');
            node.replaceWith(style);
          }));
        } else {
          try {
            const absolute = new URL(href, location.href);
            if (absolute.protocol === 'https:') {
              node.setAttribute('href', absolute.href);
              node.setAttribute('referrerpolicy', 'no-referrer');
              node.removeAttribute('integrity');
              node.removeAttribute('crossorigin');
              styleSources.add(absolute.origin + absolute.pathname);
              fontSources.add(absolute.origin);
            } else node.remove();
          } catch { node.remove(); }
        }
      } else {
        node.remove();
      }
      continue;
    }
    if (allowScripts && node.tagName === 'SCRIPT') {
      const src = node.getAttribute('src');
      const isModule = (node.getAttribute('type') ?? '').trim().toLowerCase() === 'module';
      if (src) {
        const local = localCandidates(src, directory);
        if (local.length) {
          embedded.push(readLocalText(src, directory).then(async (file) => {
            if (!file) { node.remove(); return; }
            const code = isModule ? await inlineModuleSource(file.text, posixDirname(file.path)) : file.text;
            node.removeAttribute('src');
            node.removeAttribute('integrity');
            node.removeAttribute('crossorigin');
            node.textContent = code.replace(/<\/script/gi, '<\\/script');
          }));
        } else {
          try {
            const absolute = new URL(src, location.href);
            if (absolute.protocol === 'https:') {
              node.setAttribute('src', absolute.href);
              node.setAttribute('referrerpolicy', 'no-referrer');
              scriptSources.add(absolute.origin + absolute.pathname);
            } else node.remove();
          } catch { node.remove(); }
        }
      } else if (isModule && node.textContent) {
        const original = node.textContent;
        embedded.push(inlineModuleSource(original, directory).then((code) => {
          node.textContent = code.replace(/<\/script/gi, '<\\/script');
        }));
      }
      continue;
    }
    if (node.tagName === 'IMG' || node.localName === 'image') {
      const attribute = node.tagName === 'IMG' ? 'src' : node.hasAttribute('href') ? 'href' : 'xlink:href';
      inlineLocalImage(node.getAttribute(attribute) ?? '', node, attribute);
    }
    // Keep in-document anchors; this is a self-contained preview, not a nested browser.
    if (node.localName === 'a') {
      for (const attribute of ['href', 'xlink:href']) {
        if (!node.getAttribute(attribute)?.startsWith('#')) node.removeAttribute(attribute);
      }
      node.removeAttribute('target');
    }
  }
  await Promise.all(embedded);
  const head = html.querySelector('head') ?? html.insertBefore(inert.createElement('head'), html.firstChild);
  const policy = inert.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  if (allowScripts) {
    const extraScripts = scriptSources.size ? ` ${[...scriptSources].join(' ')}` : '';
    const extraStyles = styleSources.size ? ` ${[...styleSources].join(' ')}` : '';
    const extraFonts = fontSources.size ? ` ${[...fontSources].join(' ')}` : '';
    policy.content = `default-src 'none'; script-src 'unsafe-inline' data: blob:${extraScripts}; style-src 'unsafe-inline'${extraStyles}; img-src ${[...imageSources].join(' ')} blob:; font-src data:${extraFonts}; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  } else {
    policy.content = `default-src 'none'; img-src ${[...imageSources].join(' ')}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
  }
  const viewport = inert.createElement('meta');
  viewport.name = 'viewport'; viewport.content = 'width=device-width, initial-scale=1';
  head.prepend(policy, viewport);
  return { html: '<!doctype html>' + html.outerHTML, hasScripts };
}

async function inlineImage(url: string, signal: AbortSignal) {
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !/^image\/(png|jpeg|gif|webp|avif|bmp|x-icon)$/.test(type) ||
        Number(response.headers.get('content-length')) > MAX_ASSET_BYTES) {
      await response.body?.cancel();
      return '';
    }
    const image = await response.blob();
    if (image.size > MAX_ASSET_BYTES) return '';
    return await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(image);
    });
  } catch { return ''; }
}
