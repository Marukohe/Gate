import { createHash } from 'node:crypto';
import type { UsageAccount } from '../types.js';

// Use only for fixed messages safe to return from /usage. Native errors can include the login.
export class UsageError extends Error {}

export function accountField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// Hash a tuple to preserve field boundaries and opaque ID case across account Gates.
// The digest itself is private too. Neither field belongs in monitor data or events.
export function usageAccount(tool: string, parts: string[], label?: string): UsageAccount {
  const key = createHash('sha256').update(JSON.stringify([tool, ...parts])).digest('hex');
  return { key, ...(label && { label }) };
}
