import { expect, it } from 'vitest';
import { Transcript } from '../agents/sdk/transcript.js';

it('turns SDK messages into conversation items with native IDs', () => {
  const published: string[] = [];
  const transcript = new Transcript((item) => published.push(item.id));
  transcript.apply({ type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: [
    { type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] } });
  transcript.apply({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { content: [
    { type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Running' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls  -la' } }] } });
  transcript.apply({ type: 'user', uuid: 'u2', parent_tool_use_id: null, message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'file' }], is_error: false }] } });
  // Subagent messages and system messages stay out of the main conversation.
  expect(transcript.apply({ type: 'assistant', uuid: 'a2', parent_tool_use_id: 't1', message: { content: [{ type: 'text', text: 'sub' }] } })).toBe(false);
  expect(transcript.apply({ type: 'system', subtype: 'init' })).toBe(false);
  expect(transcript.items).toEqual([
    { id: 'u1', kind: 'user', text: 'look', images: ['data:image/png;base64,AAA'] },
    { id: 'a1:1', kind: 'assistant', text: 'Running' },
    { id: 'tool-t1', kind: 'tool', title: 'Bash ls -la', status: 'completed', activity: 'reading', text: 'file' },
  ]);
  expect(published).toEqual(['u1', 'a1:1', 'tool-t1', 'tool-t1']);
});

it('keeps a tool result that arrives before its call', () => {
  const transcript = new Transcript();
  transcript.apply({ type: 'user', uuid: 'u', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'denied', is_error: true }] } });
  transcript.apply({ type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 'x', name: 'Write', input: { file_path: '/f' } }] } });
  expect(transcript.items).toEqual([{ id: 'tool-x', kind: 'tool', title: 'Write /f', status: 'failed', activity: 'editing', text: 'denied' }]);
});

it('reads context and session token counts from native assistant messages', () => {
  const transcript = new Transcript();
  expect(transcript.usage).toBeUndefined();
  const usage = (input: number, output: number) => ({ input_tokens: input, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: output });
  // One API message saved as two entries shares its ID; count it once, with its final output.
  transcript.apply({ type: 'assistant', uuid: 'a', message: { id: 'm1', usage: usage(5, 1), content: [{ type: 'text', text: 'one' }] } });
  transcript.apply({ type: 'assistant', uuid: 'b', message: { id: 'm1', usage: usage(5, 7), content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
  transcript.apply({ type: 'assistant', uuid: 'c', message: { id: 'm2', usage: usage(2, 3), content: [{ type: 'text', text: 'two' }] } });
  // Subagent usage stays out of the main conversation's counts.
  transcript.apply({ type: 'assistant', uuid: 'd', parent_tool_use_id: 't', message: { id: 'm3', usage: usage(900, 900), content: [] } });
  expect(transcript.usage).toEqual({ contextTokens: 112, totalTokens: (115 + 7) + (112 + 3) });
  transcript.apply({ type: 'assistant', uuid: 'e', message: { id: 'm4', model: 'claude-opus-5-5', content: [] } });
  transcript.apply({ type: 'assistant', uuid: 'f', message: { id: 'm5', model: '<synthetic>', content: [] } });
  expect(transcript.model).toBe('claude-opus-5-5');
});
