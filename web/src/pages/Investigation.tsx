import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentConfig, AgentTurnRecord, ActivityEvent, Attachment, Critique, Dossier, Finding, GraphEdge, GraphNode, Hypothesis, Investigation,
  NotebookEntry, Project, ResearchPlan, ResearchTask, RoleConfig, Source, TraceEntry, UsageSummary, Stage,
  LabMessage, KnowledgeEntry, GuardrailStatus,
} from '../../../shared/types';
import { MessagesView, KnowledgeView, GuardrailsPanel } from './Lab';
import { CLASSIFICATION_LABEL } from '../../../shared/types';
import { api, useData, useLive, useDebounced, ago, duration, fmtTime } from '../api';
import { go, Status, Empty, Modal, Cls, Tabs, toast, AgentName, Avatar, Conf, Markdown, RefText, PROVIDER_LABEL } from '../components/ui';
import { ResearchGraph } from '../components/Graph';
import { GuideCard, spotlight, type Guide } from '../components/Guide';
import { effectivePlan } from '../components/Plan';
import { SourceRow } from './Project';

interface InvData {
  investigation: Investigation; active: boolean; project: Project; tasks: ResearchTask[]; findings: Finding[]; critiques: Critique[];
  hypotheses: Hypothesis[]; sources: (Source & { retrievedBy: string | null })[]; dossiers: Dossier[]; notes: NotebookEntry[];
  attachments: Attachment[]; usage: UsageSummary[]; agents: AgentConfig[];
  messages: LabMessage[]; knowledge: KnowledgeEntry[]; guardrails: GuardrailStatus; plan: 'free' | 'paid';
}
type Tab = 'plan' | 'live' | 'findings' | 'debate' | 'evidence' | 'hypotheses' | 'graph' | 'dossier' | 'messages' | 'knowledge' | 'trace' | 'activity';

const STEPS: { id: Stage; label: string }[] = [
  { id: 'planning', label: 'Plan' }, { id: 'investigation', label: 'Independent investigation' }, { id: 'review', label: 'Cross-review' },
  { id: 'revision', label: 'Revision' }, { id: 'synthesis', label: 'Synthesis' }, { id: 'done', label: 'Dossier' },
];

function Stepper({ inv }: { inv: Investigation }) {
  const cur = STEPS.findIndex(s => s.id === inv.stage);
  return (
    <div className="stepper" style={{ ['--prog' as any]: `${(Math.max(0, inv.status === 'completed' ? STEPS.length - 1 : cur) / (STEPS.length - 1)) * 100}%` }}>
      {STEPS.map((s, i) => (
        <div key={s.id} className="row" style={{ gap: 0 }}>
          {i > 0 && <span className="step-sep" />}
          <span className={`step ${i < cur || inv.status === 'completed' ? 'done' : i === cur ? 'cur' : ''}`}><i>{i < cur || inv.status === 'completed' ? '✓' : i + 1}</i>{s.label}</span>
        </div>
      ))}
    </div>
  );
}

// ---------------- agents panel ----------------
function AgentsPanel({ d, onPick }: { d: InvData; onPick: (taskId: string) => void }) {
  const ids = [...new Set([...d.investigation.config.agentIds, d.investigation.config.directorAgentId, d.investigation.config.synthesizerAgentId])];
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row between"><h3>Research participants</h3><span className="tiny faint">{ids.length} agents</span></div>
      {ids.map(id => {
        const a = d.agents.find(x => x.id === id);
        const tasks = d.tasks.filter(t => t.agentId === id);
        const cur = tasks.find(t => t.status === 'running') ?? [...tasks].reverse().find(t => t.status !== 'pending') ?? tasks[0];
        const roles = [...new Set(tasks.map(t => t.roleId))];
        const nF = d.findings.filter(f => f.agentId === id && f.changeType === 'original').length;
        const nC = d.critiques.filter(c => c.agentId === id).length;
        const nR = d.findings.filter(f => f.agentId === id && f.changeType !== 'original').length;
        const u = d.usage.find(x => x.agentId === id);
        const running = cur?.status === 'running';
        return (
          <div key={id} className={`agent-card ${running ? 'active' : ''}`} style={{ ['--c' as any]: a?.color }} onClick={() => cur && onPick(cur.id)}>
            <div className="row"><Avatar agent={a} id={id} /><div className="grow"><b>{a?.name ?? id}</b><div className="tiny faint">{PROVIDER_LABEL[a?.provider ?? ''] ?? a?.provider}{a?.model ? ` · ${a.model}` : ''}</div></div>{cur && <Status s={cur.status} />}</div>
            <div className="row wrap" style={{ gap: 4 }}>{roles.map(r => <span key={r} className="chip">{r}</span>)}{id === d.investigation.config.synthesizerAgentId && !roles.includes('synthesizer') && <span className="chip">synthesizer</span>}</div>
            {cur && <div className="small"><div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={cur.title}>{cur.title}</div>
              {running && <><div className="bar" style={{ marginTop: 6 }}><i style={{ width: `${Math.min(100, (cur.step / (a?.maxSteps ?? 8)) * 100)}%` }} /></div><div className="tiny faint" style={{ marginTop: 3 }}>program {cur.step}/{a?.maxSteps} · {duration(cur.startedAt)}</div></>}
              {cur.status === 'failed' && <div className="tiny" style={{ color: 'var(--bad)', marginTop: 4 }}>{cur.error?.slice(0, 160)}</div>}
            </div>}
            <div className="row tiny faint" style={{ gap: 10 }}><span>{nF} findings</span><span>{nC} critiques</span><span>{nR} revisions</span>{u && <span className="grow" style={{ textAlign: 'right' }}>{((u.inputTokens + u.outputTokens) / 1000).toFixed(0)}k tok</span>}</div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------- plan ----------------
function PlanView({ d, reload }: { d: InvData; reload: () => void }) {
  const inv = d.investigation;
  const roles = useData<RoleConfig[]>('/roles');
  const [plan, setPlan] = useState<ResearchPlan | null>(inv.plan);
  const [busy, setBusy] = useState(false);
  useEffect(() => setPlan(inv.plan), [inv.plan]);
  const editable = inv.status === 'awaiting_approval' && !d.active;
  if (!plan) {
    return inv.status === 'planning' || d.active ? <Empty><span className="spin">◌</span> The Research Director is analysing the question and drafting a plan…</Empty>
      : <Empty>No plan yet. <br /><button className="btn sm primary" style={{ marginTop: 10 }} onClick={async () => { await api.post(`/investigations/${inv.id}/plan`); reload(); }}>Draft plan</button></Empty>;
  }
  const upd = (i: number, patch: Partial<ResearchPlan['tasks'][number]>) => setPlan(p => p && { ...p, tasks: p.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)) });
  const agents = d.agents.filter(a => a.enabled);
  return (
    <div className="col" style={{ gap: 14 }}>
      {editable && <div className="note">Review the plan. Edit tasks, reassign agents or roles, then approve to start independent investigation.</div>}
      <div className="card">
        <h3 style={{ marginBottom: 8 }}>Research plan</h3>
        {editable ? <textarea className="in" rows={4} value={plan.summary} onChange={e => setPlan({ ...plan, summary: e.target.value })} /> : <p style={{ margin: 0 }}>{plan.summary}</p>}
        <div className="grid g3" style={{ marginTop: 14 }}>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Knowledge domains</div><div className="row wrap">{plan.domains.map(x => <span key={x} className="chip">{x}</span>)}</div></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Required evidence</div><ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{plan.requiredEvidence.map(x => <li key={x}>{x}</li>)}</ul></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Expected outputs</div><ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{plan.expectedOutputs.map(x => <li key={x}>{x}</li>)}</ul></div>
        </div>
        <div style={{ marginTop: 14 }}><div className="faint small" style={{ marginBottom: 4 }}>Subproblems</div><ol className="small" style={{ margin: 0, paddingLeft: 18 }}>{plan.subproblems.map(x => <li key={x} style={{ marginBottom: 3 }}>{x}</li>)}</ol></div>
      </div>
      <h3>Independent investigation tasks</h3>
      {plan.tasks.map((t, i) => (
        <div key={i} className="card tight">
          {editable ? <div className="col">
            <div className="row"><input className="in" value={t.title} onChange={e => upd(i, { title: e.target.value })} />
              <select className="in" style={{ width: 170 }} value={t.agentId} onChange={e => upd(i, { agentId: e.target.value })}>{agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
              <select className="in" style={{ width: 200 }} value={t.roleId} onChange={e => upd(i, { roleId: e.target.value })}>{(roles.data ?? []).filter(r => r.enabled).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
              <button className="btn ghost sm" onClick={() => setPlan({ ...plan, tasks: plan.tasks.filter((_, j) => j !== i) })}>✕</button></div>
            <textarea className="in" rows={4} value={t.instructions} onChange={e => upd(i, { instructions: e.target.value })} />
          </div> : <>
            <div className="row between"><b>{t.title}</b><div className="row"><span className="chip">{t.roleId}</span><AgentName agents={d.agents} id={t.agentId} /></div></div>
            <div className="small muted" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{t.instructions}</div>
          </>}
        </div>
      ))}
      {editable && <div className="row between">
        <div className="row">
          <button className="btn sm" onClick={() => setPlan({ ...plan, tasks: [...plan.tasks, { title: 'New task', instructions: 'Describe the task…', roleId: 'evidence', agentId: agents[0]?.id ?? '' }] })}>+ Task</button>
          <button className="btn sm ghost" onClick={async () => { if (!confirm('Discard this plan and ask the director for a new one?')) return; await api.post(`/investigations/${inv.id}/plan`); reload(); }}>Regenerate plan</button>
          <label className="small muted row">Synthesizer <select className="in" style={{ width: 150 }} value={plan.synthesizerAgentId} onChange={e => setPlan({ ...plan, synthesizerAgentId: e.target.value })}>{agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        </div>
        <button id="approve-plan" className="btn primary glow" disabled={busy} onClick={async () => { setBusy(true); try { await api.post(`/investigations/${inv.id}/approve`, { plan }); reload(); } catch (e: any) { toast(e.message); } finally { setBusy(false); } }}>Approve &amp; start investigation</button>
      </div>}
    </div>
  );
}

// ---------------- live ----------------
function Turn({ t }: { t: AgentTurnRecord }) {
  const [open, setOpen] = useState(t.kind !== 'prompt');
  const label = { prompt: 'AXIOM → agent', response: 'agent → program', execution: 'Code Mode execution', error: 'protocol error' }[t.kind];
  return (
    <div className={`turn ${t.kind === 'execution' ? 'exec' : t.kind === 'error' ? 'error' : ''}`}>
      <div className="turn-h" onClick={() => setOpen(o => !o)} style={{ cursor: 'pointer' }}><b>#{t.step}</b> {label}<span className="grow" /><span className="tiny faint">{fmtTime(t.createdAt)} · {t.content.length.toLocaleString()} chars {open ? '▾' : '▸'}</span></div>
      {open && <div className="turn-b"><pre>{t.content}</pre></div>}
    </div>
  );
}

function LiveView({ d, selected, setSelected, deltas }: { d: InvData; selected: string | null; setSelected: (id: string) => void; deltas: Record<string, { step: number; text: string; thinking: string }> }) {
  const task = d.tasks.find(t => t.id === selected) ?? d.tasks.find(t => t.status === 'running') ?? d.tasks[d.tasks.length - 1];
  const turns = useData<AgentTurnRecord[]>(task ? `/tasks/${task.id}/turns` : null, [task?.id, task?.step, task?.status]);
  const live = task ? deltas[task.id] : undefined;
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { if (task?.status === 'running') end.current?.scrollIntoView({ block: 'nearest' }); }, [live?.text, task?.status]);
  const byStage = STEPS.map(s => ({ s, tasks: d.tasks.filter(t => t.stage === s.id) })).filter(x => x.tasks.length);
  return (
    <div className="grid" style={{ gridTemplateColumns: '280px minmax(0,1fr)', alignItems: 'start' }}>
      <div className="card tight col" style={{ gap: 2, maxHeight: 760, overflow: 'auto' }}>
        {byStage.map(({ s, tasks }) => <div key={s.id}>
          <div className="nav-label" style={{ padding: '8px 6px 4px' }}>{s.label}</div>
          {tasks.map(t => <div key={t.id} className={`item click ${task?.id === t.id ? 'on' : ''}`} style={{ padding: '7px 8px', background: task?.id === t.id ? 'var(--accent-soft)' : undefined }} onClick={() => setSelected(t.id)}>
            <div className="grow"><AgentName agents={d.agents} id={t.agentId} /><div className="tiny muted" style={{ marginTop: 2 }}>{t.title}</div></div><Status s={t.status} />
          </div>)}
        </div>)}
        {!d.tasks.length && <div className="faint small" style={{ padding: 10 }}>No tasks yet.</div>}
      </div>
      <div className="col" style={{ gap: 10 }}>
        {task ? <>
          <div className="card tight">
            <div className="row between"><div><AgentName agents={d.agents} id={task.agentId} /> <span className="chip">{task.roleId}</span> <span className="chip">{task.stage}{task.round > 1 ? ` r${task.round}` : ''}</span></div><Status s={task.status} /></div>
            <div style={{ fontWeight: 600, marginTop: 8 }}>{task.title}</div>
            <div className="small muted" style={{ whiteSpace: 'pre-wrap', marginTop: 4 }}>{task.instructions}</div>
            <div className="tiny faint" style={{ marginTop: 6 }}>attempt {task.attempt} · {task.step} program(s) · {duration(task.startedAt, task.completedAt)}{task.summary ? ` · ${task.summary}` : ''}</div>
            {task.error && <div className="err" style={{ marginTop: 8 }}>{task.error}</div>}
          </div>
          {(turns.data ?? []).map(t => <Turn key={t.id} t={t} />)}
          {task.status === 'running' && live && (
            <div className="turn"><div className="turn-h"><b>#{live.step}</b> streaming<span className="dot pulse" style={{ background: 'var(--accent)' }} /></div>
              <div className="turn-b">{live.thinking && <details><summary className="tiny faint">reasoning</summary><pre className="faint">{live.thinking.slice(-4000)}</pre></details>}<pre>{live.text || '…'}</pre></div></div>
          )}
          {task.status === 'running' && !live && <div className="faint small"><span className="spin">◌</span> waiting for agent output…</div>}
          <div ref={end} />
        </> : <Empty>Select a task.</Empty>}
      </div>
    </div>
  );
}

// ---------------- findings ----------------
function FindingCard({ f, d, onRef, showHistory = true }: { f: Finding; d: InvData; onRef: (id: string) => void; showHistory?: boolean }) {
  const src = (id: string) => d.sources.find(s => s.id === id);
  const history = d.findings.filter(x => x.rootId === f.rootId && x.id !== f.id).sort((a, b) => a.version - b.version);
  const crit = d.critiques.filter(c => d.findings.find(x => x.id === c.findingId)?.rootId === f.rootId);
  return (
    <div className={`finding ${f.status}`}>
      <div className="row between wrap">
        <div className="row wrap"><Cls c={f.classification} long /><AgentName agents={d.agents} id={f.agentId} /><span className="mono tiny faint">{f.id} · v{f.version}</span>{f.changeType !== 'original' && <span className="chip">{f.changeType}</span>}{f.status !== 'active' && <span className="chip">{f.status}</span>}</div>
        <Conf v={f.confidence} />
      </div>
      <div className="claim">{f.claim}</div>
      <div className="small" style={{ whiteSpace: 'pre-wrap', color: 'var(--muted)' }}><RefText text={f.explanation} onRef={onRef} /></div>
      {f.revisionRationale && <div className="small" style={{ marginTop: 8 }}><b>Revision rationale: </b><RefText text={f.revisionRationale} onRef={onRef} /></div>}
      <div className="grid g3 small" style={{ marginTop: 10 }}>
        {f.assumptions.length > 0 && <div><div className="faint tiny">ASSUMPTIONS</div><ul style={{ margin: '2px 0', paddingLeft: 16 }}>{f.assumptions.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
        {f.limitations.length > 0 && <div><div className="faint tiny">LIMITATIONS</div><ul style={{ margin: '2px 0', paddingLeft: 16 }}>{f.limitations.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
        {f.contradictions.length > 0 && <div><div className="faint tiny">CONTRADICTIONS</div><ul style={{ margin: '2px 0', paddingLeft: 16 }}>{f.contradictions.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      </div>
      <div style={{ marginTop: 10 }}>
        {f.evidence.length === 0 && <div className="tiny" style={{ color: 'var(--plausible)' }}>⚠ Model reasoning only: no retrieved source cited.</div>}
        {f.evidence.map(e => { const s = src(e.sourceId); return (
          <div key={e.sourceId + e.stance} className="ev">
            <span className={`stance-${e.stance} tiny`} style={{ width: 78, flex: 'none', fontWeight: 600, textTransform: 'uppercase' }}>{e.stance}</span>
            <div className="grow"><span className="ref" onClick={() => onRef(e.sourceId)}>{e.sourceId}</span> {s ? <>{s.title} <span className="faint">({s.authors[0]?.split(' ').pop()} {s.year})</span>{!s.verified && <span className="badge cls-speculative" style={{ marginLeft: 6 }}>unverified</span>}</> : null}
              {e.excerpt && <div className="tiny muted" style={{ marginTop: 3 }}>“{e.excerpt}” {e.excerptVerified ? <span style={{ color: 'var(--ok)' }}>✓ found in abstract</span> : <span className="faint">· not matched to stored abstract</span>}</div>}</div>
          </div>); })}
      </div>
      {showHistory && (history.length > 0 || crit.length > 0) && <details style={{ marginTop: 8 }}><summary className="small faint">{history.length} earlier version(s) · {crit.length} critique(s)</summary>
        <div className="col" style={{ marginTop: 8 }}>
          {history.map(h => <div key={h.id} className="small" style={{ borderLeft: '2px solid var(--line-2)', paddingLeft: 10 }}><span className="mono tiny faint">v{h.version} {h.id}</span> <Cls c={h.classification} /> {Math.round(h.confidence * 100)}% — {h.claim}</div>)}
          {crit.map(c => <div key={c.id} className="small" style={{ borderLeft: '2px solid var(--warn)', paddingLeft: 10 }}><AgentName agents={d.agents} id={c.agentId} /> <span className={`badge ${c.verdict === 'disagree' ? 'cls-speculative' : c.verdict === 'agree' ? 'cls-established' : 'cls-plausible'}`}>{c.verdict.replace('_', ' ')}</span> {c.weakest}</div>)}
        </div></details>}
    </div>
  );
}

function FindingsView({ d, onRef }: { d: InvData; onRef: (id: string) => void }) {
  const [showAll, setShowAll] = useState(false);
  const [cls, setCls] = useState<string>('all');
  const list = d.findings.filter(f => (showAll || f.status !== 'superseded') && (cls === 'all' || f.classification === cls));
  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="row wrap">
        {['all', 'established', 'supported', 'plausible', 'speculative'].map(c => <span key={c} className={`chip click ${cls === c ? 'on' : ''}`} onClick={() => setCls(c)}>{c === 'all' ? 'All' : CLASSIFICATION_LABEL[c as keyof typeof CLASSIFICATION_LABEL]}</span>)}
        <span className="grow" /><label className="small muted row"><input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} /> include superseded versions</label>
      </div>
      {list.length === 0 ? <Empty>No findings published yet. Agents publish to shared research state after independent investigation.</Empty> : list.map(f => <FindingCard key={f.id} f={f} d={d} onRef={onRef} />)}
    </div>
  );
}

// ---------------- debate timeline ----------------
function DebateView({ d, onRef }: { d: InvData; onRef: (id: string) => void }) {
  const roots = [...new Set(d.findings.map(f => f.rootId))];
  if (!roots.length) return <Empty>The debate begins once findings are published and reviewed.</Empty>;
  return (
    <div className="col" style={{ gap: 18 }}>
      {roots.map(root => {
        const versions = d.findings.filter(f => f.rootId === root).sort((a, b) => a.version - b.version);
        const critiques = d.critiques.filter(c => versions.some(v => v.id === c.findingId));
        const events = [
          ...versions.map(v => ({ at: v.createdAt, kind: 'finding' as const, v })),
          ...critiques.map(c => ({ at: c.createdAt, kind: 'critique' as const, c })),
        ].sort((a, b) => a.at.localeCompare(b.at));
        const first = versions[0], last = versions[versions.length - 1];
        return (
          <div key={root} className="card">
            <div className="row between"><div className="row"><AgentName agents={d.agents} id={first.agentId} /><span className="faint small">thread {root}</span></div>
              <span className="small muted">confidence {Math.round(first.confidence * 100)}% → <b>{Math.round(last.confidence * 100)}%</b> · {first.classification} → <b>{last.classification}</b>{last.status === 'withdrawn' ? ' · withdrawn' : ''}</span></div>
            <div className="timeline" style={{ marginTop: 14 }}>
              {events.map((e, i) => e.kind === 'finding' ? (
                <div key={i} className="tl" style={{ ['--c' as any]: d.agents.find(a => a.id === e.v.agentId)?.color }}>
                  <div className="small faint">{e.v.version === 1 ? 'Published finding' : `Revision v${e.v.version} — ${e.v.changeType}`} · {fmtTime(e.at)}</div>
                  <div style={{ fontWeight: 600, margin: '3px 0' }}>{e.v.claim}</div>
                  {e.v.revisionRationale && <div className="small muted"><RefText text={e.v.revisionRationale} onRef={onRef} /></div>}
                  <div className="row small" style={{ marginTop: 4 }}><Cls c={e.v.classification} /><Conf v={e.v.confidence} /></div>
                </div>
              ) : (
                <div key={i} className="tl" style={{ ['--c' as any]: 'var(--warn)' }}>
                  <div className="small faint"><AgentName agents={d.agents} id={e.c.agentId} /> critiqued (round {e.c.round}) · {fmtTime(e.at)} <span className={`badge ${e.c.verdict === 'disagree' ? 'cls-speculative' : e.c.verdict === 'agree' ? 'cls-established' : 'cls-plausible'}`}>{e.c.verdict.replace('_', ' ')}</span></div>
                  <div className="grid g2 small" style={{ marginTop: 6 }}>
                    <div><span className="faint tiny">STRONGEST</span><div>{e.c.strongest}</div></div>
                    <div><span className="faint tiny">WEAKEST</span><div>{e.c.weakest}</div></div>
                  </div>
                  {[['Unsupported claims', e.c.unsupportedClaims], ['Missing evidence', e.c.missingEvidence], ['Alternative explanations', e.c.alternativeExplanations], ['Logical issues', e.c.logicalIssues], ['Suggestions', e.c.suggestions]].filter(([, xs]) => (xs as string[]).length).map(([l, xs]) => (
                    <div key={l as string} className="small" style={{ marginTop: 6 }}><span className="faint tiny">{(l as string).toUpperCase()}</span><ul style={{ margin: '2px 0', paddingLeft: 16 }}>{(xs as string[]).map((x, j) => <li key={j}><RefText text={x} onRef={onRef} /></li>)}</ul></div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------- evidence ----------------
function EvidenceView({ d }: { d: InvData }) {
  const [filter, setFilter] = useState<'cited' | 'all' | 'unverified'>('cited');
  const citing = (id: string) => d.findings.filter(f => f.status !== 'superseded' && f.evidence.some(e => e.sourceId === id));
  const list = d.sources.filter(s => filter === 'all' ? true : filter === 'unverified' ? !s.verified : citing(s.id).length > 0);
  return (
    <div className="card">
      <div className="row wrap" style={{ marginBottom: 10 }}>
        {(['cited', 'all', 'unverified'] as const).map(f => <span key={f} className={`chip click ${filter === f ? 'on' : ''}`} onClick={() => setFilter(f)}>{f === 'cited' ? 'Cited by findings' : f === 'all' ? `All retrieved (${d.sources.length})` : 'Unverified'}</span>)}
        <span className="grow" /><span className="tiny faint">Every source came from a registry query run by AXIOM, unless marked unverified.</span>
      </div>
      {list.length === 0 ? <Empty>No sources in this view.</Empty> : <div className="list">{list.map(s => {
        const fs = citing(s.id);
        const sup = fs.filter(f => f.evidence.some(e => e.sourceId === s.id && e.stance === 'supports')).length;
        const con = fs.filter(f => f.evidence.some(e => e.sourceId === s.id && e.stance === 'contradicts')).length;
        return <SourceRow key={s.id} s={s} extra={<div className="col tiny" style={{ alignItems: 'flex-end', minWidth: 110 }}>
          {sup > 0 && <span className="stance-supports">supports {sup}</span>}{con > 0 && <span className="stance-contradicts">contradicts {con}</span>}
          {s.retrievedBy && <span className="faint">found by {d.agents.find(a => a.id === s.retrievedBy)?.name ?? s.retrievedBy}</span>}</div>} />;
      })}</div>}
    </div>
  );
}

function HypothesesView({ d, onRef }: { d: InvData; onRef: (id: string) => void }) {
  if (!d.hypotheses.length) return <Empty>No hypotheses proposed yet.</Empty>;
  return (
    <div className="col" style={{ gap: 12 }}>
      {d.hypotheses.map(h => (
        <div key={h.id} className="card">
          <div className="row between"><div className="row"><Cls c={h.classification} long /><span className={`chip`}>{h.status}</span></div><span className="small"><AgentName agents={d.agents} id={h.proposedBy} /> · <span className="mono tiny faint">{h.id}</span></span></div>
          <div style={{ fontWeight: 600, fontSize: 15, margin: '10px 0 6px' }}>{h.statement}</div>
          {h.mechanism && <div className="small muted" style={{ whiteSpace: 'pre-wrap' }}><RefText text={h.mechanism} onRef={onRef} /></div>}
          {h.tests.length > 0 && <div className="small" style={{ marginTop: 10 }}><div className="faint tiny">PROPOSED TESTS / EXPERIMENTS</div><ul style={{ margin: '3px 0', paddingLeft: 18 }}>{h.tests.map((t, i) => <li key={i}>{t}</li>)}</ul></div>}
          {h.challenges.map((c, i) => <div key={i} className="small" style={{ borderLeft: '2px solid var(--bad)', paddingLeft: 10, marginTop: 8 }}><AgentName agents={d.agents} id={c.agentId} /> challenged → <b>{c.proposedStatus}</b>: <RefText text={c.argument} onRef={onRef} /> {c.sourceIds.map(s => <span key={s} className="ref" onClick={() => onRef(s)}>{s}</span>)}</div>)}
        </div>
      ))}
    </div>
  );
}

function TraceView({ id }: { id: string }) {
  const { data, reload } = useData<TraceEntry[]>(`/investigations/${id}/traces`);
  const [open, setOpen] = useState<string | null>(null);
  const [fn, setFn] = useState('all');
  const fns = [...new Set((data ?? []).map(t => t.fn))];
  const list = (data ?? []).filter(t => fn === 'all' || t.fn === fn);
  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 10 }}>
        <div className="row wrap"><span className={`chip click ${fn === 'all' ? 'on' : ''}`} onClick={() => setFn('all')}>all</span>{fns.map(f => <span key={f} className={`chip click ${fn === f ? 'on' : ''}`} onClick={() => setFn(f)}>{f}</span>)}</div>
        <button className="btn sm" onClick={reload}>Refresh</button>
      </div>
      <div className="small faint" style={{ marginBottom: 8 }}>Every Code Mode runtime call — from agent programs and from the orchestrator — validated, permission-checked and traced.</div>
      <div className="trace-row faint tiny" style={{ cursor: 'default' }}><span>time</span><span>principal</span><span>function</span><span>input</span><span>ms</span></div>
      {list.map(t => <div key={t.id}>
        <div className="trace-row" onClick={() => setOpen(o => (o === t.id ? null : t.id))}>
          <span className="faint">{new Date(t.createdAt).toLocaleTimeString()}</span><span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.principal}</span>
          <span className={t.error ? 'st-failed' : 'st-ok'}>{t.error ? '✗' : '✓'} {t.fn}</span><span className="mono faint" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.error ?? JSON.stringify(t.input)}</span><span className="faint">{t.durationMs}</span>
        </div>
        {open === t.id && <div className="grid g2" style={{ padding: 10, background: 'var(--panel-2)' }}><pre className="stream">{JSON.stringify(t.input, null, 2)}</pre><pre className="stream">{t.error ?? JSON.stringify(t.output, null, 2)}</pre></div>}
      </div>)}
    </div>
  );
}

function ActivityView({ id }: { id: string }) {
  const { data } = useData<ActivityEvent[]>(`/investigations/${id}/events`);
  return <div className="card"><div className="list">{(data ?? []).map(e => <div key={e.id} className="item small" style={{ padding: '6px 2px' }}><span className="tiny faint" style={{ width: 80, flex: 'none' }}>{new Date(e.createdAt).toLocaleTimeString()}</span><span className="chip" style={{ flex: 'none' }}>{e.type}</span><span className="grow">{e.message}</span></div>)}</div></div>;
}

// ---------------- reference drawer ----------------
function RefModal({ id, d, onClose, onRef }: { id: string; d: InvData; onClose: () => void; onRef: (id: string) => void }) {
  const s = d.sources.find(x => x.id === id);
  const f = d.findings.find(x => x.id === id);
  const h = d.hypotheses.find(x => x.id === id);
  const c = d.critiques.find(x => x.id === id);
  return (
    <Modal title={id} onClose={onClose} wide={!!f}>
      {s && <SourceRow s={s} />}
      {f && <FindingCard f={f} d={d} onRef={onRef} />}
      {h && <div><Cls c={h.classification} long /><p style={{ fontWeight: 600 }}>{h.statement}</p><p className="small muted">{h.mechanism}</p></div>}
      {c && <div className="small"><AgentName agents={d.agents} id={c.agentId} /> on {c.findingId}: <b>{c.verdict}</b><p>{c.weakest}</p></div>}
      {!s && !f && !h && !c && <div className="muted">This id is not part of this investigation (it may belong to earlier project research).</div>}
    </Modal>
  );
}

// ---------------- page ----------------
export function InvestigationPage({ id, tab: initialTab }: { id: string; tab?: string }) {
  const { data: d, error, reload } = useData<InvData>(`/investigations/${id}`, [id]);
  const graph = useData<{ nodes: GraphNode[]; edges: GraphEdge[] }>(`/investigations/${id}/graph`, [id]);
  const [tab, setTab] = useState<Tab>((initialTab as Tab) ?? 'plan');
  const [selectedTask, setSelectedTask] = useState<string | null>(null);
  const [ref, setRef] = useState<string | null>(null);
  const [deltas, setDeltas] = useState<Record<string, { step: number; text: string; thinking: string }>>({});
  const [dossierV, setDossierV] = useState<number | null>(null);
  const refresh = useDebounced(() => { reload(); graph.reload(); }, 500);
  const chosen = useRef(false);
  const act = async (path: string, msg: string) => { try { await api.post(`/investigations/${id}/${path}`); toast(msg); reload(); } catch (e: any) { toast(e.message); } };

  const connected = useLive(e => {
    if (e.type === 'agent.delta') {
      setDeltas(m => { const cur = m[e.taskId]; const same = cur && cur.step === e.step; const n = { step: e.step, text: (same ? cur.text : '') + (e.channel === 'text' ? e.text : ''), thinking: (same ? cur.thinking : '') + (e.channel === 'thinking' ? e.text : '') }; return { ...m, [e.taskId]: n }; });
      return;
    }
    if (e.type === 'agent.step' && e.kind === 'response') setDeltas(m => { const n = { ...m }; delete n[e.taskId]; return n; });
    refresh();
  }, id);

  const picked = useRef(!!initialTab);
  const phase = d ? `${d.investigation.status}:${d.investigation.stage}` : '';
  const guideInfo = d ? investigationGuide(d, { setTab: t => setTab(t), act: (path, msg) => act(path, msg) }) : null;
  useEffect(() => {
    if (!d || !guideInfo) return;
    const first = !chosen.current;
    chosen.current = true;
    if (first) { if (!initialTab) setTab(guideInfo.tab); return; }
    // Phase changed. Moments that need the user (or reward them) take the screen; the rest follow only if the user hasn't navigated.
    const urgent = ['awaiting_approval', 'paused', 'failed', 'completed'].includes(d.investigation.status);
    if (urgent || !picked.current) { setTab(guideInfo.tab); picked.current = false; }
    if (urgent) toast(guideInfo.guide.title);
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = useMemo(() => d && ({
    findings: d.findings.filter(f => f.status !== 'superseded').length, critiques: d.critiques.length, sources: d.sources.length, hyp: d.hypotheses.length,
  }), [d]);

  if (error) return <div className="page"><div className="err">{error}</div></div>;
  if (!d || !counts) return <div className="page faint">Loading…</div>;
  const inv = d.investigation;
  const dossier = d.dossiers.find(x => x.version === dossierV) ?? d.dossiers[0];
  const canResume = !d.active && (inv.status === 'paused' || inv.status === 'failed');

  return (
    <div className="page">
      <div className="faint small" style={{ marginBottom: 8 }}><a onClick={() => go('/')}>Lab</a> / <a onClick={() => go(`/p/${inv.projectId}`)}>{d.project.title}</a> / investigation</div>
      <div className="q-hero tilt" data-tilt="2.5">
        <div className="hero-depth" aria-hidden><i /><i /><i /></div>
        <div className="row between wrap">
          <div className="row wrap"><span className="chip">{inv.kind}</span><span className="chip">strategy: {inv.strategy}</span><span className="chip">{inv.config.reviewRounds} review round(s)</span><Status s={inv.status} />
            <span className="tiny faint" title="live connection">{connected ? '● live' : '○ reconnecting'}</span></div>
          <div className="row">
            {d.active && <button className="btn danger sm" onClick={() => act('stop', 'Stopping — running agents are being cancelled')}>■ Stop</button>}
            {canResume && <button className="btn primary sm" onClick={() => act('resume', 'Resuming investigation')}>▶ Resume</button>}
            {inv.status === 'completed' && !d.active && <button className="btn sm" onClick={() => act('resynthesize', 'Re-synthesizing dossier')}>↻ Re-synthesize</button>}
            {dossier && <a className="btn sm" href={`/api/investigations/${id}/dossier.md`}>⬇ Dossier .md</a>}
            <a className="btn sm" href={`/api/investigations/${id}/export`} title="Full JSON transcript: plan, every agent turn, research state, messages, traces">⬇ Export</a>
          </div>
        </div>
        <div className="q">{inv.question}</div>
        <Stepper inv={inv} />
        {inv.error && <div className="err" style={{ marginTop: 12 }}>{inv.error}</div>}
        {d.attachments.length > 0 && <div className="row wrap tiny faint" style={{ marginTop: 10 }}>📎 {d.attachments.map(a => a.filename).join(' · ')}</div>}
      </div>

      {guideInfo && <GuideCard guide={guideInfo.guide} compact />}

      <div className="ws">
        <div className="col" style={{ gap: 14 }}>
          <AgentsPanel d={d} onPick={t => { setSelectedTask(t); setTab('live'); }} />
          <GuardrailsPanel invId={id} g={d.guardrails} reload={reload}
            paidAgents={[...new Set([...inv.config.agentIds, inv.config.directorAgentId, inv.config.synthesizerAgentId])].map(x => d.agents.find(a => a.id === x)).filter(a => a && effectivePlan(a, d.plan) === 'paid').map(a => a!.name)} />
        </div>
        <div style={{ minWidth: 0 }}>
          <Tabs<Tab> value={tab} hint={guideInfo?.tab} onChange={t => { picked.current = true; setTab(t); }} tabs={[
            { id: 'plan', label: 'Plan' }, { id: 'live', label: 'Live agents', count: d.tasks.filter(t => t.status === 'running').length || undefined },
            { id: 'findings', label: 'Findings', count: counts.findings }, { id: 'debate', label: 'Debate', count: counts.critiques },
            { id: 'evidence', label: 'Evidence', count: counts.sources }, { id: 'hypotheses', label: 'Hypotheses', count: counts.hyp },
            { id: 'graph', label: 'Graph' }, { id: 'dossier', label: 'Dossier', count: d.dossiers.length || undefined },
            { id: 'messages', label: 'Messages', count: d.messages.length || undefined }, { id: 'knowledge', label: 'Knowledge', count: d.knowledge.length || undefined },
            { id: 'trace', label: 'Runtime trace' }, { id: 'activity', label: 'Activity' },
          ]} />
          {tab === 'plan' && <PlanView d={d} reload={reload} />}
          {tab === 'live' && <LiveView d={d} selected={selectedTask} setSelected={setSelectedTask} deltas={deltas} />}
          {tab === 'findings' && <FindingsView d={d} onRef={setRef} />}
          {tab === 'debate' && <DebateView d={d} onRef={setRef} />}
          {tab === 'evidence' && <EvidenceView d={d} />}
          {tab === 'hypotheses' && <HypothesesView d={d} onRef={setRef} />}
          {tab === 'graph' && (graph.data && graph.data.nodes.length > 1 ? <ResearchGraph nodes={graph.data.nodes} edges={graph.data.edges} agents={d.agents} onOpen={setRef} /> : <Empty>The research graph fills in as findings, evidence and hypotheses are published.</Empty>)}
          {tab === 'dossier' && (dossier ? <div className="card" style={{ padding: '22px 28px' }}>
            <div className="row between" style={{ marginBottom: 6 }}>
              <span className="tiny faint">Version {dossier.version} · by {d.agents.find(a => a.id === dossier.agentId)?.name ?? dossier.agentId} · {ago(dossier.createdAt)}</span>
              {d.dossiers.length > 1 && <select className="in" style={{ width: 140 }} value={dossier.version} onChange={e => setDossierV(Number(e.target.value))}>{d.dossiers.map(x => <option key={x.id} value={x.version}>v{x.version}</option>)}</select>}
            </div>
            <Markdown text={dossier.markdown} onRef={setRef} />
          </div> : <Empty>The Synthesizer writes the dossier after review and revision.</Empty>)}
          {tab === 'messages' && <MessagesView inv={inv} messages={d.messages} agents={d.agents} reload={reload} />}
          {tab === 'knowledge' && <KnowledgeView inv={inv} knowledge={d.knowledge} agents={d.agents} reload={reload} />}
          {tab === 'trace' && <TraceView id={id} />}
          {tab === 'activity' && <ActivityView id={id} />}
        </div>
      </div>
      {ref && <RefModal id={ref} d={d} onClose={() => setRef(null)} onRef={setRef} />}
    </div>
  );
}

/** Reads the investigation's state and says what the user should do now, and which tab shows it. */
function investigationGuide(d: InvData, h: { setTab: (t: Tab) => void; act: (path: string, msg: string) => void }): { guide: Guide; tab: Tab } {
  const inv = d.investigation;
  const agents = new Set(inv.plan?.tasks.map(t => t.agentId) ?? inv.config.agentIds).size;
  const msg = { label: 'Message the agents', run: () => { h.setTab('messages'); spotlight('composer'); }, primary: false };
  if (inv.status === 'awaiting_approval' && !d.active) return { tab: 'plan', guide: {
    step: 3, tone: 'act', title: 'Review and approve the research plan',
    body: `${inv.plan?.tasks.length ?? 0} independent task(s) across ${agents} agent(s). Edit tasks, reassign agents or roles, then approve to launch the investigation.`,
    actions: [{ label: 'Review & approve', run: () => { h.setTab('plan'); setTimeout(() => spotlight('approve-plan'), 60); } }],
  } };
  if ((inv.status === 'paused' || inv.status === 'failed') && !d.active) {
    if (d.guardrails.tripped) return { tab: 'live', guide: {
      step: 4, tone: 'warn', title: 'Paused by a guardrail', body: `${d.guardrails.tripped}. Raise that limit in the Guardrails panel, save, then resume. Agents continue their previous sessions.`,
      actions: [{ label: 'Raise the limit', run: () => spotlight('guardrails') }, { label: '▶ Resume', run: () => h.act('resume', 'Resuming investigation'), primary: false }],
    } };
    return { tab: inv.status === 'failed' ? 'activity' : 'live', guide: {
      step: 4, tone: 'warn', title: inv.status === 'failed' ? 'The investigation stopped with an error' : 'The investigation is paused',
      body: inv.error ? `${inv.error}. Resume to retry from where it stopped; completed work is kept.` : 'Resume when you are ready; completed work is kept and agents continue their sessions.',
      actions: [{ label: '▶ Resume', run: () => h.act('resume', 'Resuming investigation') }, { label: 'See what happened', run: () => h.setTab('activity'), primary: false }],
    } };
  }
  if (inv.status === 'completed' && !d.active) return { tab: d.dossiers.length ? 'dossier' : 'findings', guide: {
    step: 5, tone: 'done', title: 'The dossier is ready',
    body: 'Read the synthesis and check its references. To go deeper, ask a follow-up: agents reuse this project\'s sources, knowledge and notebook.',
    actions: [{ label: 'Read the dossier', run: () => h.setTab('dossier') }, { label: 'Ask a follow-up', run: () => go(`/p/${inv.projectId}/ask`), primary: false }],
  } };
  if (!inv.plan && !d.active && inv.stage === 'planning') return { tab: 'plan', guide: {
    step: 3, tone: 'act', title: 'Draft a research plan', body: 'Ask the Research Director to break the question into independent tasks. Nothing runs until you approve.',
    actions: [{ label: 'Draft plan', run: () => h.act('plan', 'The director is drafting a plan') }],
  } };
  const live = { label: 'Watch live', run: () => h.setTab('live') };
  const phase: Record<string, [string, string, Tab]> = {
    planning: ['The Research Director is drafting a plan', 'You will review and approve it here before any agent starts. To shape it, send the director a note.', 'live'],
    investigation: ['Agents are investigating independently', 'Each agent works alone and cannot see the others until cross-review. Nothing is needed from you; you can steer with a message.', 'live'],
    review: ['Agents are cross-reviewing each other', 'Every finding is being challenged by another agent. Follow the debate as critiques arrive.', 'debate'],
    revision: ['Agents are revising their findings', 'Authors respond to critiques: defend, revise or withdraw. Revised findings appear as new versions.', 'findings'],
    synthesis: ['The Synthesizer is writing the dossier', 'All findings, critiques and sources are being combined into a 14-section dossier. It opens here automatically.', 'live'],
  };
  const [title, body, tab] = phase[inv.stage] ?? phase.investigation;
  return { tab, guide: { step: inv.stage === 'planning' ? 3 : 4, tone: 'wait', title, body, actions: tab === 'live' ? [live, msg] : [{ label: `Open ${tab}`, run: () => h.setTab(tab) }, msg] } };
}
