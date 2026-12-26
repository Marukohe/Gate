import { IMAGE_LIMITS } from '../images.js';
import type { TeamMember, TeamMessage, TeamTask } from '../types.js';
import { REINTRODUCE } from './protocol.js';
import type { Delivery, Told } from './store.js';

export interface SelectedTurnImage {
  id: string;
  type: string;
  messageId: number;
  index: number;
  source: string;
}

export interface TurnImagePlan {
  selected: SelectedTurnImage[];
  omitted: number;
  unsupported: { messageId: number; count: number; source: string }[];
  notedImages?: string[];
  note?: string;
}

export function imageCountLabel(count: number) {
  return count === 1 ? '1 image' : `${count} images`;
}

function describeSource(message: TeamMessage) {
  const snippet = message.text.replace(/\s+/g, ' ').trim();
  const short = snippet.length > 80 ? `${snippet.slice(0, 79)}…` : snippet;
  const kind = message.kind === 'answer' ? 'answer' : 'message';
  return short ? `user ${kind} #${message.id} ("${short}")` : `user ${kind} #${message.id} (image-only)`;
}

function collectCurrentMessages(delivery: Delivery, member: TeamMember, taskMessages: TeamMessage[], seenImages: Set<string>): TeamMessage[] {
  const result: TeamMessage[] = [];
  const seen = new Set<number>();
  const add = (entry?: TeamMessage) => {
    if (!entry || entry.from !== 'user' || !entry.payload.images?.length || seen.has(entry.id)) return;
    seen.add(entry.id);
    result.push(entry);
  };
  if (delivery.replyTo) {
    add(taskMessages.find((entry) => entry.id === delivery.replyTo));
    // Answering a question links the user's answer via payload.replyTo = question.id.
    for (const entry of taskMessages) {
      if (entry.from === 'user' && entry.kind === 'answer' && entry.payload.replyTo === delivery.replyTo) add(entry);
    }
  }
  // Answers to questions where delivery.replyTo kept an earlier message (e.g. teammate ask) or was omitted (hire / stuck).
  for (const entry of [...taskMessages].reverse()) {
    if (entry.from !== 'user' || entry.kind !== 'answer' || !entry.payload.images?.length) continue;
    if (entry.to !== member.id && !((delivery.purpose === 'lead' || delivery.purpose === 'report') && entry.to === 'gate')) continue;
    if (entry.payload.images.some(({ id }) => !seenImages.has(id))) add(entry);
  }
  return result;
}

export function planTurnImages(context: {
  task: TeamTask;
  member: TeamMember;
  delivery: Delivery;
  told: Partial<Told>;
  taskMessages: TeamMessage[];
  supportsImages: boolean;
  sizes: Map<string, number>;
}): TurnImagePlan {
  const { member, delivery, told, taskMessages, supportsImages, sizes } = context;
  const introduce = !told.turns || told.turns >= REINTRODUCE;
  const alreadySent = introduce ? new Set<string>() : new Set<string>(told.images ?? []);
  const alreadySeen = supportsImages ? alreadySent : new Set<string>([...alreadySent, ...(introduce ? [] : told.notedImages ?? [])]);
  // The member already saw the request while deciding to start. Attach its images again for the assignment.
  const current = collectCurrentMessages(delivery, member, taskMessages, alreadySeen);
  if (supportsImages && delivery.purpose === 'work') {
    const request = current.find((entry) => entry.kind === 'message' && entry.id === delivery.replyTo);
    for (const image of request?.payload.images ?? []) alreadySeen.delete(image.id);
  }
  const currentIds = new Set(current.map(({ id }) => id));

  // Every image in this task not yet received (or noted) by this session is a candidate, newest first after the current message(s).
  const earlier: TeamMessage[] = [];
  for (const entry of [...taskMessages].reverse()) {
    if (entry.from !== 'user' || !entry.payload.images?.length || currentIds.has(entry.id)) continue;
    earlier.push(entry);
  }

  type Candidate = SelectedTurnImage & { size: number };
  const candidates: Candidate[] = [];
  const addedImageIds = new Set<string>();
  const pushFrom = (messages: TeamMessage[]) => {
    for (const msg of messages) {
      const source = describeSource(msg);
      msg.payload.images?.forEach((img, index) => {
        if (alreadySeen.has(img.id) || addedImageIds.has(img.id)) return;
        const size = sizes.get(img.id);
        if (size === undefined) return;
        addedImageIds.add(img.id);
        candidates.push({ id: img.id, type: img.type, messageId: msg.id, index, source, size });
      });
    }
  };
  pushFrom(current);
  pushFrom(earlier);

  if (!candidates.length) return { selected: [], omitted: 0, unsupported: [] };

  if (!supportsImages) {
    const byMessage = new Map<number, { messageId: number; count: number; source: string }>();
    const ordered = [...candidates].sort((a, b) => a.messageId - b.messageId || a.index - b.index);
    for (const entry of ordered) {
      const existing = byMessage.get(entry.messageId);
      if (existing) existing.count++;
      else byMessage.set(entry.messageId, { messageId: entry.messageId, count: 1, source: entry.source });
    }
    const unsupported = [...byMessage.values()];
    const lines = unsupported.map(({ count, source }) => `- ${imageCountLabel(count)} from ${source}`);
    return {
      selected: [],
      omitted: 0,
      unsupported,
      notedImages: ordered.map(({ id }) => id),
      note: `The user attached images, but your current tool cannot view images:\n${lines.join('\n')}\nAsk the user or another member who can view images if you need details from them.`,
    };
  }

  const picked: Candidate[] = [];
  let totalBytes = 0;
  let omitted = 0;
  for (const candidate of candidates) {
    if (picked.length < IMAGE_LIMITS.count && candidate.size <= IMAGE_LIMITS.fileBytes && totalBytes + candidate.size <= IMAGE_LIMITS.totalBytes) {
      picked.push(candidate);
      totalBytes += candidate.size;
    } else {
      omitted++;
    }
  }
  picked.sort((a, b) => a.messageId - b.messageId || a.index - b.index);
  const selected: SelectedTurnImage[] = picked.map(({ size: _size, ...rest }) => rest);
  const lines = selected.map((entry, idx) => `- Image ${idx + 1} (${entry.type}): from ${entry.source}`);
  const omitLine = omitted > 0
    ? `\n(${omitted} ${omitted === 1 ? 'image was' : 'images were'} omitted because each turn carries at most ${IMAGE_LIMITS.count} images and 10 MB total.)`
    : '';
  const note = selected.length
    ? `Attached images (in order):\n${lines.join('\n')}${omitLine}`
    : `${omitted} ${omitted === 1 ? 'image was' : 'images were'} omitted because of the attachment size limit.`;
  return { selected, omitted, unsupported: [], note };
}
