import type { AgentConfig, Investigation, ProviderInfo } from '../../../shared/types';
import { go } from './ui';

/** The path every user walks. The guide always points at exactly one next step on it. */
export const JOURNEY = ['Connect agents', 'Create a project', 'Ask a question', 'Approve the plan', 'Agents research', 'Read the dossier'] as const;

export type Tone = 'act' | 'wait' | 'warn' | 'done';
export interface GuideAction { label: string; run: () => void; primary?: boolean }
export interface Guide { step: number; tone: Tone; title: string; body: string; actions: GuideAction[] }

/** Scrolls an element into view and pulses a ring around it so the eye lands on it. */
export function spotlight(id: string) {
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('spot'); void el.offsetWidth; el.classList.add('spot');
    setTimeout(() => el.classList.remove('spot'), 2600);
  });
}

const EYEBROW: Record<Tone, string> = { act: 'Your next step', wait: 'In progress: nothing needed from you', warn: 'Needs your attention', done: 'Complete' };
const ICON: Record<Tone, string> = { act: '➜', wait: '◌', warn: '!', done: '✓' };

export function Journey({ step, tone }: { step: number; tone: Tone }) {
  return (
    <div className="journey">
      {JOURNEY.map((label, i) => {
        const state = i < step || (tone === 'done' && i === step) ? 'done' : i === step ? `cur ${tone}` : '';
        return <div key={label} className={`j-step ${state}`}><i>{i < step || (tone === 'done' && i === step) ? '✓' : i + 1}</i><span>{label}</span></div>;
      })}
    </div>
  );
}

export function GuideCard({ guide, compact }: { guide: Guide; compact?: boolean }) {
  return (
    <section className={`guide tilt tone-${guide.tone}`} data-tilt="3" role="status" aria-live="polite">
      <div className="guide-glow" />
      <div className="guide-body">
        <div className={`guide-orb ${guide.tone === 'wait' ? 'spin-slow' : ''}`}>{ICON[guide.tone]}</div>
        <div className="grow">
          <div className="guide-eyebrow">{EYEBROW[guide.tone]} · step {guide.step + 1} of {JOURNEY.length}</div>
          <h2 className="guide-title">{guide.title}</h2>
          <p className="guide-text">{guide.body}</p>
        </div>
        <div className="guide-actions">
          {guide.actions.map((a, i) => <button key={a.label} className={`btn ${a.primary ?? i === 0 ? 'primary glow' : ''}`} onClick={a.run}>{a.label}</button>)}
        </div>
      </div>
      {!compact && <Journey step={guide.step} tone={guide.tone} />}
    </section>
  );
}

/** Investigations that are blocked on the user, most urgent first. */
export function needsYou(invs: Investigation[]) {
  const rank = { awaiting_approval: 0, failed: 1, paused: 2 } as Record<string, number>;
  return invs.filter(i => i.status in rank).sort((a, b) => rank[a.status] - rank[b.status]);
}

export function usableAgents(agents: AgentConfig[], providers: ProviderInfo[] | null) {
  return agents.filter(a => a.enabled && (!providers || providers.find(p => p.id === a.provider)?.available));
}

/** The single most useful thing to do from the dashboard, derived from lab state. */
export function labGuide(o: {
  projects: { id: string; title: string }[]; investigations: Investigation[]; agents: AgentConfig[]; providers: ProviderInfo[] | null;
  reports: { investigation_id: string; question: string }[]; onNewProject: () => void;
}): Guide {
  const blocked = needsYou(o.investigations)[0];
  if (blocked) {
    if (blocked.status === 'awaiting_approval') return {
      step: 3, tone: 'act', title: 'A research plan is waiting for your approval',
      body: `The Research Director has planned “${clip(blocked.question)}”. Review the tasks and approve to start the agents.`,
      actions: [{ label: 'Review the plan', run: () => go(`/i/${blocked.id}/plan`) }],
    };
    return {
      step: 4, tone: 'warn', title: blocked.status === 'failed' ? 'An investigation stopped with an error' : 'An investigation is paused',
      body: `${clip(blocked.question)}${blocked.error ? `: ${clip(blocked.error, 140)}` : ''}. Open it to see why and resume.`,
      actions: [{ label: 'Open and resume', run: () => go(`/i/${blocked.id}`) }],
    };
  }
  const running = o.investigations.find(i => i.status === 'running' || i.status === 'planning');
  if (running) return {
    step: running.status === 'planning' ? 3 : 4, tone: 'wait',
    title: running.status === 'planning' ? 'The Research Director is drafting a plan' : 'Your agents are researching',
    body: `“${clip(running.question)}” is running. You can watch the agents think live, or message them to steer.`,
    actions: [{ label: 'Watch live', run: () => go(`/i/${running.id}/live`) }],
  };
  const usable = usableAgents(o.agents, o.providers);
  if (o.providers && usable.length === 0) return {
    step: 0, tone: 'act', title: 'Connect at least one AI agent',
    body: 'No enabled agent has an available provider. Install or sign in to Claude Code, Codex, Antigravity or Ollama, then check it in the agent registry.',
    actions: [{ label: 'Open agent registry', run: () => go('/settings') }],
  };
  if (o.projects.length === 0) return {
    step: 1, tone: 'act', title: 'Create your first research project',
    body: `${usable.length} agent${usable.length === 1 ? ' is' : 's are'} ready. A project holds related questions, a shared library and a notebook that agents remember.`,
    actions: [{ label: '+ New project', run: o.onNewProject }],
  };
  if (o.investigations.length === 0) return {
    step: 2, tone: 'act', title: 'Ask your first research question',
    body: `Open “${clip(o.projects[0].title, 60)}” and pose a question. The director will plan it and assign independent agents.`,
    actions: [{ label: 'Ask a question', run: () => go(`/p/${o.projects[0].id}/ask`) }],
  };
  const latest = o.reports[0];
  return {
    step: 5, tone: 'done', title: latest ? 'Your latest dossier is ready' : 'Lab is idle',
    body: latest ? `“${clip(latest.question)}” has been synthesized. Read it, then ask a follow-up to go deeper.` : 'Start a new investigation in any project.',
    actions: [
      ...(latest ? [{ label: 'Read the dossier', run: () => go(`/i/${latest.investigation_id}/dossier`) }] : []),
      { label: 'New question', run: () => go(`/p/${o.projects[0].id}/ask`), primary: !latest },
    ],
  };
}

export const clip = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
