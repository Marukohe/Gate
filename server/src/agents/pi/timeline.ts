import { randomUUID } from 'node:crypto';
import type { Item } from '../../types.js';
import { classifyCommand, classifyToolName } from '../activity.js';

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
type PiBlock = { type: string; text?: string; mimeType?: string; data?: string };
type PiMessage = { role: string; content?: string | PiBlock[]; toolCallId?: string; toolName?: string; isError?: boolean;
  command?: string; output?: string; exitCode?: number; cancelled?: boolean };

function content(value: PiMessage['content']) {
  if (typeof value === 'string') return { text: value.slice(-200_000), images: [] };
  const blocks = Array.isArray(value) ? value : [];
  return { text: blocks.filter((part) => part.type === 'text').map((part) => part.text).join('').slice(-200_000),
    images: blocks.filter(({ type, data, mimeType }) => type === 'image' && data && imageTypes.has(mimeType ?? ''))
      .map(({ data, mimeType }) => `data:${mimeType};base64,${data}`) };
}

function item(message: PiMessage, id: string, previous?: Item): Item | undefined {
  if (message.role === 'bashExecution' && message.command) {
    return { id, kind: 'tool', title: `$ ${message.command}`.slice(0, 400), text: (message.output ?? '').slice(-32_000),
      activity: classifyCommand(message.command),
      status: message.cancelled ? 'cancelled' : message.exitCode === undefined ? undefined : `Exit ${message.exitCode}` };
  }
  const { text, images } = content(message.content);
  if (message.role === 'toolResult' && message.toolCallId) {
    const title = message.toolName ?? previous?.title ?? 'Tool';
    return { id: `tool-${message.toolCallId}`, kind: 'tool', title,
      activity: previous?.activity ?? classifyToolName(title),
      text: text.slice(-32_000), status: message.isError ? 'failed' : 'completed' };
  }
  if ((message.role === 'user' || message.role === 'assistant') && (text || images.length)) {
    return { id, kind: message.role, text, ...(images.length ? { images } : {}) };
  }
}

type PiEvent = {
  type?: string;
  message?: PiMessage;
  assistantMessageEvent?: { type?: string; delta?: unknown; contentIndex?: number };
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  isError?: boolean;
  result?: { content?: PiMessage['content'] };
};

export class PiTimeline {
  readonly items = new Map<string, Item>();
  version = randomUUID();
  private sequence = 0;
  private current?: string;
  private text = new Map<number, string>();

  load(messages: PiMessage[]) {
    this.items.clear(); this.version = randomUUID(); this.sequence = messages.length;
    this.current = undefined; this.text.clear();
    for (const [index, message] of messages.entries()) {
      const value = item(message, `message-${index + 1}`);
      if (value) this.items.set(value.id, value);
    }
  }

  update(event: PiEvent): Item | undefined {
    let value: Item | undefined;
    switch (event.type) {
      case 'message_start':
        this.current = `message-${++this.sequence}`;
        this.text.clear();
        if (event.message) value = item(event.message, this.current);
        break;
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (!this.current || update?.type !== 'text_delta' || typeof update.delta !== 'string' || typeof update.contentIndex !== 'number') break;
        const key = update.contentIndex;
        this.text.set(key, ((this.text.get(key) ?? '') + update.delta).slice(-200_000));
        value = { id: this.current, kind: 'assistant', text: [...this.text.values()].join('').slice(-200_000) };
        break;
      }
      case 'message_end':
        if (event.message) value = item(event.message, this.current ?? `message-${++this.sequence}`);
        this.current = undefined;
        break;
      case 'tool_execution_start': {
        const title = event.toolName ?? 'Tool';
        value = { id: `tool-${event.toolCallId}`, kind: 'tool', title, text: '', status: 'running',
          activity: classifyToolName(title, event.args) };
        break;
      }
      case 'tool_execution_end':
        value = item({ role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName,
          isError: event.isError, content: event.result?.content }, '', this.items.get(`tool-${event.toolCallId}`));
        break;
    }
    if (value) this.items.set(value.id, value);
    return value;
  }
}
