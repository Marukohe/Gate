const pending = new Set<'settings' | 'handbook'>();
const warn = (event: BeforeUnloadEvent) => event.preventDefault();

/** One tab-wide warning, even when the editors belong to different teams. */
export function warnForTeamDrafts(kind: 'settings' | 'handbook', dirty: boolean) {
  if (dirty === pending.has(kind)) return;
  if (dirty) {
    if (!pending.size) window.addEventListener('beforeunload', warn);
    pending.add(kind);
  } else {
    pending.delete(kind);
    if (!pending.size) window.removeEventListener('beforeunload', warn);
  }
}
