import { useEffect, useState, type ComponentProps } from 'react';
import { loadTeamPage, teamPage } from './load-page';
import type { TeamView } from './TeamView';

export function TeamPage(props: ComponentProps<typeof TeamView>) {
  const [View, setView] = useState(() => teamPage.View);
  const [error, setError] = useState<Error>();
  useEffect(() => { if (!View) loadTeamPage().then(() => setView(() => teamPage.View), setError); }, [View]);
  if (error) throw error;
  return View ? <View {...props} /> : null;
}
