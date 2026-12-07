import { messageUrl } from './message-url';
import type { FilePreview } from '../../../server/src/types';

export interface HtmlPreviewResult {
  html: string;
  hasScripts: boolean;
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_ASSET_BYTES = 1024 * 1024;
const MAX_TOTAL_TEXT_BYTES = 3 * 1024 * 1024;
const MAX_LOCAL_ASSETS = 12;
const MAX_CONCURRENT_FETCHES = 4;
const ASSET_TIMEOUT_MS = 5_000;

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
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(''));
}

function assetSignal(parent: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASSET_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => { clearTimeout(timer); parent.removeEventListener('abort', onAbort); },
  };
}

function createLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try { return await fn(); }
    finally { active--; queue.shift()?.(); }
  };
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
  const limit = createLimiter(MAX_CONCURRENT_FETCHES);
  const images = new Map<string, Promise<string>>();
  const textCache = new Map<string, Promise<{ path: string; text: string } | null>>();
  const importMap = new Map<string, string>();
  const moduleIds = new Map<string, string>();
  const scheduledModules = new Set<string>();
  const pendingModules: Promise<unknown>[] = [];
  let totalTextBytes = 0;
  const embedded: Promise<void>[] = [];

  const readLocalText = (raw: string, baseDir: string): Promise<{ path: string; text: string } | null> => {
    const candidates = localCandidates(raw, baseDir);
    if (!candidates.length) return Promise.resolve(null);
    const cacheKey = `${baseDir}\0${raw}`;
    let pending = textCache.get(cacheKey);
    if (!pending) {
      if (textCache.size >= MAX_LOCAL_ASSETS || totalTextBytes >= MAX_TOTAL_TEXT_BYTES) return Promise.resolve(null);
      pending = limit(async () => {
        for (const candidate of candidates) {
          if (signal.aborted || totalTextBytes >= MAX_TOTAL_TEXT_BYTES) return null;
          const url = `${endpoint}?${new URLSearchParams({ path: candidate, view: 'preview' })}`;
          const guard = assetSignal(signal);
          try {
            const response = await fetch(url, { signal: guard.signal, redirect: 'error' });
            if (!response.ok) { await response.body?.cancel(); continue; }
            const payload = await response.json() as FilePreview;
            if (payload.kind === 'text' && payload.text.length <= MAX_TEXT_ASSET_BYTES &&
                totalTextBytes + payload.text.length <= MAX_TOTAL_TEXT_BYTES) {
              totalTextBytes += payload.text.length;
              return { path: candidate, text: payload.text };
            }
          } catch {
            if (signal.aborted) return null;
          } finally {
            guard.cleanup();
          }
        }
        return null;
      });
      textCache.set(cacheKey, pending);
    }
    return pending;
  };

  // Rewrite static ES module imports to flat importmap entries so each module is encoded once (no exponential nesting).
  const rewriteModuleImports = async (source: string, moduleDir: string): Promise<string> => {
    const matches: { start: number; end: number; specifier: string; prefix: string; quote: string }[] = [];
    const patterns = [
      /\b(from\s*)(['"])((?:\.\.?\/|\/)[^'"\r\n]+)\2/g,
      /\b(import\s*)(['"])((?:\.\.?\/|\/)[^'"\r\n]+)\2/g,
    ];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(source)) !== null) {
        matches.push({ start: match.index, end: match.index + match[0].length, prefix: match[1], quote: match[2], specifier: match[3] });
      }
    }
    if (!matches.length) return source;
    matches.sort((a, b) => a.start - b.start);
    const resolvedIds = await Promise.all(matches.map(async (item) => {
      const target = await readLocalText(item.specifier, item.specifier.startsWith('/') ? directory : moduleDir);
      if (!target) return null;
      let id = moduleIds.get(target.path);
      if (!id) {
        id = `@gate-preview/m${moduleIds.size}`;
        moduleIds.set(target.path, id);
      }
      if (!scheduledModules.has(target.path)) {
        scheduledModules.add(target.path);
        const currentId = id;
        pendingModules.push(rewriteModuleImports(target.text, posixDirname(target.path)).then((rewritten) => {
          importMap.set(currentId, `data:text/javascript;base64,${toBase64Utf8(rewritten)}`);
        }).catch(() => {}));
      }
      return id;
    }));
    let out = '';
    let cursor = 0;
    for (let i = 0; i < matches.length; i++) {
      const item = matches[i];
      if (item.start < cursor) continue;
      const mapped = resolvedIds[i];
      if (!mapped) continue;
      out += source.slice(cursor, item.start) + `${item.prefix}${item.quote}${mapped}${item.quote}`;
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
        if (!images.has(cacheKey) && images.size < MAX_LOCAL_ASSETS) {
          images.set(cacheKey, limit(async () => {
            for (const url of valid) {
              const src = await inlineImage(new URL(url, location.href).href, signal);
              if (src) return src;
            }
            return '';
          }));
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
            const code = isModule ? await rewriteModuleImports(file.text, posixDirname(file.path)) : file.text;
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
        embedded.push(rewriteModuleImports(original, directory).then((code) => {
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
  while (pendingModules.length) {
    const batch = pendingModules.splice(0, pendingModules.length);
    await Promise.all(batch);
  }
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
  if (allowScripts && importMap.size) {
    const mapScript = inert.createElement('script');
    mapScript.type = 'importmap';
    mapScript.textContent = JSON.stringify({ imports: Object.fromEntries(importMap) }).replace(/<\/script/gi, '<\\/script');
    head.prepend(policy, viewport, mapScript);
  } else {
    head.prepend(policy, viewport);
  }
  return { html: '<!doctype html>' + html.outerHTML, hasScripts };
}

async function inlineImage(url: string, signal: AbortSignal) {
  const guard = assetSignal(signal);
  try {
    const response = await fetch(url, { signal: guard.signal, redirect: 'error' });
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !/^image\/(png|jpeg|gif|webp|avif|bmp|x-icon)$/.test(type) ||
        Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
      await response.body?.cancel();
      return '';
    }
    const image = await response.blob();
    if (image.size > MAX_IMAGE_BYTES) return '';
    return await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(image);
    });
  } catch { return ''; }
  finally { guard.cleanup(); }
}
