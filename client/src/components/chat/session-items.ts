import type { Item } from '@shared/types';
import type { ShellRun } from '@/stores/session-view-store';

// Rendering and mode switches need the same order, including consecutive commands
// and commands whose preceding item is outside the loaded history.
export function withShellRuns(items: Item[], runs: ShellRun[]): (Item | ShellRun)[] {
  if (!runs.length) return items;
  const after = new Map<string, ShellRun[]>();
  for (const run of runs) {
    if (run.afterItemId === undefined) continue;
    const group = after.get(run.afterItemId);
    if (group) group.push(run); else after.set(run.afterItemId, [run]);
  }
  const rows: (Item | ShellRun)[] = [];
  for (const item of items) {
    rows.push(item);
    const group = after.get(item.id);
    if (group) {
      for (const run of group) rows.push(run);
      after.delete(item.id);
    }
  }
  for (const run of runs) {
    if (run.afterItemId === undefined || after.has(run.afterItemId)) rows.push(run);
  }
  return rows;
}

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
