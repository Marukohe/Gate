import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Link2, RotateCw, Square, X } from 'lucide-react';
import { FitAddon, Ghostty, Terminal } from 'ghostty-web';
import { Button } from '@/components/ui/button';
import { useUIStore } from '@/stores/ui-store';
import { attachTerminalInput } from './terminal-input';
import { TerminalLinks } from './TerminalLinks';
import { createTerminalOutput, readTerminalLinks, type TerminalLink } from './terminal-links';
import { darkTheme, lightTheme, updateTerminalTheme } from './terminal-theme';

export type TerminalTarget = { key: string; serverId: string; threadId: string; cwd: string };

let emulator: Promise<Ghostty> | undefined;
const fontFamily = '"Gate Terminal", ui-monospace, SFMono-Regular, Consolas, monospace';
const arrowKeys = [
  ['ArrowLeft', 'Left arrow', ArrowLeft],
  ['ArrowUp', 'Up arrow', ArrowUp],
  ['ArrowDown', 'Down arrow', ArrowDown],
  ['ArrowRight', 'Right arrow', ArrowRight],
] as const;
function loadEmulator() {
  return emulator ??= Ghostty.load().catch((error: unknown) => {
    emulator = undefined;
    throw error;
  });
}

export default function TerminalPane({ target, open, onHide, onEnd, onExit }: {
  target: TerminalTarget; open: boolean; onHide: () => void; onEnd: () => void; onExit?: () => void;
}) {
  const exited = useEffectEvent(() => onExit?.());
  const mount = useRef<HTMLDivElement>(null);
  const emulatorRef = useRef<Terminal>(null);
  const terminalOutput = useRef<ReturnType<typeof createTerminalOutput>>(null);
  const linksButton = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'connecting' | 'ready' | 'reconnecting' | 'closed'>('connecting');
  const [message, setMessage] = useState('');
  const [links, setLinks] = useState<TerminalLink[] | null>(null);
  const [cwd, setCwd] = useState(target.cwd);
  const dark = useUIStore((state) => state.darkMode);
  useEffect(() => {
    const element = mount.current!;
    let stopped = false;
    let ready = false;
    let closed = false;
    let terminal: Terminal | undefined;
    let socket: WebSocket | undefined;
    let terminalId: string | undefined;
    let offset = 0;
    let retryUntil = 0;
    let retryTimer: number | undefined;
    let handshakeTimer: number | undefined;
    let observer: ResizeObserver | undefined;
    let applyTheme: ReturnType<typeof updateTerminalTheme>;
    let unsubscribeTheme: (() => void) | undefined;
    let detachInput: (() => void) | undefined;
    const close = (message: string) => {
      if (stopped || closed) return;
      closed = true;
      ready = false;
      clearTimeout(retryTimer);
      clearTimeout(handshakeTimer);
      if (terminal) terminal.options.disableStdin = true;
      applyTheme?.(useUIStore.getState().darkMode, false);
      setState('closed');
      setMessage(message);
    };
    // Load the font before Ghostty measures the cells or paints existing shell output.
    const font = document.fonts.load('13px "Gate Terminal"').catch(() => undefined);
    void Promise.all([loadEmulator(), font]).then(([ghostty]) => {
      if (stopped) return;
      terminal = new Terminal({
        ghostty, fontSize: 13, fontFamily,
        cursorBlink: false, scrollback: 3000,
        theme: darkTheme,
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(element);
      emulatorRef.current = terminal;
      detachInput = attachTerminalInput(element, terminal);
      applyTheme = updateTerminalTheme(terminal);
      applyTheme?.(useUIStore.getState().darkMode);
      unsubscribeTheme = useUIStore.subscribe((state, previous) => {
        if (state.darkMode !== previous.darkMode) applyTheme?.(state.darkMode, !closed);
      });
      const resize = () => {
        // fit() drops changes during its cooldown, including the final frame of a keyboard animation.
        // proposeDimensions() skips hidden panes and measures using the renderer's current font metrics.
        const size = fit.proposeDimensions();
        if (terminal && size && (size.cols !== terminal.cols || size.rows !== terminal.rows)) {
          terminal.resize(size.cols, size.rows);
        }
      };
      resize();
      observer = new ResizeObserver(resize);
      observer.observe(element);
      const sendSize = ({ cols, rows }: { cols: number; rows: number }) => {
        if (ready && socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'resize', cols, rows }));
        }
      };
      terminal.onResize(sendSize);
      const encode = new TextEncoder();
      const output = createTerminalOutput();
      terminalOutput.current = output;
      terminal.onData((input) => {
        if (!ready || socket?.readyState !== WebSocket.OPEN) return;
        const bytes = encode.encode(input);
        if (bytes.byteLength + socket.bufferedAmount > 1024 * 1024) {
          close('Terminal input exceeded the connection buffer.');
          socket.close();
          return;
        }
        for (let start = 0; start < bytes.length; start += 32768) socket.send(bytes.subarray(start, start + 32768));
      });
      const retry = () => {
        if (stopped || closed || !terminal) return;
        retryUntil ||= Date.now() + 60_000;
        if (Date.now() >= retryUntil) { close('Could not reconnect to the previous terminal.'); return; }
        ready = false;
        terminal.options.disableStdin = true;
        setState('reconnecting');
        retryTimer = window.setTimeout(connect, 1200);
      };
      const connect = () => {
        if (!terminal || stopped || closed) return;
        const url = new URL('/ws/terminal', location.href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = new URLSearchParams({ server: target.serverId, session: target.threadId,
          cols: String(terminal.cols), rows: String(terminal.rows),
          ...(terminalId ? { resume: terminalId, offset: String(offset) } : {}) }).toString();
        const connection = new WebSocket(url);
        socket = connection;
        connection.binaryType = 'arraybuffer';
        if (terminalId) handshakeTimer = window.setTimeout(() => {
          if (socket !== connection || ready || stopped || closed) return;
          socket = undefined;
          connection.close(4000, 'Reconnecting');
          retry();
        }, 6000);
        connection.onmessage = ({ data }) => {
          if (socket !== connection || stopped || closed || !terminal) return;
          if (data instanceof ArrayBuffer) {
            const text = output.read(data);
            if (text) terminal.write(text);
            offset += data.byteLength;
            return;
          }
          try {
            const update = JSON.parse(data);
            if (update.type === 'ready' && typeof update.cwd === 'string') {
              if (terminalId && update.terminalId !== terminalId) {
                close('The previous terminal is no longer available.');
                connection.close(1000, 'Terminal ended');
                return;
              }
              clearTimeout(handshakeTimer);
              retryUntil = 0;
              terminalId = typeof update.terminalId === 'string' ? update.terminalId : undefined;
              ready = true;
              terminal.options.disableStdin = false;
              setCwd(update.cwd);
              setState('ready');
              sendSize(terminal);
            } else if (update.type === 'error' && typeof update.message === 'string') close(update.message);
          } catch { /* Terminal data always arrives in binary frames. */ }
        };
        connection.onclose = ({ code, reason }) => {
          connection.onmessage = connection.onclose = null;
          if (socket !== connection || stopped || closed) return;
          clearTimeout(handshakeTimer);
          if (code === 1000 && reason === 'Shell exited') exited();
          if (terminalId && code !== 1000 && code !== 1008) retry();
          else close(reason && reason !== 'Shell exited' ? reason : code === 1000 ? 'Shell exited.' : 'Terminal disconnected.');
        };
      };
      connect();
    }).catch((error: Error) => close(error.message));
    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(handshakeTimer);
      detachInput?.();
      unsubscribeTheme?.();
      observer?.disconnect();
      if (socket) {
        socket.onmessage = socket.onclose = null;
        socket.close(1000, 'Terminal ended');
      }
      const canvas = element.querySelector('canvas');
      terminal?.dispose();
      // Release the high-DPI drawing buffer now, even if WebKit defers GC.
      if (canvas) canvas.width = canvas.height = 0;
      emulatorRef.current = null;
      terminalOutput.current = null;
    };
  }, [target, attempt]);

  return <section aria-label="Session terminal" role="complementary" className="terminal-sidebar" hidden={!open}>
    <div className="file-sidebar-header">
      <span className="shrink-0 text-sm font-medium">Terminal</span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={cwd} dir="rtl"><bdi dir="ltr">{cwd}</bdi></span>
      {state !== 'connecting' && <Button ref={linksButton} size="icon-sm" variant="ghost" aria-label="Terminal links" title="Terminal links"
        onClick={() => {
          const terminal = emulatorRef.current;
          const output = terminalOutput.current;
          setLinks(terminal && output ? readTerminalLinks(terminal, target, output.links) : []);
        }}><Link2 /></Button>}
      {state !== 'closed' && <Button size="icon-sm" variant="ghost" aria-label="End terminal" title="End terminal" onClick={onEnd}><Square /></Button>}
      <Button size="icon-sm" variant="ghost" aria-label="Close terminal" title="Hide terminal" onClick={onHide}><X /></Button>
    </div>
    {state === 'connecting' && <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">Connecting…</p>}
    {state === 'reconnecting' && <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">Reconnecting to the same terminal…</p>}
    {state !== 'closed' && <div role="group" aria-label="Terminal arrow keys"
      className="terminal-arrows shrink-0 select-none justify-end gap-1 border-b bg-card px-2">
      {arrowKeys.map(([key, label, Icon]) => <Button key={key} type="button" size="icon" variant="ghost"
        className="size-11 touch-manipulation" aria-label={label} title={label} disabled={state !== 'ready'}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          // Use Ghostty's key encoder so the arrows also respect application cursor mode.
          mount.current?.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
        }}><Icon aria-hidden="true" /></Button>)}
    </div>}
    <div key={attempt} className="terminal-screen" ref={mount} aria-label="Terminal screen" aria-readonly={state === 'closed'}
      style={{ background: (dark ? darkTheme : lightTheme).background }} />
    {state === 'closed' && <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-card px-3 py-1.5">
      <p role="status" className="min-w-0 break-words text-xs font-medium">{message}</p>
      <Button size="sm" variant="ghost"
        onClick={() => { setState('connecting'); setMessage(''); setAttempt(attempt + 1); }}>
        <RotateCw />New terminal
      </Button>
    </div>}
    {links && open && <TerminalLinks links={links} onClose={() => setLinks(null)} onRestoreFocus={() => linksButton.current?.focus()} />}
  </section>;
}
