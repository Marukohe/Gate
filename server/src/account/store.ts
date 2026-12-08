import type { GateSqlite } from '../sqlite.js';

export interface AccountGateRecord { accountId: string; instanceId: string; token: string; socket: string; release: string; adopted?: number }

// One account Gate per saved SSH account. Removing the account forgets its Gate but leaves the remote install alone.
export function createAccountGateStore(db: GateSqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_gates (
    accountId TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
    instanceId TEXT NOT NULL, token TEXT NOT NULL, socket TEXT NOT NULL, release TEXT NOT NULL,
    adopted INTEGER NOT NULL DEFAULT 0
  )`);
  const list = db.prepare('SELECT * FROM account_gates');
  const get = db.prepare('SELECT * FROM account_gates WHERE accountId = ?');
  const save = db.prepare(`INSERT INTO account_gates (accountId, instanceId, token, socket, release)
    VALUES (@accountId, @instanceId, @token, @socket, @release)
    ON CONFLICT(accountId) DO UPDATE SET instanceId = excluded.instanceId, token = excluded.token,
      socket = excluded.socket, release = excluded.release`);
  const remove = db.prepare('DELETE FROM account_gates WHERE accountId = ?');
  const adopted = db.prepare('UPDATE account_gates SET adopted = 1 WHERE accountId = ?');
  return {
    list: () => list.all() as AccountGateRecord[],
    get: (accountId: string) => get.get(accountId) as AccountGateRecord | undefined,
    save: (record: AccountGateRecord) => { save.run(record); },
    remove: (accountId: string) => { remove.run(accountId); },
    markAdopted: (accountId: string) => { adopted.run(accountId); },
  };
}
