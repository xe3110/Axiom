import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveEvent } from '../../shared/types';

async function req<T>(method: string, path: string, body?: unknown, raw?: { data: Blob | ArrayBuffer; type: string }): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'X-Axiom': '1', ...(raw ? { 'content-type': raw.type || 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: raw ? raw.data : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  get: <T,>(p: string) => req<T>('GET', p),
  post: <T,>(p: string, b: unknown = {}) => req<T>('POST', p, b),
  put: <T,>(p: string, b: unknown) => req<T>('PUT', p, b),
  del: <T,>(p: string) => req<T>('DELETE', p),
  upload: <T,>(p: string, file: File) => req<T>('POST', p, undefined, { data: file, type: file.type }),
};

/** Fetches JSON and re-fetches when `deps` change or `reload()` is called. */
export function useData<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!path) return;
    const n = ++seq.current;
    api.get<T>(path).then(d => { if (n === seq.current) { setData(d); setError(null); } }).catch(e => n === seq.current && setError(String(e.message))).finally(() => n === seq.current && setLoading(false));
  }, [path]);
  useEffect(() => { setLoading(true); reload(); }, [reload, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, reload, setData };
}

/** Subscribes to the AXIOM SSE stream (optionally scoped to one investigation). */
export function useLive(onEvent: (e: LiveEvent) => void, investigationId?: string) {
  const ref = useRef(onEvent);
  ref.current = onEvent;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const es = new EventSource(`/api/events${investigationId ? `?investigationId=${investigationId}` : ''}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = m => { try { ref.current(JSON.parse(m.data)); } catch { /* ignore */ } };
    return () => es.close();
  }, [investigationId]);
  return connected;
}

/** Coalesces bursts of calls (e.g. many state events) into one. */
export function useDebounced(fn: () => void, ms = 400) {
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  const f = useRef(fn);
  f.current = fn;
  return useCallback(() => { if (t.current) clearTimeout(t.current); t.current = setTimeout(() => f.current(), ms); }, [ms]);
}

export const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const ago = (iso: string | null | undefined) => {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return `${Math.max(1, Math.floor(s))}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
export const duration = (a?: string | null, b?: string | null) => {
  if (!a) return '';
  const s = Math.round(((b ? new Date(b).getTime() : Date.now()) - new Date(a).getTime()) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
