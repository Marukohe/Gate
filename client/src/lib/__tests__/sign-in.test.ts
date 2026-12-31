import { expect, it } from 'vitest';
import type { Item } from '@shared/types';
import { withoutSignInEchoes } from '../sign-in';

const reply = (id: string, text: string): Item => ({ id, kind: 'assistant', text });
const notice = (id: string, text: string): Item => ({ id, kind: 'notice', text: `Turn failed: ${text}`, errorCode: 'signed_out' });

it('leaves out only the answer that repeats a missing sign-in', () => {
  const normal = [reply('a:0', 'Done'), { id: 'u', kind: 'user', text: 'Next' } as Item];
  expect(withoutSignInEchoes(normal)).toBe(normal);
  const live = notice('error-turn', 'Not logged in');
  expect(withoutSignInEchoes([...normal, reply('b:0', 'Not logged in'), live])).toEqual([...normal, live]);
  const saved = notice('error-c', 'Shortened');
  expect(withoutSignInEchoes([...normal, reply('c:0', 'Not logged in'), saved])).toEqual([...normal, saved]);
  const other = [reply('d:0', 'Half of the work is done'), notice('error-turn', 'Expired')];
  expect(withoutSignInEchoes(other)).toBe(other);
  const unmarked = [reply('e:0', 'Same'), { ...notice('error-e', 'Same'), errorCode: undefined }];
  expect(withoutSignInEchoes(unmarked)).toBe(unmarked);
});
