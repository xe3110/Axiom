import { useState } from 'react';
import type { AgentConfig, AgentPlan, Plan, ProviderInfo, RoleConfig } from '../../../shared/types';
import { AgentPlanSelect, PlanBadge, PlanNote, PlanPicker, effectivePlan } from '../components/Plan';
import { api, useData, fmtTime } from '../api';
import { Avatar, Empty, Modal, PROVIDER_LABEL, Tabs, toast, go } from '../components/ui';

type Tab = 'agents' | 'providers' | 'roles';

function AgentEditor({ agent, providers, roles, lab, onClose, onSaved }: { agent?: AgentConfig; providers: ProviderInfo[]; roles: RoleConfig[]; lab: Plan; onClose: () => void; onSaved: () => void }) {
  const [a, setA] = useState<Partial<AgentConfig>>(agent ?? { id: '', name: '', provider: (providers.find(p => p.available)?.id ?? 'claude-code'), model: '', enabled: true, timeoutSec: 420, maxSteps: 8, maxConcurrent: 1, color: '#7c8cff', defaultRole: 'evidence', plan: 'inherit' });
  const prov = providers.find(p => p.id === a.provider);
  const set = (k: keyof AgentConfig, v: unknown) => setA(x => ({ ...x, [k]: v }));
  return (
    <Modal title={agent ? `Edit ${agent.name}` : 'Register agent'} onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <div className="grid g2">
          <label className="f">Id<input className="in" disabled={!!agent} value={a.id} onChange={e => set('id', e.target.value.toLowerCase())} placeholder="e.g. claude-opus" /></label>
          <label className="f">Display name<input className="in" value={a.name} onChange={e => set('name', e.target.value)} /></label>
          <label className="f">Provider<select className="in" value={a.provider} onChange={e => set('provider', e.target.value)}>{providers.map(p => <option key={p.id} value={p.id}>{p.name}{p.available ? '' : ' (unavailable)'}</option>)}</select></label>
          <label className="f">Model<input className="in" list="models" value={a.model ?? ''} onChange={e => set('model', e.target.value || null)} placeholder="provider default" /><datalist id="models">{prov?.models.map(m => <option key={m} value={m} />)}</datalist></label>
          <label className="f">Default role (hint for the director)<select className="in" value={a.defaultRole ?? ''} onChange={e => set('defaultRole', e.target.value || null)}><option value="">none</option>{roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
          <label className="f">Reasoning effort<input className="in" value={a.effort ?? ''} onChange={e => set('effort', e.target.value || null)} placeholder="provider default (e.g. low / medium / high)" /></label>
          <label className="f">Turn timeout (s)<input className="in" type="number" value={a.timeoutSec} onChange={e => set('timeoutSec', Number(e.target.value))} /></label>
          <label className="f">Max programs per task<input className="in" type="number" value={a.maxSteps} onChange={e => set('maxSteps', Number(e.target.value))} /></label>
          <label className="f">Max concurrent tasks<input className="in" type="number" min={1} max={4} value={a.maxConcurrent} onChange={e => set('maxConcurrent', Number(e.target.value))} /></label>
          <label className="f">Colour<input className="in" type="color" value={a.color} onChange={e => set('color', e.target.value)} style={{ height: 38, padding: 3 }} /></label>
        </div>
        <div className="f" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span>Plan</span>
          <AgentPlanSelect agent={{ plan: a.plan, provider: a.provider ?? 'claude-code' }} lab={lab} onChange={p => set('plan', p)} />
          {a.provider && <PlanNote agent={a as AgentConfig} lab={lab} prov={prov} />}</div>
        <label className="row small"><input type="checkbox" checked={!!a.enabled} onChange={e => set('enabled', e.target.checked)} /> Enabled</label>
        {prov && !prov.available && <div className="note">{prov.name} is not available: {prov.detail}</div>}
        <div className="row between">
          {agent ? <button className="btn danger" onClick={async () => { if (!confirm(`Remove ${agent.name} from the registry?`)) return; await api.del(`/agents/${agent.id}`); onSaved(); onClose(); }}>Remove</button> : <span />}
          <button className="btn primary" onClick={async () => {
            try { const body = { ...a, model: a.model || null }; delete (body as any).createdAt; if (agent) await api.put(`/agents/${agent.id}`, body); else await api.post('/agents', body); onSaved(); onClose(); }
            catch (e: any) { toast(e.message); }
          }}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function RoleEditor({ role, onClose, onSaved }: { role?: RoleConfig; onClose: () => void; onSaved: () => void }) {
  const [r, setR] = useState<Partial<RoleConfig>>(role ?? { id: '', name: '', description: '', instructions: '', enabled: true });
  return (
    <Modal title={role ? `Edit role: ${role.name}` : 'New role'} onClose={onClose} wide>
      <div className="col" style={{ gap: 12 }}>
        <div className="grid g2">
          <label className="f">Id<input className="in" disabled={!!role} value={r.id} onChange={e => setR({ ...r, id: e.target.value.toLowerCase() })} placeholder="e.g. statistician" /></label>
          <label className="f">Name<input className="in" value={r.name} onChange={e => setR({ ...r, name: e.target.value })} /></label>
        </div>
        <label className="f">Description (shown to the director)<input className="in" value={r.description} onChange={e => setR({ ...r, description: e.target.value })} /></label>
        <label className="f">Role instructions (system prompt)<textarea className="in mono" rows={14} value={r.instructions} onChange={e => setR({ ...r, instructions: e.target.value })} /></label>
        <label className="row small"><input type="checkbox" checked={!!r.enabled} onChange={e => setR({ ...r, enabled: e.target.checked })} /> Enabled</label>
        <div className="row between">
          {role && !role.builtin ? <button className="btn danger" onClick={async () => { await api.del(`/roles/${role.id}`); onSaved(); onClose(); }}>Delete</button> : <span className="faint small">{role?.builtin ? 'Built-in role: editable, not deletable.' : ''}</span>}
          <button className="btn primary" onClick={async () => { try { if (role) await api.put(`/roles/${role.id}`, r); else await api.post('/roles', r); onSaved(); onClose(); } catch (e: any) { toast(e.message); } }}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

export function SettingsPage({ tab: t }: { tab?: string }) {
  const [tab, setTab] = useState<Tab>((t as Tab) ?? 'agents');
  const agents = useData<AgentConfig[]>('/agents');
  const roles = useData<RoleConfig[]>('/roles');
  const [refresh, setRefresh] = useState(0);
  const providers = useData<ProviderInfo[]>(`/providers${refresh ? '?refresh=1' : ''}`, [refresh]);
  const [edit, setEdit] = useState<AgentConfig | 'new' | null>(null);
  const planData = useData<{ plan: Plan; envDefault: Plan }>('/plan');
  const lab: Plan = planData.data?.plan ?? 'free';
  const [planBusy, setPlanBusy] = useState(false);
  const setLab = async (p: Plan) => {
    if (p === 'paid' && !confirm('Switch the lab to the Paid plan?\n\nAgents that follow the lab default may then use API keys and be billed per use by their provider. Agents set to Free stay free.')) return;
    setPlanBusy(true);
    try { await api.put('/plan', { plan: p }); planData.reload(); toast(p === 'paid' ? 'Lab plan: Paid' : 'Lab plan: Free'); } catch (e: any) { toast(e.message); } finally { setPlanBusy(false); }
  };
  const setAgentPlan = async (a: AgentConfig, p: AgentPlan) => {
    if (effectivePlan({ ...a, plan: p }, lab) === 'paid' && !confirm(`Put ${a.name} on the Paid plan?\n\nIt may then use an API key and be billed per use by its provider.`)) return;
    try { await api.put(`/agents/${a.id}`, { plan: p }); agents.reload(); } catch (e: any) { toast(e.message); }
  };
  const [editRole, setEditRole] = useState<RoleConfig | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, { busy?: boolean; ok?: boolean; msg?: string }>>({});

  const test = async (a: AgentConfig) => {
    setTests(m => ({ ...m, [a.id]: { busy: true } }));
    try {
      const r = await api.post<{ ok: boolean; reply?: string; error?: string; ms: number; usage?: any }>(`/agents/${a.id}/test`);
      setTests(m => ({ ...m, [a.id]: { ok: r.ok, msg: r.ok ? `Responded in ${(r.ms / 1000).toFixed(1)}s` : (r.error ?? `Unexpected reply: ${r.reply}`) } }));
    } catch (e: any) { setTests(m => ({ ...m, [a.id]: { ok: false, msg: e.message } })); }
  };

  return (
    <div className="page">
      <div className="page-head"><div><div className="faint small"><a onClick={() => go('/')}>Lab</a> / settings</div><h1 style={{ marginTop: 4 }}>Agents &amp; Roles</h1><p>Any provider can play any role. The orchestrator never depends on a specific provider.</p></div></div>
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head"><h3>Plan</h3><span className="tiny faint">The lab default. Each agent below can follow it or override it.</span></div>
        <PlanPicker plan={lab} onChange={setLab} busy={planBusy || !planData.data} />
      </div>
      <Tabs<Tab> value={tab} onChange={setTab} tabs={[{ id: 'agents', label: 'Agent registry', count: agents.data?.length }, { id: 'providers', label: 'Providers' }, { id: 'roles', label: 'Research roles', count: roles.data?.length }]} />

      {tab === 'agents' && <>
        <div className="row between" style={{ marginBottom: 12 }}><span className="muted small">Agents are provider + model + limits. Health checks run a real prompt through the provider.</span><button className="btn primary sm" onClick={() => setEdit('new')}>+ Register agent</button></div>
        {!agents.data?.length ? <Empty>No agents registered.</Empty> :
          <div className="grid g2">{agents.data.map(a => {
            const prov = providers.data?.find(p => p.id === a.provider);
            const ts = tests[a.id];
            return (
              <div key={a.id} className="agent-card" style={{ ['--c' as any]: a.color, opacity: a.enabled ? 1 : 0.6 }}>
                <div className="row"><Avatar agent={a} id={a.id} size={36} /><div className="grow"><b>{a.name}</b> <span className="mono tiny faint">{a.id}</span><div className="small muted">{PROVIDER_LABEL[a.provider]} · {a.model ?? 'default model'}</div></div>
                  <span className={`small ${a.enabled ? 'st-ok' : 'st-pending'}`}>{a.enabled ? 'enabled' : 'disabled'}</span></div>
                <div className="row between wrap" style={{ gap: 8 }}><span className="row small muted" style={{ gap: 8 }}>Plan <PlanBadge plan={effectivePlan(a, lab)} /></span><AgentPlanSelect agent={a} lab={lab} onChange={p => setAgentPlan(a, p)} /></div>
                <PlanNote agent={a} lab={lab} prov={prov} />
                <div className="row wrap tiny faint" style={{ gap: 10 }}><span>default role: {a.defaultRole ?? '—'}</span><span>timeout {a.timeoutSec}s</span><span>≤{a.maxSteps} programs/task</span><span>{a.maxConcurrent} concurrent</span></div>
                {prov && !prov.available && <div className="note small">Provider unavailable: {prov.detail}</div>}
                {prov?.resting && <div className="note small row between" title={prov.resting.reason}>
                  <span>⏸ Quota used up · resting until {fmtTime(prov.resting.until)}. AXIOM won't call it until then; its tasks go to other agents.</span>
                  <button className="btn sm" title="Use this if you upgraded your plan or the quota has reset early" onClick={async () => { await api.del(`/quota/${a.provider}`); setRefresh(r => r + 1); }}>Use again now</button></div>}
                {ts && !ts.busy && <div className={ts.ok ? 'small st-ok' : 'err'}>{ts.ok ? '✓ ' : '✗ '}{ts.msg}</div>}
                <div className="row"><button className="btn sm" disabled={ts?.busy} onClick={() => test(a)}>{ts?.busy ? <><span className="spin">◌</span> Testing…</> : 'Health check'}</button><button className="btn sm ghost" onClick={() => setEdit(a)}>Configure</button>
                  <button className="btn sm ghost" onClick={async () => { await api.put(`/agents/${a.id}`, { enabled: !a.enabled }); agents.reload(); }}>{a.enabled ? 'Disable' : 'Enable'}</button></div>
              </div>);
          })}</div>}
      </>}

      {tab === 'providers' && <>
        <div className="row between" style={{ marginBottom: 12 }}><span className="muted small">Detected on this machine through official CLIs / local APIs. Nothing is simulated.</span><button className="btn sm" onClick={() => setRefresh(x => x + 1)}>Re-detect</button></div>
        <div className="grid g2">{(providers.data ?? []).map(p => (
          <div key={p.id} className="card">
            <div className="row between"><h3>{p.name}</h3><span className={p.available ? 'st-ok small' : 'st-failed small'}>{p.available ? '● available' : '○ unavailable'}</span></div>
            <div className="small muted" style={{ margin: '6px 0 10px' }}>{p.detail}</div>
            <div className="kv"><span>Interface</span><span>{p.kind === 'cli' ? 'Official CLI (headless JSON stream)' : 'Local HTTP API'}</span>
              <span>Streaming</span><span>{p.capabilities.streaming}</span><span>Sessions</span><span>{p.capabilities.sessions ? 'resumable' : 'no'}</span>
              <span>Cancellation</span><span>{p.capabilities.cancellation ? 'yes' : 'no'}</span><span>Usage</span><span>{p.capabilities.usageReporting}</span>
              <span>Models</span><span className="small">{p.models.length ? p.models.join(', ') : '—'}</span></div>
            <ul className="small muted" style={{ margin: '10px 0 0', paddingLeft: 18 }}>{p.capabilities.notes.map(n => <li key={n}>{n}</li>)}</ul>
          </div>))}</div>
      </>}

      {tab === 'roles' && <>
        <div className="row between" style={{ marginBottom: 12 }}><span className="muted small">Roles are provider-independent instructions. The director assigns roles to agents per investigation.</span><button className="btn primary sm" onClick={() => setEditRole('new')}>+ New role</button></div>
        <div className="grid g2">{(roles.data ?? []).map(r => (
          <div key={r.id} className="card" style={{ cursor: 'pointer', opacity: r.enabled ? 1 : 0.55 }} onClick={() => setEditRole(r)}>
            <div className="row between"><h3>{r.name}</h3><div className="row">{r.builtin && <span className="chip">built-in</span>}<span className="mono tiny faint">{r.id}</span></div></div>
            <p className="small muted" style={{ margin: '6px 0' }}>{r.description}</p>
            <pre className="tiny faint" style={{ maxHeight: 80, overflow: 'hidden' }}>{r.instructions}</pre>
          </div>))}</div>
      </>}

      {edit && providers.data && <AgentEditor agent={edit === 'new' ? undefined : edit} providers={providers.data} roles={roles.data ?? []} lab={lab} onClose={() => setEdit(null)} onSaved={agents.reload} />}
      {editRole && <RoleEditor role={editRole === 'new' ? undefined : editRole} onClose={() => setEditRole(null)} onSaved={roles.reload} />}
    </div>
  );
}
