// An inline screenshot rendered at 192 × 144 CSS pixels can otherwise keep
// a full 4K decode alive for the lifetime of the conversation.
const pngPrefix = 'data:image/png;base64,';

export function largePng(src: string) {
  if (typeof createImageBitmap === 'undefined' || !src.startsWith(pngPrefix + 'iVBORw0KGgo')) return false;
  try {
    // First 24 bytes include the PNG signature and IHDR dimensions.
    const header = atob(src.slice(pngPrefix.length, pngPrefix.length + 32));
    const view = new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
    return view.getUint32(16) * view.getUint32(20) > 1_000_000;
  } catch {
    return false;
  }
}

async function thumbnail(src: string) {
  const blob = await (await fetch(src)).blob();
  // APNG has an animation control chunk before the first image data chunk.
  // Keep native playback for those images.
  const view = new DataView(await blob.arrayBuffer());
  for (let p = 8; p + 8 <= view.byteLength; p += 12 + view.getUint32(p)) {
    const type = view.getUint32(p + 4);
    if (type === 0x6163544c) return null; // acTL
    if (type === 0x49444154) break; // IDAT
  }
  const image = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(576 / image.width, 432 / image.height);
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
  } finally {
    image.close();
    canvas.width = canvas.height = 0;
  }
}

// Only one full-size decode at a time, even when several messages come into view.
let pending = Promise.resolve();
export function requestThumbnail(src: string, ready: (url: string) => void) {
  let cancelled = false;
  let url: string | undefined;
  pending = pending.then(async () => {
    if (cancelled) return;
    try {
      const blob = await thumbnail(src);
      if (blob && !cancelled) url = URL.createObjectURL(blob);
    } catch { /* The browser can still display the original. */ }
    if (!cancelled) ready(url ?? src);
  });
  return () => {
    cancelled = true;
    if (url) URL.revokeObjectURL(url);
  };
}
