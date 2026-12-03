import { afterEach, expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { createAgentService } from '../agents/registry.js';
import { ToolManager } from '../agents/installer.js';
import { platformKey } from '../agents/install-package.js';
import { execRemote } from '../ssh.js';
import { resolveTools } from '../agents/executable.js';

vi.mock('../ssh.js', async importOriginal => ({
  ...await importOriginal<typeof import('../ssh.js')>(),
  connectSsh: async () => ({ end: vi.fn() }),
  execRemote: vi.fn(),
}));
vi.mock('../agents/executable.js', async importOriginal => ({
  ...await importOriginal<typeof import('../agents/executable.js')>(),
  resolveTools: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const settings = { name: 'Dev', host: 'dev', username: 'me', port: 22, authType: 'privateKey' as const };
const binary = (file: string) => ({ file, path: '/bin' });

it('attaches a verified Claude bridge alongside the existing CLI and serializes installs per account', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map());
    const manager = new ToolManager(db, agents);
    const bridge = '/home/me/.gate/tools/claude.test/bin/claude-agent-acp';
    vi.mocked(resolveTools).mockResolvedValueOnce(new Map([['claude', binary('/bin/claude')]]))
      .mockResolvedValueOnce(new Map([[bridge, binary(bridge)]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '0.114.0' }));
    vi.mocked(execRemote).mockResolvedValueOnce('Linux x86_64')
      .mockResolvedValueOnce('gate-file:' + bridge).mockResolvedValueOnce('v0.114.0');
    expect(() => manager.start(account.id, 'custom', 'install')).toThrow('Unsupported tool');
    expect(() => manager.start(account.id, 'claude', 'run')).toThrow('Invalid tool action');
    const job = manager.start(account.id, 'claude', 'install');
    expect(() => manager.start(account.id, 'pi', 'install')).toThrow('in progress');
    await vi.waitFor(() => expect(job.phase).toBe('done'));
    expect(manager.catalog(account.id).find(tool => tool.id === 'claude')?.job).toEqual(job);
    const command = vi.mocked(execRemote).mock.calls[1][1];
    expect(command).toContain('@agentclientprotocol/claude-agent-acp@0.114.0');
    expect(command).not.toContain('@anthropic-ai/claude-code');
    expect(db.listServers().find(s => s.tool === 'claude')).toMatchObject({ sshAccountId: account.id, executablePath: bridge });
  } finally { agents.close(); db.close(); }
});

it('keeps the previous connection and redacts installer failures on update', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['pi', 'pi']]));
    const manager = new ToolManager(db, agents);
    vi.mocked(resolveTools).mockResolvedValue(new Map([['pi', binary('/bin/pi')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '1.7.0' }));
    vi.mocked(execRemote).mockResolvedValueOnce('Linux aarch64').mockResolvedValueOnce('1.6.0')
      .mockRejectedValueOnce(new Error('private installer output'));
    const job = manager.start(account.id, 'pi', 'update');
    await vi.waitFor(() => expect(job.phase).toBe('failed'));
    expect(job.error).not.toContain('private');
    expect(db.listServers().find(s => s.tool === 'pi')?.executablePath).toBe('pi');
    expect(manager.busy).toBe(false);
  } finally { agents.close(); db.close(); }
});

it('preserves account preferences and rejects stale activation after edits', () => {
  const db = createDb(':memory:');
  try {
    const account = db.saveSshAccount(settings, new Map());
    const id = db.attachInstalledTool(account, 'codex', '/first');
    const original = db.getServer(id)!;
    db.setExcludedDirectories(id, ['/hidden']);
    expect(db.attachInstalledTool(account, 'codex', '/second', original)).toBe(id);
    expect(db.getVisibility(id).excludedDirectories).toEqual(['/hidden']);
    expect(() => db.attachInstalledTool(account, 'codex', '/stale', original)).toThrow('settings changed');
    db.updateServer(account.id, { username: 'other' });
    expect(() => db.attachInstalledTool(account, 'pi', '/stale')).toThrow('account changed');
    expect(platformKey('Darwin', 'arm64')).toBe('darwin-arm64');
    expect(() => platformKey('Linux', 'riscv64')).toThrow('Install requires');
  } finally { db.close(); }
});
