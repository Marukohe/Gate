import { describe, expect, it } from 'vitest';
import type { TeamMember } from '@shared/types';
import { addressTo, recipients, splitMentions } from '../mentions';

const members = ['lead', 'v', 'dev', 'dev2', 'tester'].map((handle) => ({ id: handle, handle, role: 'developer', paused: handle === 'tester' }) as TeamMember);
const tags = (text: string) => splitMentions(text, members).flatMap((part) => typeof part === 'string' ? [] : [part.text]);

describe('team mentions', () => {
  it('finds names in running text and leaves other uses of @ alone', () => {
    expect(tags("I'm @v, I check @v's work with @dev2 and @DEV.")).toEqual(['@v', '@v', '@dev2', '@DEV']);
    expect(tags('请@dev看一下，@所有人注意')).toEqual(['@dev', '@所有人']);
    expect(tags('@LE @v8 a@v.com @dev/tool @types/node @devs')).toEqual([]);
    expect(splitMentions('Ask @v now', members).map((part) => typeof part === 'string' ? part : part.text).join('')).toBe('Ask @v now');
  });

  it('reads recipients only from the start of a message', () => {
    const read = (text: string) => { const { targets, rest } = recipients(text, members); return [targets.map(({ handle }) => handle), rest]; };
    expect(read(' @v, @dev2 status?')).toEqual([['v', 'dev2'], 'status?']);
    expect(read('@v@dev你好')).toEqual([['v', 'dev'], '你好']);
    expect(read('Tell @v')).toEqual([[], 'Tell @v']);
    expect(read('@v ')).toEqual([['v'], '']);
    // Paused members do not hold up a message to everybody.
    expect(read('@all hi')[0]).toEqual(['lead', 'v', 'dev', 'dev2']);
  });

  it('adds a recipient without losing the draft', () => {
    expect(addressTo('', 'v', members)).toBe('@v ');
    expect(addressTo('fix it', 'v', members)).toBe('@v fix it');
    expect(addressTo('@v fix it', 'dev', members)).toBe('@v @dev fix it');
    expect(addressTo('@v fix it', 'v', members)).toBe('@v fix it');
  });
});
