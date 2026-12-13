import type { AgentConfig, AgentPlan, Plan, ProviderInfo } from '../../../shared/types';

export const effectivePlan = (a: Pick<AgentConfig, 'plan' | 'provider'>, lab: Plan): Plan =>
  a.provider === 'ollama' ? 'free' : a.plan === 'free' || a.plan === 'paid' ? a.plan : lab;

/** Env vars AXIOM passes to each provider CLI for agents on the Paid plan (mirrors server/env.ts). */
export const KEY_ENV: Record<string, string[]> = { 'claude-code': ['ANTHROPIC_API_KEY'], codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'], antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], ollama: [] };

const PLANS: { id: Plan; icon: string; title: string; tagline: string; points: string[] }[] = [
  { id: 'free', icon: '◎', title: 'Free plan', tagline: 'Uses only what you already have',
    points: ['Claude & ChatGPT subscription logins, Gemini free tier, local Ollama models', 'Billed API-key logins are refused before any request', 'When a quota runs out, that agent rests until it resets and its tasks go to another agent'] },
  { id: 'paid', icon: '$', title: 'Paid plan', tagline: 'Allows API keys, billed per use',
    points: ['Agents may use API keys from your .env (ANTHROPIC_API_KEY, CODEX_API_KEY / OPENAI_API_KEY, GEMINI_API_KEY)', 'Your provider bills each request; costs show in Usage', 'Set a cost limit under each investigation’s Guardrails'] },
];

/** Lab-wide plan: two large cards, the selected one glowing. */
export function PlanPicker({ plan, onChange, busy }: { plan: Plan; onChange: (p: Plan) => void; busy?: boolean }) {
  return (
    <div className="plan-picker">
      {PLANS.map(p => (
        <button key={p.id} className={`plan-card tilt ${p.id} ${plan === p.id ? 'on' : ''}`} data-tilt="3" disabled={busy} onClick={() => plan !== p.id && onChange(p.id)} aria-pressed={plan === p.id}>
          <div className="row between"><span className="plan-ico">{p.icon}</span>{plan === p.id ? <span className="plan-on">✓ Lab default</span> : <span className="faint tiny">Click to use</span>}</div>
          <h3>{p.title}</h3><div className="muted small">{p.tagline}</div>
          <ul>{p.points.map(x => <li key={x}>{x}</li>)}</ul>
        </button>
      ))}
    </div>
  );
}

/** Per-agent override: follow the lab plan, or force Free / Paid for this agent. */
export function AgentPlanSelect({ agent, lab, onChange }: { agent: Pick<AgentConfig, 'plan' | 'provider'>; lab: Plan; onChange: (p: AgentPlan) => void }) {
  if (agent.provider === 'ollama') return <span className="chip" title="Runs on this machine: there is nothing to bill">◎ Always free (local)</span>;
  const cur = agent.plan ?? 'inherit';
  const opts: { id: AgentPlan; label: string }[] = [{ id: 'inherit', label: `Lab default (${lab === 'paid' ? 'Paid' : 'Free'})` }, { id: 'free', label: 'Free' }, { id: 'paid', label: 'Paid' }];
  return <div className="seg" role="radiogroup">{opts.map(o => <button key={o.id} role="radio" aria-checked={cur === o.id} className={`seg-b ${cur === o.id ? 'on' : ''} ${o.id === 'paid' || (o.id === 'inherit' && lab === 'paid') ? 'paid' : ''}`} onClick={() => cur !== o.id && onChange(o.id)}>{o.label}</button>)}</div>;
}

/** Plain-language consequences of an agent's effective plan, including login mismatches. */
export function PlanNote({ agent, lab, prov }: { agent: AgentConfig; lab: Plan; prov?: ProviderInfo }) {
  if (agent.provider === 'ollama') return null;
  const eff = effectivePlan(agent, lab);
  if (eff === 'paid') return <div className="note small plan-paid-note">$ Billed per use by the provider. AXIOM passes {KEY_ENV[agent.provider].map(k => <code key={k}>{k}</code>).reduce((a, b) => <>{a} / {b}</>)} from your <code>.env</code> to this agent if set; otherwise it uses its normal login. Set a cost limit under each investigation's Guardrails.</div>;
  if (prov?.login === 'api-key') return <div className="err small">This CLI is logged in with an API key, which bills per use. On the Free plan its calls are refused: log in with your subscription, or switch this agent to Paid.</div>;
  return null;
}

export function PlanBadge({ plan }: { plan: Plan }) {
  return <span className={`plan-badge ${plan}`}>{plan === 'paid' ? '$ Paid' : '◎ Free'}</span>;
}
