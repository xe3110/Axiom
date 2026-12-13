import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { useRoute, go, Logo, Toasts } from './components/ui';
import { useData, useLive, useDebounced } from './api';
import type { Investigation, Project } from '../../shared/types';
import { Backdrop, useSceneMotion } from './components/Scene';
import { needsYou, clip } from './components/Guide';
import { Dashboard } from './pages/Dashboard';
import { ProjectPage } from './pages/Project';
import { InvestigationPage } from './pages/Investigation';
import { SettingsPage } from './pages/Settings';

function App() {
  const route = useRoute();
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'dark');
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('axiom-theme', theme); }, [theme]);
  const projects = useData<Project[]>('/projects', [route]);
  const lab = useData<{ investigations: Investigation[] }>('/dashboard', [route]);
  const refreshLab = useDebounced(lab.reload, 800);
  useLive(e => { if (e.type === 'investigation') refreshLab(); });
  useSceneMotion();
  const seg = route.split('/').filter(Boolean);
  const blocked = needsYou(lab.data?.investigations ?? []);
  const running = (lab.data?.investigations ?? []).filter(i => i.status === 'running' || i.status === 'planning');
  const why = { awaiting_approval: 'approve plan', paused: 'paused', failed: 'failed' } as Record<string, string>;

  let page;
  if (seg[0] === 'p' && seg[1]) page = <ProjectPage id={seg[1]} tab={seg[2]} />;
  else if (seg[0] === 'i' && seg[1]) page = <InvestigationPage id={seg[1]} tab={seg[2]} />;
  else if (seg[0] === 'settings') page = <SettingsPage tab={seg[1]} />;
  else page = <Dashboard />;

  return (
    <div className="shell">
      <Backdrop />
      <aside className="side">
        <div className="brand"><Logo /><div><b>AXIOM</b><small>Multi-AI Research Lab</small></div></div>
        <a className={`nav ${!seg.length ? 'on' : ''}`} onClick={() => go('/')}>◎ Dashboard</a>
        <a className={`nav ${seg[0] === 'settings' ? 'on' : ''}`} onClick={() => go('/settings')}>⚙ Agents & Roles</a>
        {blocked.length > 0 && <>
          <div className="nav-label attn">Needs you <span className="count hot">{blocked.length}</span></div>
          {blocked.slice(0, 5).map(i => (
            <a key={i.id} className={`nav attn-item ${seg[1] === i.id ? 'on' : ''}`} onClick={() => go(`/i/${i.id}${i.status === 'awaiting_approval' ? '/plan' : ''}`)} title={i.question}>
              <span className="dot pulse" style={{ background: i.status === 'awaiting_approval' ? 'var(--accent)' : 'var(--warn)' }} />
              <span className="grow ellipsis">{clip(i.question, 40)}<small>{why[i.status]}</small></span>
            </a>
          ))}
        </>}
        {running.length > 0 && <>
          <div className="nav-label">Running</div>
          {running.slice(0, 4).map(i => (
            <a key={i.id} className={`nav ${seg[1] === i.id ? 'on' : ''}`} onClick={() => go(`/i/${i.id}/live`)} title={i.question}>
              <span className="spin" style={{ color: 'var(--ok)' }}>◌</span><span className="grow ellipsis">{clip(i.question, 40)}</span>
            </a>
          ))}
        </>}
        <div className="nav-label">Projects</div>
        {(projects.data ?? []).map(p => (
          <a key={p.id} className={`nav ${seg[1] === p.id ? 'on' : ''}`} onClick={() => go(`/p/${p.id}`)} title={p.title}>
            <span className="dot" style={{ background: 'var(--accent)' }} /><span className="grow ellipsis">{p.title}</span>
          </a>
        ))}
        {projects.data?.length === 0 && <div className="faint small" style={{ padding: '4px 10px' }}>No projects yet</div>}
        <div className="side-foot">
          <button className="btn ghost sm" onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}>{theme === 'dark' ? '☀ Light theme' : '☾ Dark theme'}</button>
          <div className="faint tiny" style={{ padding: '0 8px' }}>Local-first · Code Mode runtime</div>
        </div>
      </aside>
      <main className="main"><div key={route} className="page-enter">{page}</div></main>
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
