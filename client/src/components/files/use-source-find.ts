import { useLayoutEffect, useMemo, type RefObject } from 'react';

const matchHighlight = 'gate-file-match';
const currentHighlight = 'gate-file-current-match';
const highlightsOnEitherSide = 200;

function findOffsets(text: string, query: string) {
  if (!query || !text) return [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Array.from(text.matchAll(new RegExp(literal, 'giu')), (match) => match.index);
}

function showMatch(viewport: HTMLElement, range: Range, row: HTMLElement | null) {
  const bounds = viewport.getBoundingClientRect();
  const hit = range.getBoundingClientRect();
  const gutter = row?.previousElementSibling?.getBoundingClientRect().width ?? 0;
  if (hit.top < bounds.top || hit.bottom > bounds.top + viewport.clientHeight) {
    viewport.scrollTop += hit.top - bounds.top - viewport.clientHeight / 2;
  }
  if (hit.left < bounds.left + gutter || hit.right > bounds.left + viewport.clientWidth) {
    viewport.scrollLeft += hit.left - bounds.left - gutter - 12;
  }
}

export function useSourceFind(viewport: RefObject<HTMLDivElement | null>, text: string, query: string, index: number, wrap: boolean) {
  const offsets = useMemo(() => findOffsets(text, query), [text, query]);
  const current = Math.min(index, offsets.length - 1);

  useLayoutEffect(() => {
    const container = viewport.current;
    const source = container?.querySelector('pre.file-text');
    if (!container || !source || current < 0) return;

    const highlights = typeof Highlight === 'undefined' ? undefined : CSS.highlights;
    const first = highlights ? Math.max(0, current - highlightsOnEitherSide) : current;
    const last = highlights ? Math.min(offsets.length - 1, current + highlightsOnEitherSide) : current;
    let activeLine: HTMLElement | null = null;
    const paint = () => {
      activeLine?.classList.remove('file-current-line');
      highlights?.delete(currentHighlight);
      const ranges: Range[] = [];
      // Walk source text in order, including token spans but excluding the line-number gutter.
      const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT, (node) =>
        node.parentElement?.closest('.file-line-content') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT);
      let node = walker.nextNode() as Text | null;
      let position = 0;
      const point = (offset: number, end: boolean) => {
        while (node && (end ? position + node.length < offset : position + node.length <= offset)) {
          position += node.length;
          node = walker.nextNode() as Text | null;
        }
        return node ? { node, offset: offset - position } : null;
      };
      for (let i = first; i <= last; i++) {
        const start = point(offsets[i], false);
        const end = point(offsets[i] + query.length, true);
        if (!start || !end) break;
        const range = new Range();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        if (i === current) {
          const row = start.node.parentElement?.closest<HTMLElement>('.file-line-content') ?? null;
          if (highlights) highlights.set(currentHighlight, new Highlight(range));
          else { activeLine = row; activeLine?.classList.add('file-current-line'); }
          showMatch(container, range, row);
        } else {
          ranges.push(range);
        }
      }
      if (highlights) {
        const matches = new Highlight(...ranges);
        matches.priority = -1;
        highlights.set(matchHighlight, matches);
      }
    };
    paint();
    // The asynchronous syntax highlighter replaces text nodes when its grammar loads.
    const observer = new MutationObserver(paint);
    observer.observe(source, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      highlights?.delete(matchHighlight);
      highlights?.delete(currentHighlight);
      activeLine?.classList.remove('file-current-line');
    };
  }, [viewport, offsets, current, query.length, wrap]);

  return { count: offsets.length, current };
}
