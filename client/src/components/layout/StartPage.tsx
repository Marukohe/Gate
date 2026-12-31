import { Plus } from 'lucide-react';
import { GateMark } from '@/components/GateMark';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { serverLabel, type ServerGroup } from '@/lib/server-groups';
import { canStart, toolNames } from '@/lib/sign-in';

/** The page without a conversation. It leads a new user from the first server to the first conversation. */
export function StartPage({ groups, error, onAddServer, onNew, onInstall }: {
  groups?: ServerGroup[]; error?: string; onAddServer: () => void; onNew: (serverKey: string) => void; onInstall: (accountId: string) => void;
}) {
  const ready = groups?.filter((group) => group.connections.some(canStart)) ?? [];
  const page = describe();
  function describe(): { title: string; text?: string; action?: 'add' | 'new' | 'install' } {
    if (!groups) return { title: 'No conversation open' };
    if (!groups.length) return { title: 'Add your first server', text: 'Use this machine, or connect another one over SSH.', action: 'add' };
    const [only] = groups;
    // Conversations that already exist on the machine appear in the sidebar at once.
    if (groups.length === 1 && !only.sessions.length && !only.hasTeamSessions) {
      const usable = only.connections.filter(canStart);
      if (usable.length) return { title: `${only.name} is ready`, text: `${toolNames(usable)} ${usable.length > 1 ? 'are' : 'is'} installed.`, action: 'new' };
      if ([...only.accounts, ...only.connections].some((item) => item.state === 'connecting')) {
        return { title: `Setting up ${only.name}…`, text: 'This takes about a minute the first time.' };
      }
      const failure = [...only.accounts, ...only.connections].find((item) => item.error)?.error;
      if (failure) return { title: `Cannot connect to ${only.name}`, text: failure };
      return { title: `${only.name} is connected`, text: 'It has no coding tool yet.', action: only.accounts.some((account) => account.installableTools?.length) ? 'install' : undefined };
    }
    return ready.length ? { title: 'No conversation open', text: 'Choose one in the sidebar, or start a new one.', action: 'new' }
      : { title: 'No conversation open', text: 'Choose one in the sidebar.' };
  }
  const start = <Button size="sm" onClick={ready.length === 1 ? () => onNew(ready[0].key) : undefined}><Plus />New conversation</Button>;
  return <main className="page-none">
    <GateMark variant="full" />
    <h1 className="mt-4">{page.title}</h1>
    {page.text && <p className="wrap-anywhere">{page.text}</p>}
    {page.action === 'add' && <Button size="sm" onClick={onAddServer}><Plus />Add server</Button>}
    {page.action === 'install' && <Button size="sm" onClick={() => {
      const account = groups?.[0].accounts.find((item) => item.installableTools?.length);
      if (account) onInstall(account.id);
    }}><Plus />Install AI tool</Button>}
    {page.action === 'new' && (ready.length === 1 ? start : <Menu>
      <MenuTrigger asChild>{start}</MenuTrigger>
      <MenuContent align="start" className="min-w-44" aria-label="Choose a server">
        {ready.map((group) => <MenuItem key={group.key} onSelect={() => onNew(group.key)}><span className="min-w-0 truncate">{serverLabel(group)}</span></MenuItem>)}
      </MenuContent>
    </Menu>)}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </main>;
}
