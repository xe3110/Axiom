import { useState } from 'react';
import type { ActivityEvent, AgentConfig, Hypothesis, Investigation, Project, Plan, ProviderInfo, ResearchTask, UsageSummary } from '../../../shared/types';
import { GuideCard, labGuide, usableAgents } from '../components/Guide';
import { PlanBadge, effectivePlan } from '../components/Plan';
import { api, useData, useLive, useDebounced, ago, fmtTime } from '../api';
import { go, Status, Empty, Modal, AgentName, Cls, toast } from '../components/ui';

interface Dash {
  projects: Project[]; investigations: Investigation[]; activeTasks: ResearchTask[]; pendingTasks: ResearchTask[];
  reports: { id: string; investigation_id: string; version: number; created_at: string; question: string }[];
  openHypotheses: Hypothesis[]; events: ActivityEvent[]; usage: UsageSummary[]; agents: AgentConfig[];
  quota: { plan: Plan; resting: { provider: string; until: string; reason: string }[] };
}

export function NewProject({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="New research project" onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <label className="f">Title<input className="in" autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Origins of biological homochirality" /></label>
        <label className="f">Overview<textarea className="in" rows={4} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this project about? Background, scope, motivating questions…" /></label>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn primary" disabled={!title.trim() || busy} onClick={async () => {
            setBusy(true);
            try { const p = await api.post<Project>('/projects', { title, description }); onClose(); go(`/p/${p.id}`); }
            catch (e: any) { toast(e.message); setBusy(false); }
          }}>Create project</button>
        </div>
      </div>
    </Modal>
  );
}

export function Dashboard() {
  const { data, error, reload } = useData<Dash>('/dashboard');
  const refresh = useDebounced(reload, 600);
  useLive(e => { if (e.type !== 'agent.delta') refresh(); });
  const [creating, setCreating] = useState(false);
  const providers = useData<ProviderInfo[]>('/providers');
  if (error) return <div className="page"><div className="err">Cannot reach the AXIOM runtime: {error}</div></div>;
  if (!data) return <div className="page faint">Loading…</div>;
  const agents = data.agents;
  const running = data.investigations.filter(i => i.status === 'running' || i.status === 'planning');
  const totalCost = data.usage.reduce((s, u) => s + u.costUsd, 0);
  const totalTokens = data.usage.reduce((s, u) => s + u.inputTokens + u.outputTokens, 0);
  const guide = labGuide({ ...data, providers: providers.data, onNewProject: () => setCreating(true) });
  const ready = usableAgents(agents, providers.data).length;

  return (
    <div className="page">
      <div className="page-head">
        <div><div className="eyebrow">AXIOM · mission control</div><h1 className="holo-title">Research Lab</h1><p>Independent AI minds, coordinated by the AXIOM Code Mode runtime.</p></div>
        <button className="btn" onClick={() => setCreating(true)}>+ New project</button>
      </div>

      <GuideCard guide={guide} />

      <div className="grid g4 depth" style={{ marginBottom: 16 }}>
        <div className="card stat holo tilt" onClick={() => go('/settings')} style={{ cursor: 'pointer' }}><b>{providers.data ? ready : '…'}<small>/{agents.length}</small></b><span>Agents ready</span></div>
        <div className="card stat holo tilt"><b>{data.projects.length}</b><span>Research projects</span></div>
        <div className="card stat holo tilt"><b>{running.length}</b><span>Active investigations</span>{data.activeTasks.length > 0 && <em className="live-pill"><span className="dot pulse" />{data.activeTasks.length} agents working</em>}</div>
        <div className="card stat holo tilt"><b>{data.openHypotheses.length}</b><span>Open hypotheses</span></div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)', alignItems: 'start' }}>
        <div className="col" style={{ gap: 16 }}>
          <div className="card">
            <div className="card-head"><h3>Projects</h3></div>
            {data.projects.length === 0 ? <Empty>Create a project to start investigating. <br /><button className="btn sm" style={{ marginTop: 10 }} onClick={() => setCreating(true)}>New project</button></Empty> :
              <div className="list">{data.projects.map(p => (
                <div key={p.id} className="item click lift" onClick={() => go(`/p/${p.id}`)}>
                  <div className="grow"><b>{p.title}</b><div className="muted small" style={{ marginTop: 2 }}>{p.description?.slice(0, 160) || 'No overview'}</div></div>
                  <div className="col tiny faint" style={{ alignItems: 'flex-end', gap: 2 }}>
                    <span>{p.investigationCount} investigations · {p.findingCount} findings</span><span>{p.openHypotheses} open hypotheses · {ago(p.updatedAt)}</span>
                  </div>
                </div>))}</div>}
          </div>

          <div className="card">
            <div className="card-head"><h3>Recent investigations</h3></div>
            {data.investigations.length === 0 ? <Empty>No investigations yet.</Empty> :
              <div className="list">{data.investigations.slice(0, 12).map(i => (
                <div key={i.id} className="item click lift" onClick={() => go(`/i/${i.id}`)}>
                  <div className="grow"><div style={{ fontWeight: 550 }}>{i.question}</div><div className="faint tiny" style={{ marginTop: 3 }}>{i.strategy} · stage {i.stage} · {ago(i.updatedAt)}</div></div>
                  <Status s={i.status} />
                </div>))}</div>}
          </div>

          <div className="card">
            <div className="card-head"><h3>Completed reports</h3></div>
            {data.reports.length === 0 ? <Empty>Dossiers appear here when investigations finish.</Empty> :
              <div className="list">{data.reports.map(r => (
                <div key={r.id} className="item click" onClick={() => go(`/i/${r.investigation_id}/dossier`)}>
                  <span>📄</span><div className="grow">{r.question}<div className="faint tiny">v{r.version} · {ago(r.created_at)}</div></div>
                </div>))}</div>}
          </div>
        </div>

        <div className="col" style={{ gap: 16 }}>
          <div className="card">
            <div className="card-head"><h3>Active agents</h3><a className="small" onClick={() => go('/settings')}>Registry →</a></div>
            {data.activeTasks.length === 0 ? <div className="faint small">All agents idle.</div> :
              <div className="list">{data.activeTasks.map(t => (
                <div key={t.id} className="item click" onClick={() => go(`/i/${t.investigationId}/live`)}>
                  <div className="grow"><AgentName agents={agents} id={t.agentId} /><div className="small muted">{t.title}</div></div>
                  <span className="tiny faint">{t.stage} · step {t.step}</span>
                </div>))}</div>}
            {data.pendingTasks.length > 0 && <div className="faint small" style={{ marginTop: 8 }}>{data.pendingTasks.length} task(s) queued</div>}
          </div>

          <div className="card">
            <div className="card-head"><h3>Open hypotheses</h3></div>
            {data.openHypotheses.length === 0 ? <div className="faint small">None yet.</div> :
              <div className="list">{data.openHypotheses.map(h => (
                <div key={h.id} className="item click" onClick={() => h.investigationId && go(`/i/${h.investigationId}/hypotheses`)}>
                  <div className="grow small">{h.statement}</div><div className="col" style={{ alignItems: 'flex-end', gap: 4 }}><Cls c={h.classification} /><span className="tiny faint">{h.status}</span></div>
                </div>))}</div>}
          </div>

          <div className="card">
            <div className="card-head"><h3>Research activity</h3></div>
            <div className="list" style={{ maxHeight: 420, overflow: 'auto' }}>
              {data.events.map(e => (
                <div key={e.id} className={`item ${e.investigationId ? 'click' : ''}`} style={{ padding: '7px 4px' }} onClick={() => e.investigationId && go(`/i/${e.investigationId}`)}>
                  <div className="grow small">{e.message}</div><span className="tiny faint" style={{ whiteSpace: 'nowrap' }}>{ago(e.createdAt)}</span>
                </div>))}
              {!data.events.length && <div className="faint small">No activity yet.</div>}
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h3>Usage</h3>
              <a className="row" style={{ gap: 6 }} onClick={() => go('/settings')} title="Lab plan. Change it, or set a plan per agent, under Agents & Roles.">
                <span className="tiny faint">Lab plan</span><PlanBadge plan={data.quota.plan} /></a></div>
            {data.usage.length === 0 ? <div className="faint small">No agent calls yet.</div> : <>
              {data.usage.map(u => {
                const a = agents.find(x => x.id === u.agentId);
                const rest = data.quota.resting.find(r => r.provider === a?.provider);
                return <div key={u.agentId} style={{ padding: '4px 0' }}>
                  <div className="row between small"><span className="row" style={{ gap: 6 }}><AgentName agents={agents} id={u.agentId} />{a && a.plan && a.plan !== 'inherit' && effectivePlan(a, data.quota.plan) !== data.quota.plan && <PlanBadge plan={effectivePlan(a, data.quota.plan)} />}</span>
                    <span className="muted">{(u.inputTokens + u.outputTokens).toLocaleString()} tok · {u.turns} calls{u.costUsd ? <span title="Claude Code reports what these calls would cost at API list prices. On a Claude subscription you are not billed this."> · ${u.costUsd.toFixed(2)}*</span> : ''}</span></div>
                  {rest && <div className="tiny" style={{ color: 'var(--warn)', marginTop: 2 }} title={rest.reason}>⏸ quota used up · resting until {fmtTime(rest.until)}; its tasks go to other agents</div>}
                </div>;
              })}
              <div className="row between small" style={{ borderTop: '1px solid var(--line)', marginTop: 6, paddingTop: 6 }}><b>Total</b><span>{totalTokens.toLocaleString()} tokens</span></div>
              {totalCost > 0 && <div className="tiny faint" style={{ marginTop: 6 }}>* ${totalCost.toFixed(2)} is the list-price figure providers report. Agents on the Free plan use subscription logins, so you are not charged it; for agents on the Paid plan it is billed to your API account.</div>}
              <div className="tiny faint" style={{ marginTop: 4 }}>A call is one request to the provider, including ones that failed.</div>
            </>}
          </div>
        </div>
      </div>
      {creating && <NewProject onClose={() => setCreating(false)} />}
    </div>
  );
}
