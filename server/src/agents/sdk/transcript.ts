// Turns Agent SDK messages (saved history and live output share one shape) into Gate conversation items.
// Item IDs come from native message UUIDs and tool use IDs, so live items match a later history reload.
import type { Item, SessionUsage } from '../../types.js';
import { classifyToolName } from '../activity.js';

const compact = (value: unknown, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const limit = (text: string, max: number) => text.length > max ? text.slice(-max) : text;

function toolTitle(name: string, input: any) {
  const detail = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.description ?? input?.query;
  return compact(detail ? `${name} ${detail}` : name);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined ? '' : JSON.stringify(content, null, 2);
  return content.map((part: any) => part?.type === 'text' ? part.text ?? '' : part?.type === 'image' ? '[image]' : '').filter(Boolean).join('\n');
}

function imageUrl(block: any) {
  const source = block?.source;
  return source?.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string'
    ? `data:${source.media_type};base64,${source.data}` : undefined;
}

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

export function isTaskNotificationMessage(message: any): boolean {
  if (!message || message.type !== 'user') return false;
  if (message.origin?.kind === 'task-notification') return true;
  const content = message.message?.content;
  const text = typeof content === 'string'
    ? content.trim()
    : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string'
      ? content[0].text.trim()
      : '';
  return text.startsWith('<task-notification>') && text.endsWith('</task-notification>');
}

export class Transcript {
  items: Item[] = [];
  private index = new Map<string, number>();
  // Native assistant messages carry token usage; one API message can span several saved entries with the same ID.
  private messageTokens = new Map<string, number>();
  private contextTokens?: number;
  // The model that wrote the latest assistant message, as recorded in native history.
  model?: string;
  // History replay stays silent; live updates publish each changed item.
  constructor(public onItem?: (item: Item) => void) {}

  set(item: Item) {
    const position = this.index.get(item.id);
    if (position === undefined) { this.index.set(item.id, this.items.length); this.items.push(item); }
    else this.items[position] = item;
    this.onItem?.(item);
  }
  get(id: string) {
    const position = this.index.get(id);
    return position === undefined ? undefined : this.items[position];
  }

  get usage(): SessionUsage | undefined {
    if (this.contextTokens === undefined && !this.messageTokens.size) return undefined;
    const total = [...this.messageTokens.values()].reduce((sum, tokens) => sum + tokens, 0);
    return { ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}), ...(total ? { totalTokens: total } : {}) };
  }

  setContextTokens(tokens: number) {
    if (Number.isSafeInteger(tokens) && tokens > 0) this.contextTokens = tokens;
  }

  private countUsage(message: any) {
    const usage = message.message?.usage;
    if (!usage) return;
    const input = count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens);
    if (input) this.contextTokens = input;
    const id = String(message.message?.id ?? message.uuid ?? '');
    if (id) this.messageTokens.set(id, input + count(usage.output_tokens));
  }

  // Returns true when the message changed the conversation.
  apply(message: any): boolean {
    if (!message || message.parent_tool_use_id || (message.type !== 'user' && message.type !== 'assistant')) return false;
    if (message.type === 'assistant') {
      this.countUsage(message);
      if (typeof message.message?.model === 'string' && !message.message.model.startsWith('<')) this.model = message.message.model;
    }
    const uuid = String(message.uuid ?? '');
    const content = message.message?.content;
    let changed = false;
    if (message.type === 'user') {
      // Claude Code injects skill instructions, task notifications and internal prompts as user messages.
      // Keep any tool_result blocks they might carry, but never display injected prompts as user input.
      const synthetic = Boolean(
        message.isSynthetic || message.isMeta || message.sourceToolUseID ||
        message.promptSource === 'system' || message.rowSource === 'harness' ||
        isTaskNotificationMessage(message),
      );
      if (typeof content === 'string') {
        if (synthetic || !content.trim()) return false;
        this.set({ id: uuid, kind: 'user', text: limit(content, 200_000) });
        return true;
      }
      if (!Array.isArray(content)) return false;
      const text: string[] = [];
      const images: string[] = [];
      for (const block of content) {
        if (!synthetic && block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
        else if (!synthetic && block?.type === 'image') { const url = imageUrl(block); if (url) images.push(url); }
        else if (block?.type === 'tool_result') {
          const id = `tool-${block.tool_use_id}`;
          const previous = this.get(id);
          this.set({ id, kind: 'tool', title: previous?.title ?? 'Tool', status: block.is_error ? 'failed' : 'completed',
            ...(previous?.activity ? { activity: previous.activity } : {}),
            text: limit(resultText(block.content), 32_000) });
          changed = true;
        }
      }
      if (text.length || images.length) {
        this.set({ id: uuid, kind: 'user', text: limit(text.join('\n'), 200_000), ...(images.length ? { images } : {}) });
        changed = true;
      }
      return changed;
    }
    if (!Array.isArray(content)) return false;
    content.forEach((block: any, position: number) => {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
        this.set({ id: `${uuid}:${position}`, kind: 'assistant', text: limit(block.text, 200_000) });
        changed = true;
      } else if (block?.type === 'tool_use' && block.id) {
        const id = `tool-${block.id}`;
        const previous = this.get(id);
        const name = String(block.name ?? 'Tool');
        const input = block.input && typeof block.input === 'object' ? block.input as Record<string, unknown> : undefined;
        // A result can be applied before the call when history is read out of order; keep its output.
        this.set({ id, kind: 'tool', title: toolTitle(name, block.input),
          status: previous?.status ?? 'in_progress', activity: classifyToolName(name, input),
          text: previous?.text || limit(JSON.stringify(block.input ?? {}, null, 2), 32_000) });
        changed = true;
      }
    });
    return changed;
  }
}
