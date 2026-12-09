import type { Item } from '@shared/types';

export function mergeItems(old: Item[], incoming: Item[]) {
  if (!incoming.length) return old;
  if (!old.length) return incoming;
  if (incoming.length === 1) {
    const item = incoming[0];
    const last = old.length - 1;
    if (old[last].id === item.id) {
      const next = old.slice();
      next[last] = item;
      return next;
    }
    const index = old.findIndex((entry) => entry.id === item.id);
    if (index < 0) return [...old, item];
    const next = old.slice();
    next[index] = item;
    return next;
  }
  const result = new Map(old.map((item) => [item.id, item]));
  for (const item of incoming) result.set(item.id, item);
  return [...result.values()];
}

export function applyDeltas(items: Item[], deltas: Map<string, string>) {
  if (!items.length || !deltas.size) return items;
  // Streaming almost always targets the final item.
  if (deltas.size === 1) {
    const [itemId, delta] = deltas.entries().next().value!;
    const last = items.length - 1;
    if (items[last].id === itemId) {
      const next = items.slice();
      next[last] = { ...items[last], text: (items[last].text + delta).slice(-200_000) };
      return next;
    }
  }
  let changed = false;
  const next = items.map((item) => {
    const delta = deltas.get(item.id);
    if (delta === undefined) return item;
    changed = true;
    return { ...item, text: (item.text + delta).slice(-200_000) };
  });
  return changed ? next : items;
}
