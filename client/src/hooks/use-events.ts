import { useEffect, useRef } from 'react';
import { requestSignIn } from '@/lib/api';
import type { ServerEvent } from '../../../server/src/types';

type SessionEvent = ServerEvent | { type: 'connected'; serverId: ''; threadId?: never };

export function useEvents(handler: (event: SessionEvent) => void) {
  const latest = useRef(handler);
  useEffect(() => { latest.current = handler; });
  useEffect(() => {
    let closed = false;
    let socket: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    function connect() {
      socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      socket.onopen = () => { if (!closed) latest.current({ serverId: '', type: 'connected' }); };
      socket.onmessage = (event) => { try { latest.current(JSON.parse(event.data)); } catch { /* Ignore malformed events. */ } };
      socket.onclose = ({ code, reason }) => {
        if (closed) return;
        if (code === 1008 && reason === 'Access expired') { requestSignIn(); return; }
        latest.current({ serverId: '', type: 'disconnected' });
        timer = setTimeout(connect, 1500);
      };
      socket.onerror = () => socket.close();
    }
    connect();
    return () => { closed = true; clearTimeout(timer); socket.close(); };
  }, []);
}
