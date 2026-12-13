// Lab coordination UI: lead ↔ agent messages, the shared knowledge store, and guardrails.
import { useState } from 'react';
import type { AgentConfig, GuardrailStatus, Guardrails, Investigation, KnowledgeEntry, LabMessage } from '../../../shared/types';
import { KNOWLEDGE_CATEGORIES } from '../../../shared/types';
import { api, fmtTime } from '../api';
import { AgentName, Empty, toast } from '../components/ui';

const who = (agents: AgentConfig[], id: string) => (id === 'lead' ? <b>You (lead)</b> : id === 'all' ? <b>everyone</b> : <AgentName agents={agents} id={id} />);

export function MessagesView({ inv, messages, agents, reload }: { inv: Investigation; messages: LabMessage[]; agents: AgentConfig[]; reload: () => void }) {
  const [to, setTo] = useState('all');
  const [body, setBody] = useState('');
  const recipients = inv.config.agentIds;
  const send = async () => {
    if (!body.trim()) return;
    try { await api.post(`/investigations/${inv.id}/messages`, { to, body }); setBody(''); toast('Queued — delivered at the start of the recipient’s next turn'); reload(); }
    catch (e: any) { toast(e.message); }
  };
  return (
    <div className="col" style={{ gap: 12 }}>
      <div id="composer" className="card col" style={{ gap: 8 }}>
        <div className="row between"><h3>Message the lab</h3><span className="tiny faint">Agents see messages at the top of their next prompt. Delivery is confirmed when the agent replies.</span></div>
        <div className="row">
          <select className="in" style={{ width: 170 }} value={to} onChange={e => setTo(e.target.value)}>
            <option value="all">All agents</option>
            {recipients.map(id => <option key={id} value={id}>{agents.find(a => a.id === id)?.name ?? id}</option>)}
          </select>
          <input className="in grow" placeholder="e.g. Prioritise randomized trials over observational studies" value={body} onChange={e => setBody(e.target.value)} onKeyDown={e => e.key === 'Enter' && send()} />
          <button className="btn primary sm" onClick={send} disabled={!body.trim()}>Send</button>
        </div>
        {(inv.stage === 'planning' || inv.stage === 'investigation') && <div className="tiny faint">During independent investigation agents can only reply to you; peer-to-peer messages open in cross-review.</div>}
      </div>
      {!messages.length ? <Empty>No messages yet.</Empty> : (
        <div className="card"><div className="list">
          {[...messages].reverse().map(m => {
            const expected = m.to === 'all' ? recipients.filter(a => a !== m.from) : m.to === 'lead' ? [] : [m.to];
            const got = new Set(m.deliveredTo.map(d => d.agentId));
            return (
              <div key={m.id} className="item col" style={{ alignItems: 'stretch', gap: 4 }}>
                <div className="row small">{who(agents, m.from)}<span className="faint">→</span>{who(agents, m.to)}<span className="grow" /><span className="tiny faint">{fmtTime(m.createdAt)} · {m.id}</span></div>
                <div>{m.body}</div>
                {expected.length > 0 && <div className="row wrap tiny" style={{ gap: 6 }}>
                  {expected.map(a => <span key={a} className={`chip ${got.has(a) ? 'on' : ''}`} title={got.has(a) ? `delivered ${fmtTime(m.deliveredTo.find(d => d.agentId === a)!.deliveredAt)}` : 'queued until this agent’s next turn'}>{got.has(a) ? '✓' : '…'} {agents.find(x => x.id === a)?.name ?? a}</span>)}
                </div>}
              </div>
            );
          })}
        </div></div>
      )}
    </div>
  );
}

export function KnowledgeView({ inv, knowledge, agents, reload }: { inv: Investigation; knowledge: KnowledgeEntry[]; agents: AgentConfig[]; reload: () => void }) {
  const [cat, setCat] = useState<string>('all');
  const [form, setForm] = useState({ category: 'context', title: '', content: '' });
  const add = async () => {
    try { await api.post(`/investigations/${inv.id}/knowledge`, form); setForm({ ...form, title: '', content: '' }); reload(); }
    catch (e: any) { toast(e.message); }
  };
  const del = async (id: string) => { try { await api.del(`/knowledge/${id}`); reload(); } catch (e: any) { toast(e.message); } };
  const shown = knowledge.filter(k => cat === 'all' || k.category === cat);
  return (
    <div className="col" style={{ gap: 12 }}>
      <div className="card col" style={{ gap: 8 }}>
        <div className="row between"><h3>Shared lab knowledge</h3><span className="tiny faint">Decisions, methods, discoveries, blockers and context — kept across investigations in this project.</span></div>
        <div className="row">
          <select className="in" style={{ width: 140 }} value={form.category} onChange={e => setForm({ ...form, category: e.target.value })}>{KNOWLEDGE_CATEGORIES.map(c => <option key={c}>{c}</option>)}</select>
          <input className="in grow" placeholder="Title" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} />
        </div>
        <textarea className="in" rows={2} placeholder="What should every agent know? (visible to all agents, including during independent investigation)" value={form.content} onChange={e => setForm({ ...form, content: e.target.value })} />
        <div className="row between"><span className="tiny faint">Agents’ own entries stay private to them until cross-review, so independence is preserved.</span><button className="btn primary sm" onClick={add} disabled={!form.title.trim() || !form.content.trim()}>Add entry</button></div>
      </div>
      <div className="row wrap" style={{ gap: 6 }}>{['all', ...KNOWLEDGE_CATEGORIES].map(c => <span key={c} className={`chip click ${cat === c ? 'on' : ''}`} onClick={() => setCat(c)}>{c}{c !== 'all' ? ` ${knowledge.filter(k => k.category === c).length}` : ''}</span>)}</div>
      {!shown.length ? <Empty>No knowledge entries{cat !== 'all' ? ` in “${cat}”` : ''} yet. Agents add them with axiom.storeKnowledge().</Empty> : (
        <div className="card"><div className="list">
          {shown.map(k => (
            <div key={k.id} className="item col" style={{ alignItems: 'stretch', gap: 4 }}>
              <div className="row small"><span className="chip">{k.category}</span><b className="grow">{k.title}</b>{who(agents, k.author)}<span className="tiny faint">{fmtTime(k.createdAt)}{k.investigationId !== inv.id ? ' · earlier investigation' : ''}</span>
                {k.author === 'lead' && <button className="btn sm" onClick={() => del(k.id)} title="Remove">✕</button>}</div>
              <div className="small" style={{ whiteSpace: 'pre-wrap' }}>{k.content}</div>
            </div>
          ))}
        </div></div>
      )}
    </div>
  );
}

const GR_ROWS: { key: keyof Guardrails; label: string; used: (g: GuardrailStatus) => string; unit?: string; enforced: string }[] = [
  { key: 'maxAgentTurns', label: 'Agent turns', used: g => String(g.usage.agentTurns), enforced: 'pauses' },
  { key: 'maxDurationMin', label: 'Running time', used: g => `${g.usage.durationMin.toFixed(1)}`, unit: 'min', enforced: 'pauses' },
  { key: 'maxCostUsd', label: 'Reported cost', used: g => `$${g.usage.costUsd.toFixed(2)}`, unit: '$', enforced: 'pauses' },
  { key: 'maxRestartsPerAgent', label: 'Restarts / agent', used: g => String(Math.max(0, ...Object.values(g.usage.restarts))), enforced: 'stops retrying' },
  { key: 'maxMessagesPerAgent', label: 'Messages / agent', used: g => String(Math.max(0, ...Object.entries(g.usage.messages).filter(([a]) => a !== 'lead').map(([, n]) => n))), enforced: 'rejects' },
];

export function GuardrailsPanel({ invId, g, reload, paidAgents = [] }: { invId: string; g: GuardrailStatus; reload: () => void; paidAgents?: string[] }) {
  const [edit, setEdit] = useState<Partial<Guardrails> | null>(null);
  const save = async () => {
    try { await api.put(`/investigations/${invId}/guardrails`, edit); setEdit(null); toast('Guardrails updated'); reload(); }
    catch (e: any) { toast(e.message); }
  };
  return (
    <div id="guardrails" className="card col" style={{ gap: 6, padding: 12 }}>
      <div className="row between"><h3>Guardrails</h3>{edit ? <span className="row"><button className="btn sm" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary sm" onClick={save}>Save</button></span> : <button className="btn sm" onClick={() => setEdit({ ...g.limits })}>Edit</button>}</div>
      {g.tripped && <div className="err tiny">Tripped: {g.tripped}</div>}
      {paidAgents.length > 0 && !g.limits.maxCostUsd && <div className="note tiny">$ {paidAgents.join(', ')} {paidAgents.length === 1 ? 'is' : 'are'} on the Paid plan and may be billed per use. Set a cost limit: Edit → Reported cost.</div>}
      {GR_ROWS.map(r => {
        const limit = g.limits[r.key];
        const usedNum = parseFloat(r.used(g).replace('$', ''));
        const pct = limit ? Math.min(100, (usedNum / limit) * 100) : 0;
        return (
          <div key={r.key} className="col" style={{ gap: 2 }} title={`When reached: ${r.enforced}. 0 = no limit.`}>
            <div className="row between tiny"><span>{r.label}</span>
              {edit ? <input className="in" type="number" min={0} style={{ width: 80, padding: '2px 6px' }} value={edit[r.key] ?? 0} onChange={e => setEdit({ ...edit, [r.key]: Number(e.target.value) })} />
                : <span className="faint">{r.used(g)}{limit ? ` / ${limit}${r.unit && r.unit !== '$' ? ` ${r.unit}` : ''}` : ' · no limit'}</span>}
            </div>
            {!edit && limit > 0 && <div className="bar"><i style={{ width: `${pct}%`, background: pct >= 90 ? 'var(--bad)' : pct >= 70 ? 'var(--warn)' : undefined }} /></div>}
          </div>
        );
      })}
      <div className="tiny faint">Supervisor restarts a failed agent in its same provider session; it stops after 3 crashes in 5 min.</div>
    </div>
  );
}
