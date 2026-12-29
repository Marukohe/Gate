import { Component, createRef, memo, type RefCallback } from 'react';
import { ChevronDown } from 'lucide-react';
import { MessageBubble } from './MessageBubble';
import type { SimpleTurn } from './simple-turns';
import './simple-turns.css';

export interface UpdateControls {
  following: () => boolean;
  toggle: (id: string, button?: HTMLButtonElement) => void;
  place: (row: HTMLElement, top: number) => void;
}

interface Props {
  turn: SimpleTurn;
  tail: boolean;
  open: boolean;
  streaming: boolean;
  controls: UpdateControls;
}
interface Reading {
  row: HTMLElement;
  top: number;
  readingUpdates: boolean;
  view: HTMLElement;
}

// Only take a layout snapshot at completion. Capturing it after React replaces
// the updates and removes "Working…" loses the browser's pre-clamp position.
class TurnRows extends Component<Props, { deferred: boolean }, Reading | null> {
  state = { deferred: false };
  root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(prev: Props): Reading | null {
    const { turn, tail, controls } = this.props;
    if (!prev.turn.active || !tail || !turn.foldId || !this.root.current) return null;
    const row = this.root.current.querySelector<HTMLElement>('.simple-answer');
    const view = this.root.current.closest<HTMLElement>('[aria-label="Conversation"]');
    if (!view?.clientHeight || !row) return null;
    const top = row.getBoundingClientRect().top;
    const bounds = view.getBoundingClientRect();
    // Folding entirely below the viewport leaves the reader's history in
    // place. Anchoring the offscreen answer instead would pull it away.
    if (this.root.current.getBoundingClientRect().top >= bounds.bottom) return null;
    if (!row.childElementCount && controls.following()) return null;
    return { row, view, top, readingUpdates: !controls.following() && top > bounds.top };
  }

  componentDidUpdate(_prev: Props, _state: { deferred: boolean }, snapshot: Reading | null) {
    if (!snapshot || !snapshot.row.isConnected) return;
    const { row, view, top, readingUpdates } = snapshot;
    if (readingUpdates || view.scrollTop + row.getBoundingClientRect().top - top < -1) {
      // Insufficient history above, or the reader is looking at these updates.
      // Render them again before paint and leave them until the next message.
      this.setState({ deferred: true }, () => this.props.controls.place(row, top));
    } else {
      this.props.controls.place(row, top);
    }
  }

  // React treats hidden as a boolean. Set the enumerated value on the DOM
  // node so native find can reveal the original text without a duplicate copy.
  hide: RefCallback<HTMLDivElement> = node => {
    if (!node) return;
    node.setAttribute('hidden', 'until-found');
    const reveal = () => {
      const { turn, controls } = this.props;
      if (turn.foldId) controls.toggle(turn.foldId);
    };
    node.addEventListener('beforematch', reveal);
    return () => {
      node.removeEventListener('beforematch', reveal);
      node.removeAttribute('hidden');
    };
  };

  render() {
    const { turn, open, tail, streaming, controls } = this.props;
    const { items, updates, partial, answerStart } = turn;
    if (!updates.size) return items.map(item => <MessageBubble key={item.id} item={item}
      streaming={streaming && item === items.at(-1) && item.kind === 'assistant'} />);
    const fold = this.state.deferred && tail ? undefined : turn.foldId;
    const first = items[0].kind === 'user' ? 1 : 0;
    return <>
      {first === 1 && <MessageBubble item={items[0]} />}
      <div ref={this.root} className="simple-turn">
        {fold && <button type="button" data-update-for={fold} className="simple-toggle" aria-expanded={open}
          onClick={e => controls.toggle(fold, e.currentTarget)}>
          {partial ? 'Updates' : `${updates.size} updates`}<ChevronDown aria-hidden="true" />
        </button>}
        {items.slice(first, answerStart).map(item => updates.has(item)
          ? <div key={item.id} className="simple-update" ref={fold && !open ? this.hide : undefined}>
              <MessageBubble item={item} />
            </div>
          : <MessageBubble key={item.id} item={item} />)}
        <div className="simple-answer">
          {items.slice(Math.max(first, answerStart)).map(item =>
            <MessageBubble key={item.id} item={item} streaming={streaming && item === items.at(-1) && item.kind === 'assistant'} />)}
        </div>
      </div>
    </>;
  }
}

// An output delta only replaces the last item. Leave earlier turns untouched.
export const SimpleTurnRows = memo(TurnRows, (a, b) => a.open === b.open && a.tail === b.tail &&
  a.streaming === b.streaming && a.controls === b.controls && a.turn.active === b.turn.active &&
  a.turn.partial === b.turn.partial && a.turn.foldId === b.turn.foldId && a.turn.answerStart === b.turn.answerStart &&
  a.turn.items.length === b.turn.items.length && a.turn.items.every((item, i) => item === b.turn.items[i]));
