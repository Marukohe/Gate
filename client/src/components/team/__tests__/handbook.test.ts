import { afterEach, describe, expect, it, vi } from 'vitest';
import { editHandbook, saveHandbook, splitHandbook } from '../handbook';

const before = 'Introduction  \r\nStill here.\r\n* One  \r\n  - nested\r\n+ Two\r\n- Three\n\n';
const edit = { before, target: 1, draft: 'Changed' };

describe('handbook entries', () => {
  it('keeps plain text unnumbered and only splits at top-level bullets with a body', () => {
    const { preamble, rows } = splitHandbook(before);
    expect(preamble).toBe('Introduction  \r\nStill here.');
    expect(rows.map(r => r.body)).toEqual(['One  \r\n  - nested', 'Two', 'Three\n\n']);
    expect(splitHandbook('Notes\n- \n+Yes\n+ Good').preamble).toBe('Notes\n- \n+Yes');
    expect(splitHandbook('Just text')).toEqual({ preamble: 'Just text', rows: [] });
    expect(splitHandbook('')).toEqual({ preamble: '', rows: [] });
  });

  it('replaces only the selected body and indents bullets pasted into it', () => {
    expect(editHandbook(edit)).toBe(before.replace('Two', 'Changed'));
    expect(editHandbook({ ...edit, draft: 'Two\n- test\n* more\n+ here' }))
      .toBe(before.replace('Two', 'Two\n  - test\n  * more\n  + here'));
    expect(editHandbook({ ...edit, target: 0 })).toBe(before.replace('One  \r\n  - nested', 'Changed'));
  });

  it('deletes a single entry and its separator, including at either end', () => {
    expect(editHandbook(edit, before, true)).toBe(before.replace('+ Two\r\n', ''));
    expect(editHandbook({ ...edit, target: 2 }, before, true)).toBe(before.split('\r\n- Three')[0]);
    for (const [book, expected] of [['- First', ''], ['- First\n* Second', '* Second'], ['Intro\n- First', 'Intro']]) {
      expect(editHandbook({ ...edit, before: book, target: 0 }, book, true)).toBe(expected);
    }
  });

  it('adds to the latest text, including an empty handbook', () => {
    const add = { ...edit, before: '', target: 'add' as const };
    expect(editHandbook(add)).toBe('- Changed');
    expect(editHandbook(add, 'First')).toBe('First\n- Changed');
    expect(editHandbook(add, '- One\n')).toBe('- One\n- Changed');
  });

  it('matches by original text after an insertion, including for deletion', () => {
    const latest = before.replace('One', 'New\n- One');
    expect(editHandbook(edit, latest)).toBe(latest.replace('Two', 'Changed'));
    expect(editHandbook(edit, latest, true)).toBe(latest.replace('+ Two\r\n', ''));
    expect(editHandbook({ ...edit, target: 0 }, before.replace('nested', 'different'))).toBeNull();
  });

  it('never guesses when an entry was removed, changed or ambiguous', () => {
    for (const latest of ['', before.replace('Two', 'Different'), before + '+ Two']) {
      expect(editHandbook(edit, latest)).toBeNull();
      expect(editHandbook(edit, latest, true)).toBeNull();
    }
    expect(editHandbook({ ...edit, before: before + '+ Two' }, before)).toBeNull();
    expect(editHandbook({ ...edit, target: 'text', draft: '' })).toBe('');
    expect(editHandbook({ ...edit, target: 'text' }, before + ' ')).toBeNull();
  });
});

describe('handbook saves', () => {
  afterEach(() => vi.unstubAllGlobals());
  const conflict = (handbook: string) => Response.json({ error: 'Changed', handbook }, { status: 409 });

  it('blocks blank first lines before sending individual entries, but allows whole text and deletion', async () => {
    const send = vi.fn().mockImplementation(() => Response.json({}));
    vi.stubGlobal('fetch', send);
    for (const target of [1, 'add'] as const) {
      for (const draft of ['\nNew', '\r\nNew', '  \n\nNew', '']) {
        await expect(saveHandbook('t', { before, target, draft })).rejects.toThrow('first line');
      }
    }
    expect(send).not.toHaveBeenCalled();
    await saveHandbook('t', { before, target: 'text', draft: '\n- New' });
    await saveHandbook('t', { ...edit, draft: '\nNew' }, true);
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body).handbook)).toEqual(['\n- New', before.replace('+ Two\r\n', '')]);
  });

  it('guards the merged retry and stops on a second conflict', async () => {
    const latest = before.replace('One', 'New');
    const send = vi.fn().mockResolvedValueOnce(conflict(latest)).mockResolvedValueOnce(conflict(before));
    vi.stubGlobal('fetch', send);
    expect(await saveHandbook('t', edit)).toEqual({ conflict: before });
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([before, latest].map(handbookBefore => ({
      handbookBefore, handbook: handbookBefore.replace('Two', 'Changed'),
    })));
  });

  it('does not retry uncertain writes or send a merged draft over the editor limit', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(conflict('x'.repeat(19_999)));
    vi.stubGlobal('fetch', send);
    await expect(saveHandbook('t', edit)).rejects.toThrow('Disconnected');
    expect(send).toHaveBeenCalledTimes(1);
    await expect(saveHandbook('t', { ...edit, target: 'add' })).rejects.toThrow('20,000');
    expect(send).toHaveBeenCalledTimes(2);
  });
});
