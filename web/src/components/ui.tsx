import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { AgentConfig, Classification } from '../../../shared/types';
import { CLASSIFICATION_LABEL } from '../../../shared/types';

// ---------- router ----------
export function useRoute() {
  const [hash, setHash] = useState(() => location.hash.slice(1) || '/');
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || '/');
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}
export const go = (path: string) => { location.hash = path; };

// ---------- small pieces ----------
export function Cls({ c, long }: { c: Classification; long?: boolean }) {
  return <span className={`badge cls-${c}`} title={CLASSIFICATION_LABEL[c]}>{long ? CLASSIFICATION_LABEL[c] : c}</span>;
}

export function Status({ s }: { s: string }) {
  const live = s === 'running' || s === 'planning';
  return <span className={`small st-${s} row`} style={{ gap: 5, display: 'inline-flex' }}><span className={`dot ${live ? 'pulse' : ''}`} style={{ background: 'currentColor' }} />{s.replace('_', ' ')}</span>;
}

export function Conf({ v }: { v: number }) {
  return <span className="conf" title={`confidence ${v}`}><span className="bar"><i style={{ width: `${Math.round(v * 100)}%` }} /></span>{Math.round(v * 100)}%</span>;
}

export function Avatar({ agent, id, size = 30 }: { agent?: AgentConfig; id: string; size?: number }) {
  const c = agent?.color ?? '#7c8cff';
  return <span className="avatar" style={{ background: c, width: size, height: size, fontSize: size * 0.42 }}>{(agent?.name ?? id).slice(0, 1).toUpperCase()}</span>;
}

export function AgentName({ agents, id }: { agents: AgentConfig[]; id: string }) {
  const a = agents.find(x => x.id === id);
  return <span className="row" style={{ gap: 5, display: 'inline-flex' }}><span className="dot" style={{ background: a?.color ?? 'var(--faint)' }} /><b style={{ fontWeight: 600 }}>{a?.name ?? id}</b></span>;
}

export const PROVIDER_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'OpenAI Codex', antigravity: 'Gemini · Antigravity', ollama: 'Ollama (local)' };

export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={wide ? { width: 'min(1000px, 100%)' } : undefined}>
        <div className="row between" style={{ marginBottom: 16 }}><h2>{title}</h2><button className="btn ghost sm" onClick={onClose}>✕</button></div>
        {children}
      </div>
    </div>
  );
}

let toastSet: ((m: string | null) => void) | null = null;
export function toast(m: string) { toastSet?.(m); setTimeout(() => toastSet?.(null), 4200); }
export function Toasts() {
  const [m, setM] = useState<string | null>(null);
  toastSet = setM;
  return m ? <div key={m} className="toast">{m}</div> : null;
}

/** Markdown with AXIOM id references ([S-…], [F-…], …) turned into clickable chips. */
export function Markdown({ text, onRef }: { text: string; onRef?: (id: string) => void }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false, gfm: true }) as string;
    const linked = raw.replace(/\[?\b([SFHC]-[0-9a-f]{10})\b\]?/g, (_m, id) => `<span class="ref" data-ref="${id}">${id}</span>`);
    return DOMPurify.sanitize(linked, { ADD_ATTR: ['data-ref'] });
  }, [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} onClick={e => { const id = (e.target as HTMLElement).dataset?.ref; if (id && onRef) onRef(id); }} />;
}

/** Plain text with inline id chips. */
export function RefText({ text, onRef }: { text: string; onRef?: (id: string) => void }) {
  const parts = text.split(/(\[?\b[SFHC]-[0-9a-f]{10}\b\]?)/g);
  return <>{parts.map((p, i) => { const m = p.match(/([SFHC]-[0-9a-f]{10})/); return m ? <span key={i} className="ref" onClick={() => onRef?.(m[1])}>{m[1]}</span> : <span key={i}>{p}</span>; })}</>;
}

export function Tabs<T extends string>({ tabs, value, onChange, hint }: { tabs: { id: T; label: string; count?: number }[]; value: T; onChange: (t: T) => void; hint?: T }) {
  return <div className="tabs">{tabs.map(t => <div key={t.id} className={`tab ${t.id === value ? 'on' : ''} ${t.id === hint && t.id !== value ? 'hint' : ''}`} title={t.id === hint ? 'Suggested next' : undefined} onClick={() => onChange(t.id)}>{t.label}{t.count != null && <span className="count">{t.count}</span>}{t.id === hint && t.id !== value && <span className="hint-dot" />}</div>)}</div>;
}

export function Logo({ size = 34 }: { size?: number }) { return <img src="/logo.svg" width={size} height={size} alt="AXIOM" />; }
