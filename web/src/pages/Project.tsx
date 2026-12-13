import { useEffect, useState } from 'react';
import type { AgentConfig, Attachment, Finding, Hypothesis, Investigation, NotebookEntry, Project, Source, StrategyInfo } from '../../../shared/types';
import { api, useData, useLive, useDebounced, ago, fmtTime } from '../api';
import { go, Status, Empty, Modal, Cls, Tabs, toast, AgentName, Conf } from '../components/ui';
import { GuideCard, needsYou, clip, type Guide } from '../components/Guide';
import { effectivePlan } from '../components/Plan';

interface ProjectData {
  project: Project; investigations: Investigation[]; hypotheses: Hypothesis[]; notebook: NotebookEntry[];
  sources: Source[]; attachments: Attachment[]; findings: Finding[];
}
type Tab = 'investigations' | 'notebook' | 'hypotheses' | 'library' | 'memory';

const KINDS = [
  { id: 'question', label: 'Scientific question' }, { id: 'idea', label: 'Idea' }, { id: 'hypothesis', label: 'Hypothesis to test' },
  { id: 'problem', label: 'Research problem' }, { id: 'mechanism', label: 'Mechanism to understand' }, { id: 'thread', label: 'Continue a research thread' },
];

function NewInvestigation({ projectId, onClose, seed }: { projectId: string; onClose: () => void; seed?: string }) {
  const agents = useData<AgentConfig[]>('/agents');
  const strategies = useData<(StrategyInfo & { reviewRounds: number })[]>('/strategies');
  const [question, setQuestion] = useState(seed ?? '');
  const [kind, setKind] = useState('question');
  const [strategy, setStrategy] = useState('independent');
  const [selected, setSelected] = useState<string[]>([]);
  const [director, setDirector] = useState('');
  const [synth, setSynth] = useState('');
  const [rounds, setRounds] = useState<number | ''>('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const quota = useData<{ plan: 'free' | 'paid'; resting: { provider: string; until: string }[] }>('/quota');
  const enabled = (agents.data ?? []).filter(a => a.enabled);
  const restingUntil = (a: AgentConfig) => quota.data?.resting.find(r => r.provider === a.provider)?.until;
  useEffect(() => {
    if (!enabled.length || selected.length || !quota.data) return;
    // Free loop: agents whose provider quota is used up start unselected.
    const ready = enabled.filter(a => !restingUntil(a));
    setSelected((ready.length ? ready : enabled).map(a => a.id));
    setDirector(enabled.find(a => a.defaultRole === 'director')?.id ?? enabled[0].id);
    setSynth(enabled.find(a => a.defaultRole === 'synthesizer' || a.defaultRole === 'director')?.id ?? enabled[0].id);
  }, [agents.data, quota.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const strat = strategies.data?.find(s => s.id === strategy);

  async function start() {
    setBusy(true);
    try {
      const inv = await api.post<Investigation>(`/projects/${projectId}/investigations`, {
        question, kind, strategy, agentIds: selected, directorAgentId: director, synthesizerAgentId: synth, autoPlan: false, ...(rounds ? { reviewRounds: rounds } : {}),
      });
      for (const f of files) await api.upload(`/projects/${projectId}/attachments?filename=${encodeURIComponent(f.name)}&investigationId=${inv.id}`, f);
      await api.post(`/investigations/${inv.id}/plan`);
      onClose();
      go(`/i/${inv.id}`);
    } catch (e: any) { toast(e.message); setBusy(false); }
  }

  return (
    <Modal title="New investigation" onClose={onClose} wide>
      <div className="col" style={{ gap: 14 }}>
        <div className="row wrap">{KINDS.map(k => <span key={k.id} className={`chip click ${kind === k.id ? 'on' : ''}`} onClick={() => setKind(k.id)}>{k.label}</span>)}</div>
        <label className="f">Research {kind === 'hypothesis' ? 'hypothesis' : kind === 'idea' ? 'idea' : 'question'}
          <textarea className="in" autoFocus rows={4} value={question} onChange={e => setQuestion(e.target.value)} placeholder="e.g. What mechanisms best explain the link between gut microbiota and depression, and how strong is the causal evidence?" />
        </label>
        <div className="grid g2">
          <label className="f">Research strategy
            <select className="in" value={strategy} onChange={e => setStrategy(e.target.value)}>{strategies.data?.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
            {strat && <span className="faint small" style={{ fontWeight: 400 }}>{strat.description} Default review rounds: {strat.reviewRounds}.</span>}
          </label>
          <label className="f">Review rounds (optional override)
            <select className="in" value={rounds} onChange={e => setRounds(e.target.value ? Number(e.target.value) : '')}><option value="">Strategy default</option><option value={1}>1</option><option value={2}>2</option><option value={3}>3</option></select>
          </label>
        </div>
        <div className="f" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="small muted" style={{ fontWeight: 500 }}>Participating agents (independent investigators)</span>
          {enabled.length === 0 && <div className="note">No enabled agents. Configure providers under Agents &amp; Roles.</div>}
          <div className="row wrap">{enabled.map(a => (
            <span key={a.id} className={`chip click ${selected.includes(a.id) ? 'on' : ''}`} onClick={() => setSelected(s => s.includes(a.id) ? s.filter(x => x !== a.id) : [...s, a.id])}>
              <span className="dot" style={{ background: a.color }} />{a.name} <span className="faint">{a.provider}{a.model ? ` · ${a.model}` : ''}</span>
              {quota.data && effectivePlan(a, quota.data.plan) === 'paid' && <span className="plan-badge paid" title="Paid plan: may be billed per use">$</span>}
              {restingUntil(a) && <span style={{ color: 'var(--warn)' }} title="Its free quota is used up. If selected, its tasks are handed to another agent until it resets.">⏸ until {fmtTime(restingUntil(a))}</span>}
            </span>))}</div>
          {quota.data && (selected.some(id => { const a = enabled.find(x => x.id === id); return a && effectivePlan(a, quota.data!.plan) === 'paid'; })
            ? <span className="small" style={{ color: 'var(--warn)' }}>$ Some selected agents are on the Paid plan and may be billed per use. Set a cost limit in the investigation's Guardrails.</span>
            : <span className="faint small">Free plan: AXIOM uses only your existing logins and local models. If an agent runs out of quota mid-run, its tasks go to another agent (local models last).</span>)}
          {selected.length > 0 && selected.length < 3 && <span className="faint small">Tip: three or more independent agents reduce shared blind spots.</span>}
        </div>
        <div className="grid g2">
          <label className="f">Research Director<select className="in" value={director} onChange={e => setDirector(e.target.value)}>{enabled.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label className="f">Synthesizer<select className="in" value={synth} onChange={e => setSynth(e.target.value)}>{enabled.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        </div>
        <label className="f">Attachments (papers, PDFs, notes, images)
          <input className="in" type="file" multiple onChange={e => setFiles([...(e.target.files ?? [])])} />
          {files.length > 0 && <span className="faint small">{files.map(f => f.name).join(', ')}</span>}
        </label>
        <div className="row between">
          <span className="faint small">The director drafts a plan first; you approve or edit it before agents start.</span>
          <button className="btn primary" disabled={busy || question.trim().length < 10 || !selected.length || !director || !synth} onClick={start}>{busy ? 'Starting…' : 'Draft research plan'}</button>
        </div>
      </div>
    </Modal>
  );
}

function NoteEditor({ projectId, note, onClose, onSaved }: { projectId: string; note?: NotebookEntry; onClose: () => void; onSaved: () => void }) {
  const [kind, setKind] = useState<NotebookEntry['kind']>(note?.kind ?? 'idea');
  const [title, setTitle] = useState(note?.title ?? '');
  const [body, setBody] = useState(note?.body ?? '');
  const kinds: NotebookEntry['kind'][] = ['idea', 'observation', 'hypothesis', 'question', 'experiment', 'paper', 'annotation', 'finding'];
  return (
    <Modal title={note ? 'Edit notebook entry' : 'New notebook entry'} onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <div className="row wrap">{kinds.map(k => <span key={k} className={`chip click ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>{k}</span>)}</div>
        <input className="in" placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} autoFocus />
        <textarea className="in" rows={10} placeholder="Write freely. Reference findings or sources by id (F-…, S-…). Markdown supported." value={body} onChange={e => setBody(e.target.value)} />
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          {note && <button className="btn danger" onClick={async () => { await api.del(`/notebook/${note.id}`); onSaved(); onClose(); }}>Delete</button>}
          <button className="btn primary" disabled={!title.trim()} onClick={async () => {
            const links = [...new Set(body.match(/\b[SFH]-[0-9a-f]{10}\b/g) ?? [])].map(id => ({ type: id.startsWith('S') ? 'source' : id.startsWith('F') ? 'finding' : 'hypothesis', id }));
            if (note) await api.put(`/notebook/${note.id}`, { kind, title, body, links }); else await api.post(`/projects/${projectId}/notebook`, { kind, title, body, links });
            onSaved(); onClose();
          }}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

export function SourceRow({ s, extra }: { s: Source; extra?: React.ReactNode }) {
  const link = s.doi ? `https://doi.org/${s.doi}` : s.url;
  return (
    <div className="item">
      <div className="grow">
        <div className="row wrap" style={{ gap: 6 }}>
          <span className="mono tiny faint">{s.id}</span>
          {s.verified ? <span className="badge cls-established">verified</span> : <span className="badge cls-speculative">unverified</span>}
          <span className="chip">{s.provider}</span>{s.kind === 'preprint' && <span className="chip">preprint</span>}
        </div>
        <div style={{ fontWeight: 550, marginTop: 4 }}>{link ? <a href={link} target="_blank" rel="noreferrer">{s.title}</a> : s.title}</div>
        <div className="small muted">{s.authors.slice(0, 4).join(', ')}{s.authors.length > 4 ? ' et al.' : ''} · {s.year ?? 'n.d.'}{s.venue ? ` · ${s.venue}` : ''}{s.doi ? ` · doi:${s.doi}` : ''}</div>
        {s.abstract && <details className="small" style={{ marginTop: 4 }}><summary className="faint">Abstract</summary><p className="muted" style={{ margin: '6px 0' }}>{s.abstract}</p></details>}
        <div className="tiny faint">{s.verificationNote} · retrieved {s.retrievedAt.slice(0, 10)}</div>
      </div>
      {extra}
    </div>
  );
}

export function ProjectPage({ id, tab: initialTab }: { id: string; tab?: string }) {
  const { data, error, reload } = useData<ProjectData>(`/projects/${id}`, [id]);
  const agents = useData<AgentConfig[]>('/agents');
  const refresh = useDebounced(reload, 700);
  useLive(e => { if (e.type === 'investigation' || e.type === 'activity') refresh(); });
  const [tab, setTab] = useState<Tab>(initialTab && initialTab !== 'ask' ? (initialTab as Tab) : 'investigations');
  const [newInv, setNewInv] = useState<string | null>(initialTab === 'ask' ? '' : null);
  const [editNote, setEditNote] = useState<NotebookEntry | 'new' | null>(null);
  const [q, setQ] = useState('');
  const [litQ, setLitQ] = useState('');
  const [litBusy, setLitBusy] = useState(false);
  const [hits, setHits] = useState<{ kind: string; refId: string; title: string; snippet: string }[] | null>(null);
  const [editing, setEditing] = useState(false);
  if (error) return <div className="page"><div className="err">{error}</div></div>;
  if (!data) return <div className="page faint">Loading…</div>;
  const p = data.project;
  const ag = agents.data ?? [];
  const guide = projectGuide(data.investigations, q => setNewInv(q));

  return (
    <div className="page">
      <div className="page-head">
        <div className="grow">
          <div className="faint small"><a onClick={() => go('/')}>Lab</a> / project</div>
          <h1 className="holo-title" style={{ marginTop: 4 }}>{p.title}</h1>
          <p>{p.description || <span className="faint">No overview yet.</span>}</p>
        </div>
        <div className="row">
          <button className="btn ghost sm" onClick={() => setEditing(true)}>Edit</button>
          <button className="btn primary" onClick={() => setNewInv('')}>+ New investigation</button>
        </div>
      </div>

      <GuideCard guide={guide} compact />

      <Tabs<Tab> value={tab} onChange={setTab} tabs={[
        { id: 'investigations', label: 'Investigations', count: data.investigations.length },
        { id: 'notebook', label: 'Notebook', count: data.notebook.length },
        { id: 'hypotheses', label: 'Hypotheses', count: data.hypotheses.length },
        { id: 'library', label: 'Library', count: data.sources.length + data.attachments.length },
        { id: 'memory', label: 'Research memory' },
      ]} />

      {tab === 'investigations' && (data.investigations.length === 0 ? <Empty>No investigations yet. <br /><button className="btn sm primary" style={{ marginTop: 10 }} onClick={() => setNewInv('')}>Ask a research question</button></Empty> :
        <div className="col" style={{ gap: 10 }}>{data.investigations.map(i => (
          <div key={i.id} className="card tight item click lift tilt" data-tilt="2" style={{ borderBottom: '1px solid var(--line)' }} onClick={() => go(`/i/${i.id}`)}>
            <div className="grow"><div style={{ fontWeight: 600, fontSize: 15 }}>{i.question}</div>
              <div className="row wrap faint tiny" style={{ marginTop: 6 }}><span className="chip">{i.strategy}</span><span>stage {i.stage}</span><span>· {i.config.agentIds.length} agents</span><span>· {ago(i.updatedAt)}</span></div>
              {i.error && <div className="err small" style={{ marginTop: 6 }}>{i.error}</div>}
            </div>
            <div className="col" style={{ alignItems: 'flex-end' }}><Status s={i.status} />
              {i.status === 'completed' && <button className="btn sm" onClick={e => { e.stopPropagation(); setNewInv(`Follow-up to: “${i.question}”\n\n`); }}>Continue thread</button>}
            </div>
          </div>))}</div>)}

      {tab === 'notebook' && <>
        <div className="row between" style={{ marginBottom: 12 }}><span className="muted small">Your persistent research notebook. Agents see your notes as context in later investigations.</span><button className="btn primary sm" onClick={() => setEditNote('new')}>+ Entry</button></div>
        {data.notebook.length === 0 ? <Empty>Add ideas, observations, hypotheses and annotations.</Empty> :
          <div className="grid g2">{data.notebook.map(n => (
            <div key={n.id} className="card tight" style={{ cursor: 'pointer' }} onClick={() => setEditNote(n)}>
              <div className="row between"><span className="chip">{n.kind}</span><span className="tiny faint">{n.author === 'user' ? 'you' : n.author} · {ago(n.updatedAt)}</span></div>
              <b style={{ display: 'block', margin: '8px 0 4px' }}>{n.title}</b>
              <div className="small muted" style={{ whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'hidden' }}>{n.body}</div>
              {n.investigationId && <a className="tiny" onClick={e => { e.stopPropagation(); go(`/i/${n.investigationId}`); }}>from investigation →</a>}
            </div>))}</div>}
      </>}

      {tab === 'hypotheses' && (data.hypotheses.length === 0 ? <Empty>Hypotheses proposed by agents (or you) appear here across all investigations.</Empty> :
        <div className="col" style={{ gap: 10 }}>{data.hypotheses.map(h => (
          <div key={h.id} className="card tight">
            <div className="row between"><div className="row"><Cls c={h.classification} /><span className={`small st-${h.status === 'refuted' ? 'failed' : h.status === 'supported' ? 'completed' : 'paused'}`}>{h.status}</span></div><span className="tiny faint"><AgentName agents={ag} id={h.proposedBy} /> · {ago(h.createdAt)}</span></div>
            <div style={{ fontWeight: 600, margin: '8px 0 4px' }}>{h.statement}</div>
            {h.mechanism && <div className="small muted">{h.mechanism}</div>}
            {h.tests.length > 0 && <div className="small" style={{ marginTop: 6 }}><span className="faint">Tests: </span>{h.tests.join(' · ')}</div>}
            {h.challenges.length > 0 && <div className="tiny faint" style={{ marginTop: 6 }}>{h.challenges.length} challenge(s)</div>}
          </div>))}</div>)}

      {tab === 'library' && <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1.7fr) minmax(0,1fr)', alignItems: 'start' }}>
        <div className="card">
          <div className="card-head"><h3>Sources</h3><span className="tiny faint">all retrieved from scholarly registries unless marked unverified</span></div>
          <div className="row" style={{ marginBottom: 10 }}>
            <input className="in" placeholder="Search OpenAlex, Europe PMC, arXiv… and add to library" value={litQ} onChange={e => setLitQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).form?.requestSubmit()} />
            <button className="btn" disabled={litBusy || litQ.length < 3} onClick={async () => {
              setLitBusy(true);
              try { const r = await api.post<{ sources: Source[]; errors: { provider: string; error: string }[] }>(`/projects/${id}/literature`, { query: litQ }); toast(`${r.sources.length} sources retrieved${r.errors.length ? ` (${r.errors.map(e => e.provider).join(', ')} failed)` : ''}`); reload(); }
              catch (e: any) { toast(e.message); } finally { setLitBusy(false); }
            }}>{litBusy ? <span className="spin">◌</span> : 'Search'}</button>
          </div>
          {data.sources.length === 0 ? <Empty>No sources yet.</Empty> : <div className="list">{data.sources.map(s => <SourceRow key={s.id} s={s} />)}</div>}
        </div>
        <div className="card">
          <div className="card-head"><h3>Attachments</h3>
            <label className="btn sm">Upload<input type="file" multiple hidden onChange={async e => { for (const f of [...(e.target.files ?? [])]) { try { await api.upload(`/projects/${id}/attachments?filename=${encodeURIComponent(f.name)}`, f); } catch (x: any) { toast(x.message); } } reload(); }} /></label>
          </div>
          {data.attachments.length === 0 ? <div className="faint small">Upload papers (PDF), notes or images. Text is extracted and indexed so agents receive relevant passages.</div> :
            <div className="list">{data.attachments.map(a => <div key={a.id} className="item small"><span>📎</span><div className="grow">{a.filename}<div className="tiny faint">{(a.size / 1024).toFixed(0)} KB · {a.hasText ? 'text indexed' : 'stored (no text extracted)'}</div></div></div>)}</div>}
        </div>
      </div>}

      {tab === 'memory' && <div className="card">
        <div className="row" style={{ marginBottom: 12 }}>
          <input className="in" placeholder="Search everything this project has learned: findings, hypotheses, sources, notes, dossiers, attachments" value={q} onChange={e => setQ(e.target.value)} onKeyDown={async e => { if (e.key === 'Enter') setHits(await api.get(`/projects/${id}/search?q=${encodeURIComponent(q)}`)); }} />
          <button className="btn" onClick={async () => setHits(await api.get(`/projects/${id}/search?q=${encodeURIComponent(q)}`))}>Search</button>
        </div>
        {hits === null ? <div className="faint small">Full-text (BM25) retrieval over persistent research memory. The same index selects context for agents.</div> : hits.length === 0 ? <Empty>No matches.</Empty> :
          <div className="list">{hits.map(h => <div key={h.kind + h.refId} className="item"><span className="chip">{h.kind}</span><div className="grow"><b className="small">{h.title}</b><div className="small muted" dangerouslySetInnerHTML={{ __html: h.snippet.replace(/</g, '&lt;').replace(/«/g, '<mark>').replace(/»/g, '</mark>') }} /></div><span className="mono tiny faint">{h.refId}</span></div>)}</div>}
        {data.findings.length > 0 && <>
          <h3 style={{ margin: '20px 0 8px' }}>Latest findings across investigations</h3>
          <div className="list">{data.findings.slice(0, 15).map(f => <div key={f.id} className="item click" onClick={() => go(`/i/${f.investigationId}/findings`)}><Cls c={f.classification} /><div className="grow small">{f.claim}</div><Conf v={f.confidence} /></div>)}</div>
        </>}
      </div>}

      {newInv !== null && <NewInvestigation projectId={id} seed={newInv} onClose={() => setNewInv(null)} />}
      {editNote && <NoteEditor projectId={id} note={editNote === 'new' ? undefined : editNote} onClose={() => setEditNote(null)} onSaved={reload} />}
      {editing && <EditProject p={p} onClose={() => setEditing(false)} onSaved={reload} />}
    </div>
  );
}

function EditProject({ p, onClose, onSaved }: { p: Project; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.description);
  return (
    <Modal title="Project settings" onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <label className="f">Title<input className="in" value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label className="f">Overview<textarea className="in" rows={5} value={description} onChange={e => setDescription(e.target.value)} /></label>
        <div className="row between">
          <button className="btn danger" onClick={async () => { if (!confirm(`Delete “${p.title}” and all of its research? This cannot be undone.`)) return; try { await api.del(`/projects/${p.id}`); go('/'); } catch (e: any) { toast(e.message); } }}>Delete project</button>
          <button className="btn primary" onClick={async () => { await api.put(`/projects/${p.id}`, { title, description }); onSaved(); onClose(); }}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

/** What to do next inside one project. */
function projectGuide(invs: Investigation[], ask: (seed: string) => void): Guide {
  const blocked = needsYou(invs)[0];
  if (blocked?.status === 'awaiting_approval') return { step: 3, tone: 'act', title: 'Approve the research plan', body: `The director has planned “${clip(blocked.question)}”. Check the tasks and agents, then approve.`, actions: [{ label: 'Review the plan', run: () => go(`/i/${blocked.id}/plan`) }] };
  if (blocked) return { step: 4, tone: 'warn', title: `An investigation ${blocked.status === 'failed' ? 'failed' : 'is paused'}`, body: `${clip(blocked.question)}${blocked.error ? `: ${clip(blocked.error, 140)}` : ''}`, actions: [{ label: 'Open and resume', run: () => go(`/i/${blocked.id}`) }] };
  const running = invs.find(i => i.status === 'running' || i.status === 'planning');
  if (running) return { step: running.status === 'planning' ? 3 : 4, tone: 'wait', title: running.status === 'planning' ? 'The director is drafting a plan' : 'Agents are researching', body: `“${clip(running.question)}”. You will be prompted here when your input is needed.`, actions: [{ label: 'Watch live', run: () => go(`/i/${running.id}/live`) }] };
  const done = invs.find(i => i.status === 'completed');
  if (done) return { step: 5, tone: 'done', title: 'Dossier ready: go deeper', body: `“${clip(done.question)}” is complete. Read it, or continue the thread with a follow-up question; agents will reuse what this project already knows.`, actions: [{ label: 'Read the dossier', run: () => go(`/i/${done.id}/dossier`) }, { label: 'Ask a follow-up', run: () => ask(`Follow-up to: “${done.question}”\n\n`), primary: false }] };
  return { step: 2, tone: 'act', title: 'Ask a research question', body: 'Pose a question, idea or hypothesis. The Research Director turns it into a plan for independent agents, and you approve it before anything runs.', actions: [{ label: 'Ask a question', run: () => ask('') }] };
}
