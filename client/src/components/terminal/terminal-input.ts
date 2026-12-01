import type { Terminal } from 'ghostty-web';

export function attachTerminalInput(element: HTMLElement, terminal: Terminal) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let composing = false;
  let lastCommit: { data: string; source: 'text' | 'composition'; target: EventTarget | null; time: number } | undefined;

  const duplicate = (event: InputEvent | CompositionEvent, data: string, source: 'text' | 'composition') => {
    // An IME may report the same commit as both events, in either order.
    const repeated = lastCommit?.source !== source && lastCommit?.data === data && lastCommit.target === event.target &&
      event.timeStamp - lastCommit.time < 50;
    lastCommit = repeated ? undefined : { data, source, target: event.target, time: event.timeStamp };
    return repeated;
  };
  element.addEventListener('keydown', () => { lastCommit = undefined; }, options);
  element.addEventListener('compositionstart', () => {
    composing = true;
    lastCommit = undefined;
  }, options);
  element.addEventListener('compositionend', (event) => {
    composing = false;
    // Ghostty already forwards compositionend. Only intercept it if beforeinput sent the commit.
    if (event.data && duplicate(event, event.data, 'composition')) event.stopImmediatePropagation();
  }, options);
  element.addEventListener('beforeinput', (event: InputEvent) => {
    if (event.defaultPrevented || composing || event.isComposing) return;
    // Ghostty Web 0.4 cancels DOM edits and handles physical keys and paste itself.
    // Android can deliver committed text and editing keys through beforeinput alone.
    switch (event.inputType) {
      case 'insertText':
      case 'insertReplacementText':
      case 'insertFromComposition':
        event.preventDefault();
        if (event.data && !duplicate(event, event.data, 'text')) terminal.input(event.data.replace(/\r?\n/g, '\r'), true);
        break;
      case 'insertLineBreak':
      case 'insertParagraph':
        event.preventDefault();
        terminal.input('\r', true);
        break;
      case 'deleteContentBackward':
        event.preventDefault();
        terminal.input('\x7f', true);
        break;
      case 'deleteContentForward':
        event.preventDefault();
        terminal.input('\x1b[3~', true);
        break;
    }
  }, options);

  return () => controller.abort();
}
