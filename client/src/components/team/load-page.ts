import type { TeamView } from './TeamView';

// React waits 300 ms before it replaces a Suspense fallback, so a lazy page would open late even from the cache.
export const teamPage: { View?: typeof TeamView } = {};
export const loadTeamPage = async () => { teamPage.View = (await import('./TeamView')).TeamView; };
