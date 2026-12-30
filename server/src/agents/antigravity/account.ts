import { rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientChannel } from 'ssh2';
import type { OpenTerminal } from '../acp/connection.js';
import { quote } from '../../ssh.js';
import { accountField } from '../usage-account.js';

// Write beside the target first, so that Gate never reads half a report. The email stays out of
// process arguments: agy passes it on stdin and only paths appear on command lines.
const REPORT = 'umask 077\ncat > "$0.$$" && mv -f "$0.$$" "$0.json"\n';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function reportedEmail(file: string) {
  try {
    const email = accountField(JSON.parse(await readFile(file, 'utf8'))?.email);
    return email?.includes('@') ? email : undefined;
  } catch { return; } // Nothing reported yet.
}

/**
 * agy names its login only in the data for a custom status line. Start its terminal UI with one for this process
 * (`--settings` is never saved) in an empty private directory, and stop it once the email arrives. It gets no input,
 * so it neither trusts the directory nor starts a conversation. Never throws: limits are useful without an account.
 * `ended` settles once the process and its files are gone.
 */
export async function readAgyEmail(open: OpenTerminal, { timeout = 5_000, grace = 5_000 } = {}): Promise<{ email?: string; ended: Promise<void> }> {
  let directory: string | undefined, channel: ClientChannel | undefined, email: string | undefined;
  let closed = false, exited = Promise.resolve();
  // Gate can shut down before the terminal has started. Afterwards the terminal's own helper covers a Gate that is killed.
  const discard = () => { try { if (directory) rmSync(directory, { recursive: true, force: true }); } catch { /* The helper tries again. */ } };
  process.once('exit', discard);
  try {
    directory = await mkdtemp(join(tmpdir(), 'gate-agy-')); // Mode 0700.
    const script = join(directory, 'status');
    await writeFile(script, REPORT, { mode: 0o600 });
    const settings = JSON.stringify({ statusLine: { type: 'command', enabled: true, command: `/bin/sh ${quote(script)}` } });
    // The log of a short-lived process can name the login too.
    channel = await open(['--no-server', '--log-file', '/dev/null', '--settings', settings], directory, Math.ceil((timeout + grace) / 1000) + 5);
    exited = new Promise((resolve) => channel!.once('close', () => { closed = true; resolve(); }));
    channel.on('error', () => {});
    channel.resume(); channel.stderr.resume();
    // A report without the email comes first while agy reads its login.
    for (const deadline = Date.now() + timeout; !email && !closed && Date.now() < deadline; await pause(50)) email = await reportedEmail(`${script}.json`);
    await Promise.all([rm(script, { force: true }), rm(`${script}.json`, { force: true })]);
  } catch { /* An older agy, no terminal, or no space for the files. */ }
  const signal = (name: string) => { try { if (!closed) channel?.signal(name); } catch { /* Already gone. */ } };
  const stop = async () => {
    if (channel) {
      signal('TERM');
      const kill = setTimeout(() => { signal('KILL'); }, grace);
      await Promise.race([exited, pause(grace + 2_000)]);
      clearTimeout(kill);
    }
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    process.off('exit', discard);
  };
  return { email, ended: stop() };
}
