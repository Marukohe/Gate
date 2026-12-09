export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Keep a bounded FIFO cache (e.g. finished turn outcomes) without unbounded memory growth.
export function recordBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = 128) {
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
