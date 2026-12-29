import { describe as group, expect, it } from 'vitest';
import { placeTeamMessage as place } from '@shared/team-visibility';
import type { TeamItem, TeamMessage, TeamMessageKind, TeamMessagePayload } from '@shared/types';
import { alertHeading, createArranger, describe, fullRows, keepApart, lineFaces, rowIndex, verdict, type Row } from '../simple';

let id = 0;
const message = (kind: TeamMessageKind, values: Partial<TeamMessage> = {}, payload: TeamMessagePayload = {}): TeamMessage =>
  ({ id: ++id, teamId: 'team', taskId: 'one', from: 'kai', to: 'rae', kind, text: 'text', payload, createdAt: id, ...values });
const said = () => message('message', { from: 'user', to: 'mira' });
const handoff = (check: number | undefined, to = 'tess', checks?: number) => message('handoff', { from: 'gate', to }, { acceptance: true, check, checks });
const passed = (check: number | undefined, from = 'tess', checks?: number) => message('approve', { from, to: undefined }, { acceptance: true, check, checks });
const kinds = (rows: Row[]) => rows.map((row) => row.line ? row.line.type : row.alert ? 'alert' : 'show');
const arrange = (messages: TeamMessage[], hasMore = false) => createArranger()(messages, hasMore);
const contents = (rows: Row[]) => rows.flatMap((row) => row.line ? row.line.messages : [row.message, ...row.routine]).map((entry) => entry.id).sort((a, b) => a - b);
const name = (value?: string) => ({ kai: 'Kai', rae: 'Rae', tess: 'Tess' })[value ?? ''] ?? '?';

group('Simple mode of the group chat', () => {
  it('shows each answer on arrival, even if the question is on an earlier page', () => {
    const request = said(), update = createArranger();
    const asked = ['kai', 'rae', 'tess'].map(id => ({ id }));
    const question = message('ask', { from: 'lead', to: undefined }, { forUser: true, asked });
    const answers = asked.map(({ id }) => message('answer', { from: id, to: 'lead' }, { replyTo: question.id, forUser: true }));
    for (let n = 0; n <= answers.length; n++) {
      const loaded = [request, question, ...answers.slice(0, n)];
      const rows = update(loaded, true);
      expect(kinds(rows)).toEqual(['show', 'talk', ...answers.slice(0, n).map(() => 'show')]);
      expect(contents(rows)).toEqual(loaded.map(m => m.id));
      expect(rows[1].line?.people).toEqual(['lead', 'kai', 'rae', 'tess']);
    }
    expect(kinds(arrange(answers, true))).toEqual(['show', 'show', 'show']);
    expect(fullRows([question, ...answers]).map(row => row.message)).toEqual([question, ...answers]);
  });

  it('names and pictures the same participants, including unanswered recipients and other speakers', () => {
    const ask = (...ids: string[]) => message('ask', { from: 'lead', to: undefined }, { asked: ids.map(id => ({ id })) });
    const summary = (messages: TeamMessage[], active: string[] = []) => {
      const line = arrange(messages)[0].line!;
      return { ...lineFaces(line), text: describe(line, id => id!, new Map(), active.map(id => ({ id }))).join('') };
    };
    const people = ['lead', 'kai', 'rae', 'tess'];
    const all = ask('kai', 'rae', 'tess');
    expect(summary([all], [...people, 'another'])).toEqual({ ids: people, extra: 0, text: 'lead asked kai, rae and tess' });
    expect(summary([all], people).text).toBe('lead asked everyone');
    const pair = ask('kai', 'rae');
    const note = message('notify', { from: 'tess', to: 'lead' });
    expect(summary([all, note])).toEqual(summary([all]));
    expect(summary([all, note], people).text).toBe('lead asked everyone');
    expect(summary([pair, note])).toEqual({ ids: ['lead', 'kai'], extra: 2, text: 'lead, kai and 2 others talked' });
    expect(summary([all], ['lead', 'kai', 'rae', 'other']).text).toBe('lead asked kai, rae and tess');
    expect(summary([ask('kai', 'tess', 'a', 'b', 'c', 'd', 'e')])).toEqual({
      ids: ['lead', 'kai', 'tess'], extra: 5, text: 'lead asked kai, tess and 5 others',
    });
    expect(summary([message('ask'), message('answer', { from: 'rae', to: 'kai' }), message('notify', { from: 'tess' })]))
      .toEqual({ ids: ['kai', 'rae', 'tess'], extra: 0, text: 'kai, rae and tess talked' });
    const internal = [ask('kai', 'rae'), message('answer', { from: 'kai', to: 'lead' }), message('done', { itemId: 'work' })];
    expect(kinds(arrange(internal))).toEqual(['talk', 'finished']);
    expect(summary(internal).text).toBe('lead asked kai and rae');
  });

  it('shows what concerns the user and folds what members tell each other', () => {
    const places: [TeamMessage, ReturnType<typeof place>][] = [
      [said(), 'show'], [message('answer', { from: 'user' }), 'show'], [message('answer', { to: 'user' }), 'show'],
      [message('message', { to: undefined }), 'show'], [message('message'), 'fold'], [message('message', { from: 'gate', to: 'mira' }), 'alert'],
      [message('question', { to: undefined }, { open: true }), 'show'], [message('question', {}, { open: false }), 'show'], [message('plan'), 'show'], [message('report', { to: 'user' }), 'show'],
      [message('notify'), 'fold'], [message('notify', {}, { blocked: true, open: true }), 'alert'], [message('notify', {}, { blocked: true, open: false }), 'alert'],
      [message('doubt', {}, { open: true }), 'alert'], [message('doubt', {}, { open: false }), 'fold'],
      [message('reject', {}, { round: 1 }), 'fold'], [message('reject', {}, { acceptance: true }), 'alert'],
      [message('system', { from: 'gate', to: undefined, text: 'Created branch team/1 in /repo' }), 'routine'], [message('system', { from: 'gate', to: undefined, text: 'Something new' }), 'alert'],
      [message('system', { from: 'gate', to: undefined, text: 'Something new' }, { routine: true }), 'routine'],
      // A server that marks its notices has the last word.
      [message('system', { from: 'gate', to: undefined, text: 'Created branch team/1 in /repo' }, { routine: false }), 'alert'],
      [message('system', { from: 'gate', to: 'user', text: '@kai is waiting for an answer inside its session.' }), 'alert'],
      [message('invented' as TeamMessageKind), 'show'],
      ...(['handoff', 'done', 'approve', 'ask', 'answer', 'resolved'] as const).map((kind): [TeamMessage, 'fold'] => [message(kind), 'fold']),
    ];
    for (const [entry, expected] of places) expect(place(entry), `${entry.kind} ${entry.from} to ${entry.to} ${JSON.stringify(entry.payload)}`).toBe(expected);
  });

  it('writes one line for each piece of work, from its last result', () => {
    const work = { itemId: 'page' }, back = { itemId: 'page', from: 'rae', to: 'kai' };
    const line = (messages: TeamMessage[], status: TeamItem['status'] = 'working') => {
      const [row] = arrange(messages);
      return `${describe(row.line!, name, new Map([['page', { title: 'Page', status } as TeamItem]])).join('')}|${verdict(row.line!)}`;
    };
    expect(line([message('done', work)], 'review')).toBe('Kai finished Page, in review|');
    expect(line([message('done', work)], 'done')).toBe('Kai finished Page|');
    expect(line([message('done', work), message('approve', back)])).toBe('Kai finished Page, Rae checked it|Approved');
    expect(line([message('approve', back)])).toBe('Rae checked Page|Approved');
    expect(line([message('done', work), message('reject', back)])).toBe('Rae asked Kai for changes on Page|');
    expect(line([message('done', work), message('reject', back), message('done', work)], 'review')).toBe('Kai revised Page, in review|');
    // Approved, then done again: no longer approved.
    expect(line([message('done', work), message('approve', back), message('done', work)])).not.toContain('Approved');
    // The first return is on an older page. Its number is stored.
    expect(line([message('reject', back, { round: 2 }), message('done', work), message('approve', back)])).toBe('Kai and Rae went 3 rounds on Page|Approved');
  });

  it('updates a small review in place to show one final verdict without a separate handoff', () => {
    const done = message('done', { itemId: 'label' });
    const review = message('approve', { itemId: 'label', from: 'rae', to: 'kai' });
    const update = createArranger();
    expect(kinds(update([done, review], true))).toEqual(['approved']);
    const approved = { ...review, payload: { acceptance: true, check: 1, checks: 1 } };
    const rows = update([done, approved], true);
    expect(rows.flatMap(row => row.line ? [verdict(row.line)] : []).filter(Boolean)).toEqual(['Final check passed']);
    expect(contents(rows)).toEqual([done.id, review.id]);
    expect(kinds(update([done, review], true))).toEqual(['approved']);
  });

  it('says that the final check passed only when nothing can be missing', () => {
    expect(kinds(arrange([handoff(1)]))).toEqual(['check-started']);
    expect(kinds(arrange([handoff(1), passed(1)]))).toEqual(['check-passed']);
    expect(kinds(arrange([handoff(1), handoff(1, 'rae'), passed(1)]))).toEqual(['check-part']);
    expect(kinds(arrange([handoff(1), handoff(1, 'rae'), passed(1), said(), passed(1, 'rae')]))).toEqual(['check-part', 'show', 'check-passed']);
    expect(kinds(arrange([handoff(1), passed(1), handoff(2)]))).toEqual(['check-passed', 'check-started']);
    // The same member twice is still one approval, and an old check without a number proves nothing.
    expect(kinds(arrange([handoff(1), handoff(1, 'rae'), passed(1), passed(1)]))).toEqual(['check-part']);
    expect(kinds(arrange([handoff(undefined), passed(undefined)]))).toEqual(['check-started', 'check-approved']);
    // Older pages exist: the first handoff may be on them, whoever approved.
    for (const by of ['tess', 'rae', 'kai']) {
      const [row] = arrange([handoff(1, 'rae'), passed(1, by)], true);
      expect([row.line!.type, verdict(row.line!)]).toEqual(['check-approved', '']);
    }
    // With the total from the server, at every place where a page may start.
    const all = [handoff(1, 'tess', 2), handoff(1, 'rae', 2), passed(1, 'rae', 2), passed(1, 'tess', 2)];
    expect([0, 1, 2, 3].map((start) => kinds(arrange(all.slice(start), true))[0])).toEqual(['check-passed', 'check-passed', 'check-passed', 'check-approved']);
    expect([0, 1, 2].map((start) => kinds(arrange(all.slice(start, 3), true))[0])).toEqual(['check-part', 'check-approved', 'check-approved']);
  });

  it('keeps notes near the work of their task and folds more than three lines', () => {
    const plan = message('plan'), branch = message('system', { from: 'gate', to: undefined, text: 'Created branch a in b' });
    const rows = arrange([plan, branch, message('ask', { taskId: 'two' }), message('done', { itemId: 'a' }), message('notify')]);
    expect(rows[0].message && rows[0].routine).toEqual([branch]);
    expect(kinds(rows)).toEqual(['show', 'talk', 'finished']);
    expect(rows[2].line!.messages).toHaveLength(2);
    // A note that has no neighbour gets a line of its own.
    expect(kinds(arrange([said(), { ...branch }, said()]))).toEqual(['show', 'notes', 'show']);
    const many = arrange(['a', 'b', 'c', 'd', 'e'].map((itemId) => message('done', { itemId })));
    expect(kinds(many)).toEqual(['more', 'finished', 'finished', 'finished']);
    expect(many[0].line).toMatchObject({ count: 2 });
    expect(kinds(arrange([message('doubt', {}, { open: false }), message('resolved')]))).toEqual(['settled']);
  });

  it('names what is wrong and shows when a member goes on', () => {
    const stuck = message('notify', {}, { blocked: true, open: true });
    expect(alertHeading(stuck, name)).toEqual({ title: 'Kai is stuck', bad: true });
    expect(alertHeading({ ...stuck, payload: { blocked: true, open: false } }, name)).toEqual({ title: 'Kai was stuck, sorted out', bad: false });
  });

  it('gives the same rows for an update as for a new start, and leaves the earlier rows alone', () => {
    const pool = [said, () => message('done', { itemId: 'a' }), () => message('approve', { itemId: 'a', from: 'rae' }), () => message('plan'), () => handoff(1), () => passed(1), () => message('notify'),
      () => message('system', { from: 'gate', to: undefined, text: 'Created branch a in b' }), () => message('ask', { taskId: 'two' }), () => message('notify', {}, { blocked: true, open: true })];
    let seed = 7;
    const random = (size: number) => (seed = seed * 16807 % 2147483647) % size;
    const keep = createArranger();
    let messages: TeamMessage[] = [], hasMore = true;
    for (let step = 0; step < 400; step++) {
      const change = random(20);
      if (change === 0 && messages.length) {
        const at = random(messages.length);
        messages = messages.map((entry, index) => index === at ? { ...entry, payload: { ...entry.payload, open: false } } : entry);
      } else if (change === 1) hasMore = !hasMore;
      else if (change === 2) messages = messages.slice(3);
      else messages = [...messages, pool[random(pool.length)]()];
      const rows = keep(messages, hasMore);
      expect(rows).toEqual(arrange(messages, hasMore));
      // Every message is in the list exactly once, and every row can be found by the messages in it.
      expect(contents(rows)).toEqual(messages.map((entry) => entry.id));
      expect(rows.every((row, index) => !index || rows[index - 1].id < row.id)).toBe(true);
      for (const entry of messages) { const row = rows[rowIndex(rows, entry.id)]; expect(contents([row])).toContain(entry.id); }
    }
    const before = keep(messages, hasMore), after = keep([...messages, said()], hasMore);
    expect(before.slice(0, -5).every((row, index) => row === after[index])).toBe(true);
    expect(fullRows(messages)[3]).toBe(fullRows([...messages])[3]);
  });

  it('keeps an opened line out of the folded older ones', () => {
    const messages = ['a', 'b', 'c', 'd', 'e', 'f'].map((itemId) => message('done', { itemId }));
    const list = arrange(messages);
    expect(kinds(list)).toEqual(['more', 'finished', 'finished', 'finished']);
    expect(keepApart(list, new Set())).toBe(list);
    const apart = keepApart(list, new Set([messages[1].id]));
    expect(kinds(apart)).toEqual(['more', 'finished', 'more', 'finished', 'finished', 'finished']);
    expect(contents(apart)).toEqual(contents(list));
    expect(apart.map((row) => row.id)).toEqual(messages.map((entry) => entry.id));
  });
});
