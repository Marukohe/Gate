import { useEffect, useRef } from 'react';
import { requestSignIn } from '@/lib/api';
import type { ServerEvent } from '@shared/types';

type SessionEvent = ServerEvent | { type: 'connected'; serverId: ''; threadId?: never };
type EventListener = (event: SessionEvent) => void;

const listeners = new Set<EventListener>();
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function emit(event: SessionEvent) {
  for (const listener of [...listeners]) listener(event);
}

function connect() {
  reconnectTimer = undefined;
  if (socket || !listeners.size) return;
  const current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  socket = current;
  current.onopen = () => {
    if (socket !== current) return;
    emit({ serverId: '', type: 'connected' });
  };
  current.onmessage = (event) => {
    if (socket !== current) return;
    try { emit(JSON.parse(event.data)); } catch { /* Ignore malformed events. */ }
  };
  current.onclose = ({ code, reason }) => {
    if (socket !== current) return;
    socket = null;
    if (!listeners.size) return;
    if (code === 1008 && reason === 'Access expired') { requestSignIn(); return; }
    emit({ serverId: '', type: 'disconnected' });
    reconnectTimer = setTimeout(connect, 1500);
  };
  current.onerror = () => current.close();
}

export function useEvents(handler: EventListener, enabled = true) {
  const latest = useRef(handler);
  useEffect(() => { latest.current = handler; });
  useEffect(() => {
    if (!enabled) return;
    const dispatch: EventListener = (event) => latest.current(event);
    listeners.add(dispatch);
    if (socket?.readyState === WebSocket.OPEN) {
      queueMicrotask(() => {
        if (listeners.has(dispatch)) dispatch({ serverId: '', type: 'connected' });
      });
    } else if (!socket && !reconnectTimer) {
      connect();
    }
    return () => {
      listeners.delete(dispatch);
      if (!listeners.size) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        const closing = socket;
        socket = null;
        closing?.close();
      }
    };
  }, [enabled]);
}
