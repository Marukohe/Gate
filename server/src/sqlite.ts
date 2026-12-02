import { createRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3';

const require = createRequire(import.meta.url);
export type GateSqlite = Pick<BetterSqlite3.Database, 'exec' | 'prepare' | 'transaction' | 'close'>;

export function openSqlite(file: string, options: { readonly?: boolean } = {}): GateSqlite {
  if (process.versions.bun) {
    // Strict binding accepts the bare names used by Gate's @parameter statements.
    const { Database } = require('bun:sqlite');
    return new Database(file, { strict: true, ...(options.readonly ? { readonly: true } : { create: true }) });
  }
  const Database = require('better-sqlite3');
  return new Database(file, options);
}
