import { useId, useRef, useState, type FormEvent } from 'react';
import { CircleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Question, Request } from '@shared/types';

// Only a Gate that reports this knows that one option is the whole answer. Older ones leave it out.
type AskedQuestion = Question & { multiple?: boolean };

const answerOf = (question: AskedQuestion, text: Record<string, string>, chosen: Record<string, string[]>) =>
  [...question.options.filter((option) => chosen[question.id]?.includes(option)), text[question.id]?.trim() ? text[question.id] : ''].filter(Boolean).join(', ');

export function ApprovalRequest({ request, onAnswer }: { request: Request; onAnswer: (value: object) => Promise<void> }) {
  const fieldId = useId();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  // An accepted answer stays locked until a newer read says that this request still waits.
  const [accepted, setAccepted] = useState<Request>();
  const [error, setError] = useState('');
  const [text, setText] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  const [sending, setSending] = useState<string>();
  const waiting = busy || request.answering || accepted === request;
  const questions: AskedQuestion[] = request.questions;
  const only = questions.length === 1 ? questions[0] : undefined;
  const direct = only?.multiple === false;
  const complete = questions.every((question) => answerOf(question, text, chosen));

  async function answer(value: object, option?: string) {
    if (running.current || waiting) return;
    running.current = true;
    setBusy(true); setError(''); setSending(option);
    try { await onAnswer(value); setAccepted(request); }
    catch (e) { setError((e as Error).message); }
    finally { running.current = false; setBusy(false); setSending(undefined); }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (complete) void answer({ answers: Object.fromEntries(questions.map((question) => [question.id, answerOf(question, text, chosen)])) });
  }
  function choose(question: AskedQuestion, option: string) {
    if (direct) { void answer({ answers: { [question.id]: option } }, option); return; }
    if (question.multiple) {
      setChosen((current) => {
        const previous = current[question.id] ?? [];
        return { ...current, [question.id]: previous.includes(option) ? previous.filter((item) => item !== option) : [...previous, option] };
      });
    } else setText((current) => ({ ...current, [question.id]: option }));
  }
  const isChosen = (question: AskedQuestion, option: string) => question.multiple ? !!chosen[question.id]?.includes(option)
    : direct ? sending === option : text[question.id] === option;

  const asks = request.kind === 'question';
  // Most tools already say "needs your answer" in the title.
  const heading = asks ? 'Needs your answer' : 'Needs your decision';
  const send = <Button size="sm" disabled={waiting || !complete}>{only ? 'Send' : 'Send answers'}</Button>;
  return <section aria-label={request.title || heading} className="chat-question">
    <p className="chat-question-top"><CircleAlert aria-hidden="true" />
      {asks && /needs your (answer|input)$/i.test(request.title) ? request.title
        : <>{heading}{request.title && <span>· {request.title}</span>}</>}</p>
    {asks ? <form onSubmit={submit}>
      {questions.map((question, index) => {
        const id = `${fieldId}-${index}`;
        return <div key={question.id} className="chat-question-item">
          <label htmlFor={id}>{question.text}</label>
          {question.multiple && <p className="field-help">Choose one or more.</p>}
          {question.options.length > 0 && <div role="group" aria-label="Suggested answers" className="chat-question-options">
            {question.options.map((option) => <Button key={option} type="button" size="sm" variant="outline" disabled={waiting}
              aria-pressed={direct ? undefined : isChosen(question, option)} data-chosen={isChosen(question, option) || undefined}
              onClick={() => choose(question, option)}>{option}</Button>)}
          </div>}
          <div className="flex gap-1.5">
            <Input id={id} type={question.secret ? 'password' : 'text'} autoComplete="off" disabled={waiting}
              placeholder={question.options.length ? 'Something else' : 'Your answer'} value={text[question.id] ?? ''}
              onChange={(event) => setText((current) => ({ ...current, [question.id]: event.target.value }))} />
            {only && send}
          </div>
        </div>;
      })}
      {!only && <div className="chat-question-send">{send}</div>}
    </form> : <>
      <pre>{request.detail}</pre>
      <div className="chat-question-options">{request.choices.map((choice) => <Button key={choice} size="sm"
        variant={choice === 'accept' ? 'default' : 'outline'} disabled={waiting} onClick={() => void answer({ decision: choice })}>
        {request.choiceLabels?.[choice] ?? (choice === 'accept' ? 'Allow once' : choice === 'decline' ? 'Decline' : 'Cancel')}</Button>)}</div>
    </>}
    {request.answering && <p className="field-help mt-2">Waiting for the agent to confirm…</p>}
    {error && <p role="alert" className="frame-error mt-2">{error}</p>}
  </section>;
}
