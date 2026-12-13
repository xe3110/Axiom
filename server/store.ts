// Repository layer: typed reads/writes over SQLite.
import type {
  AgentConfig, Attachment, Critique, Dossier, Finding, Hypothesis, Investigation, NotebookEntry, Project,
  ResearchTask, RoleConfig, Source, TraceEntry, AgentTurnRecord, ActivityEvent, UsageSummary,
  LabMessage, KnowledgeEntry, KnowledgeCategory,
} from '../shared/types.ts';
import { all, get, indexMemory, j, newId, now, pj, run, type Row } from './db.ts';
import { publish } from './bus.ts';

// ---------- mappers ----------
export const toProject = (r: Row): Project => ({
  id: r.id, title: r.title, description: r.description, createdAt: r.created_at, updatedAt: r.updated_at,
  investigationCount: r.investigation_count, findingCount: r.finding_count, openHypotheses: r.open_hypotheses,
});
export const toAgent = (r: Row): AgentConfig => ({
  id: r.id, name: r.name, provider: r.provider, model: r.model, defaultRole: r.default_role, enabled: !!r.enabled,
  timeoutSec: r.timeout_sec, maxSteps: r.max_steps, maxConcurrent: r.max_concurrent, effort: r.effort, color: r.color,
  plan: r.plan ?? 'inherit', createdAt: r.created_at,
});
export const toRole = (r: Row): RoleConfig => ({
  id: r.id, name: r.name, description: r.description, instructions: r.instructions, enabled: !!r.enabled, builtin: !!r.builtin,
});
export const toInvestigation = (r: Row): Investigation => ({
  id: r.id, projectId: r.project_id, question: r.question, kind: r.kind, strategy: r.strategy, status: r.status,
  stage: r.stage, plan: pj(r.plan_json, null), config: pj(r.config_json, { agentIds: [], directorAgentId: '', synthesizerAgentId: '', reviewRounds: 1 }),
  error: r.error, createdAt: r.created_at, updatedAt: r.updated_at,
});
export const toTask = (r: Row): ResearchTask => ({
  id: r.id, investigationId: r.investigation_id, stage: r.stage, roleId: r.role_id, agentId: r.agent_id, title: r.title,
  instructions: r.instructions, status: r.status, attempt: r.attempt, targetFindingIds: pj(r.targets_json, []), round: r.round,
  summary: r.summary, error: r.error, step: r.step, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at,
});
export const toSource = (r: Row): Source => ({
  id: r.id, projectId: r.project_id, kind: r.kind, title: r.title, authors: pj(r.authors_json, []), year: r.year,
  doi: r.doi, url: r.url, venue: r.venue, abstract: r.abstract, provider: r.provider, externalId: r.external_id,
  verified: !!r.verified, verificationNote: r.verification_note, retrievedAt: r.retrieved_at,
});
export const toCritique = (r: Row): Critique => ({
  id: r.id, investigationId: r.investigation_id, findingId: r.finding_id, agentId: r.agent_id, taskId: r.task_id,
  round: r.round, verdict: r.verdict, strongest: r.strongest, weakest: r.weakest,
  unsupportedClaims: pj(r.unsupported_json, []), missingEvidence: pj(r.missing_json, []),
  alternativeExplanations: pj(r.alternatives_json, []), logicalIssues: pj(r.logical_json, []),
  suggestions: pj(r.suggestions_json, []), createdAt: r.created_at,
});
export const toHypothesis = (r: Row): Hypothesis => ({
  id: r.id, projectId: r.project_id, investigationId: r.investigation_id, statement: r.statement, mechanism: r.mechanism,
  classification: r.classification, status: r.status, proposedBy: r.proposed_by, tests: pj(r.tests_json, []),
  challenges: pj(r.challenges_json, []), createdAt: r.created_at, updatedAt: r.updated_at,
});
export const toNotebook = (r: Row): NotebookEntry => ({
  id: r.id, projectId: r.project_id, investigationId: r.investigation_id, kind: r.kind, title: r.title, body: r.body,
  links: pj(r.links_json, []), author: r.author, createdAt: r.created_at, updatedAt: r.updated_at,
});
export const toAttachment = (r: Row): Attachment => ({
  id: r.id, projectId: r.project_id, investigationId: r.investigation_id, filename: r.filename, mime: r.mime,
  size: r.size, hasText: !!r.text, createdAt: r.created_at,
});
export const toTrace = (r: Row): TraceEntry => ({
  id: r.id, investigationId: r.investigation_id, taskId: r.task_id, agentId: r.agent_id, principal: r.principal,
  fn: r.fn, input: pj(r.input_json, null), output: pj(r.output_json, null), error: r.error, durationMs: r.duration_ms,
  createdAt: r.created_at,
});

function findingFromRow(r: Row): Finding {
  const evidence = all('SELECT * FROM finding_evidence WHERE finding_id = ?', r.id).map(e => ({
    sourceId: e.source_id, stance: e.stance, excerpt: e.excerpt, excerptVerified: !!e.excerpt_verified,
  }));
  return {
    id: r.id, investigationId: r.investigation_id, agentId: r.agent_id, taskId: r.task_id, rootId: r.root_id,
    parentId: r.parent_id, version: r.version, question: r.question, claim: r.claim, explanation: r.explanation,
    classification: r.classification, confidence: r.confidence, assumptions: pj(r.assumptions_json, []),
    limitations: pj(r.limitations_json, []), contradictions: pj(r.contradictions_json, []), evidence,
    revisionRationale: r.revision_rationale, changeType: r.change_type, addressedCritiqueIds: pj(r.addressed_json, []),
    status: r.status, createdAt: r.created_at,
  };
}

// ---------- projects ----------
export function listProjects(): Project[] {
  return all(`SELECT p.*,
      (SELECT COUNT(*) FROM investigations i WHERE i.project_id = p.id) AS investigation_count,
      (SELECT COUNT(*) FROM findings f JOIN investigations i ON i.id = f.investigation_id WHERE i.project_id = p.id AND f.status = 'active') AS finding_count,
      (SELECT COUNT(*) FROM hypotheses h WHERE h.project_id = p.id AND h.status IN ('proposed','open','challenged')) AS open_hypotheses
    FROM projects p ORDER BY updated_at DESC`).map(toProject);
}
export const getProject = (id: string) => { const r = get('SELECT * FROM projects WHERE id = ?', id); return r ? toProject(r) : undefined; };
export function createProject(title: string, description = ''): Project {
  const id = newId('P'), t = now();
  run('INSERT INTO projects (id, title, description, created_at, updated_at) VALUES (?,?,?,?,?)', id, title, description, t, t);
  indexMemory('project', id, id, null, title, description);
  return getProject(id)!;
}
export function updateProject(id: string, patch: { title?: string; description?: string }) {
  const p = getProject(id);
  if (!p) throw new Error('Project not found');
  run('UPDATE projects SET title = ?, description = ?, updated_at = ? WHERE id = ?', patch.title ?? p.title, patch.description ?? p.description, now(), id);
  return getProject(id)!;
}
export const deleteProject = (id: string) => run('DELETE FROM projects WHERE id = ?', id);
export const touchProject = (id: string) => run('UPDATE projects SET updated_at = ? WHERE id = ?', now(), id);

// ---------- agents & roles ----------
export const listAgents = () => all('SELECT * FROM agents ORDER BY created_at').map(toAgent);
export const getAgent = (id: string) => { const r = get('SELECT * FROM agents WHERE id = ?', id); return r ? toAgent(r) : undefined; };
export function upsertAgent(a: Omit<AgentConfig, 'createdAt'> & { createdAt?: string }) {
  run(`INSERT INTO agents (id, name, provider, model, default_role, enabled, timeout_sec, max_steps, max_concurrent, effort, color, plan, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, provider=excluded.provider, model=excluded.model,
         default_role=excluded.default_role, enabled=excluded.enabled, timeout_sec=excluded.timeout_sec,
         max_steps=excluded.max_steps, max_concurrent=excluded.max_concurrent, effort=excluded.effort, color=excluded.color, plan=excluded.plan`,
    a.id, a.name, a.provider, a.model ?? null, a.defaultRole ?? null, a.enabled ? 1 : 0, a.timeoutSec, a.maxSteps,
    a.maxConcurrent, a.effort ?? null, a.color, a.plan ?? 'inherit', a.createdAt ?? now());
  return getAgent(a.id)!;
}
export const deleteAgent = (id: string) => run('DELETE FROM agents WHERE id = ?', id);

export const listRoles = () => all('SELECT * FROM roles ORDER BY builtin DESC, name').map(toRole);
export const getRole = (id: string) => { const r = get('SELECT * FROM roles WHERE id = ?', id); return r ? toRole(r) : undefined; };
export function upsertRole(r: RoleConfig) {
  run(`INSERT INTO roles (id, name, description, instructions, enabled, builtin) VALUES (?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, instructions=excluded.instructions, enabled=excluded.enabled`,
    r.id, r.name, r.description, r.instructions, r.enabled ? 1 : 0, r.builtin ? 1 : 0);
  return getRole(r.id)!;
}
export const deleteRole = (id: string) => run('DELETE FROM roles WHERE id = ? AND builtin = 0', id);

// ---------- investigations ----------
export const getInvestigation = (id: string) => { const r = get('SELECT * FROM investigations WHERE id = ?', id); return r ? toInvestigation(r) : undefined; };
export const listInvestigations = (projectId?: string) =>
  (projectId ? all('SELECT * FROM investigations WHERE project_id = ? ORDER BY created_at DESC', projectId)
    : all('SELECT * FROM investigations ORDER BY updated_at DESC LIMIT 50')).map(toInvestigation);

export function createInvestigation(input: Omit<Investigation, 'id' | 'createdAt' | 'updatedAt' | 'plan' | 'error' | 'status' | 'stage'>) {
  const id = newId('I'), t = now();
  run(`INSERT INTO investigations (id, project_id, question, kind, strategy, status, stage, plan_json, config_json, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, input.projectId, input.question, input.kind, input.strategy, 'draft', 'planning', null, j(input.config), t, t);
  indexMemory('question', id, input.projectId, id, 'Research question', input.question);
  touchProject(input.projectId);
  return emitInvestigation(id);
}
export function updateInvestigation(id: string, patch: Partial<Pick<Investigation, 'status' | 'stage' | 'plan' | 'error' | 'config' | 'question' | 'strategy'>>) {
  const cur = getInvestigation(id);
  if (!cur) throw new Error(`Investigation ${id} not found`);
  const next = { ...cur, ...patch };
  run(`UPDATE investigations SET status=?, stage=?, plan_json=?, error=?, config_json=?, question=?, strategy=?, updated_at=? WHERE id=?`,
    next.status, next.stage, j(next.plan), next.error ?? null, j(next.config), next.question, next.strategy, now(), id);
  touchProject(cur.projectId);
  return emitInvestigation(id);
}
function emitInvestigation(id: string) {
  const inv = getInvestigation(id)!;
  publish({ type: 'investigation', investigation: inv });
  return inv;
}

// ---------- tasks ----------
export const getTask = (id: string) => { const r = get('SELECT * FROM tasks WHERE id = ?', id); return r ? toTask(r) : undefined; };
export const getTaskRow = (id: string) => get('SELECT * FROM tasks WHERE id = ?', id);
export const listTasks = (investigationId: string, stage?: string) =>
  (stage ? all('SELECT * FROM tasks WHERE investigation_id = ? AND stage = ? ORDER BY created_at', investigationId, stage)
    : all('SELECT * FROM tasks WHERE investigation_id = ? ORDER BY created_at', investigationId)).map(toTask);
export function createTask(t: { investigationId: string; stage: string; roleId: string; agentId: string; title: string; instructions: string; targetFindingIds?: string[]; round?: number }) {
  const id = newId('T');
  run(`INSERT INTO tasks (id, investigation_id, stage, role_id, agent_id, title, instructions, status, targets_json, round, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, t.investigationId, t.stage, t.roleId, t.agentId, t.title, t.instructions, 'pending',
    j(t.targetFindingIds ?? []), t.round ?? 1, now());
  return emitTask(id);
}
export function updateTask(id: string, patch: Partial<{ agentId: string; status: string; summary: string | null; error: string | null; step: number; attempt: number; sessionId: string | null; startedAt: string | null; completedAt: string | null }>) {
  const sets: string[] = [], vals: any[] = [];
  const map: Record<string, string> = { agentId: 'agent_id', status: 'status', summary: 'summary', error: 'error', step: 'step', attempt: 'attempt', sessionId: 'session_id', startedAt: 'started_at', completedAt: 'completed_at' };
  for (const [k, v] of Object.entries(patch)) { sets.push(`${map[k]} = ?`); vals.push(v); }
  if (sets.length) run(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
  return emitTask(id);
}
function emitTask(id: string) {
  const task = getTask(id)!;
  publish({ type: 'task', investigationId: task.investigationId, task });
  return task;
}

export function addTurn(taskId: string, agentId: string, investigationId: string, step: number, kind: AgentTurnRecord['kind'], content: string) {
  run('INSERT INTO agent_turns (id, task_id, agent_id, step, kind, content, created_at) VALUES (?,?,?,?,?,?,?)', newId('M'), taskId, agentId, step, kind, content, now());
  publish({ type: 'agent.step', investigationId, taskId, agentId, step, kind, content });
}
export const listTurns = (taskId: string): AgentTurnRecord[] =>
  all('SELECT * FROM agent_turns WHERE task_id = ? ORDER BY created_at, rowid', taskId).map(r => ({
    id: r.id, taskId: r.task_id, agentId: r.agent_id, step: r.step, kind: r.kind, content: r.content, createdAt: r.created_at,
  }));

// ---------- sources ----------
export const getSource = (id: string) => { const r = get('SELECT * FROM sources WHERE id = ?', id); return r ? toSource(r) : undefined; };
export const listSources = (projectId: string) => all('SELECT * FROM sources WHERE project_id = ? ORDER BY retrieved_at DESC', projectId).map(toSource);

/** Inserts a source, de-duplicating by DOI or provider id. Returns the stored source. */
export function saveSource(projectId: string, s: Omit<Source, 'id' | 'projectId' | 'retrievedAt'>): Source {
  const doi = s.doi ? s.doi.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '') : null;
  const existing = (doi && get('SELECT * FROM sources WHERE project_id = ? AND doi = ?', projectId, doi))
    || (s.externalId && get('SELECT * FROM sources WHERE project_id = ? AND provider = ? AND external_id = ?', projectId, s.provider, s.externalId));
  if (existing) {
    // Fill gaps (e.g. abstract missing from one registry but present in another).
    if (!existing.abstract && s.abstract) run('UPDATE sources SET abstract = ? WHERE id = ?', s.abstract, existing.id);
    if (!existing.verified && s.verified) run('UPDATE sources SET verified = 1, verification_note = ? WHERE id = ?', s.verificationNote, existing.id);
    return getSource(existing.id)!;
  }
  const id = newId('S');
  run(`INSERT INTO sources (id, project_id, kind, title, authors_json, year, doi, url, venue, abstract, provider, external_id, verified, verification_note, retrieved_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, projectId, s.kind, s.title, j(s.authors), s.year, doi, s.url, s.venue,
    s.abstract, s.provider, s.externalId, s.verified ? 1 : 0, s.verificationNote, now());
  indexMemory('source', id, projectId, null, s.title, `${s.authors.slice(0, 5).join(', ')} ${s.year ?? ''} ${s.venue ?? ''}\n${s.abstract ?? ''}`);
  return getSource(id)!;
}
export const linkInvestigationSource = (investigationId: string, sourceId: string, agentId: string | null) =>
  run('INSERT OR IGNORE INTO investigation_sources (investigation_id, source_id, agent_id, created_at) VALUES (?,?,?,?)', investigationId, sourceId, agentId, now());
export const listInvestigationSources = (investigationId: string) =>
  all('SELECT s.*, l.agent_id AS retrieved_by FROM investigation_sources l JOIN sources s ON s.id = l.source_id WHERE l.investigation_id = ? ORDER BY l.created_at', investigationId)
    .map(r => ({ ...toSource(r), retrievedBy: r.retrieved_by as string | null }));
export function markSourceVerification(id: string, verified: boolean, note: string) {
  run('UPDATE sources SET verified = ?, verification_note = ? WHERE id = ?', verified ? 1 : 0, note, id);
}

// ---------- findings ----------
export const getFinding = (id: string) => { const r = get('SELECT * FROM findings WHERE id = ?', id); return r ? findingFromRow(r) : undefined; };
export const listFindings = (investigationId: string, opts: { activeOnly?: boolean; agentId?: string } = {}) => {
  let sql = 'SELECT * FROM findings WHERE investigation_id = ?';
  const p: any[] = [investigationId];
  if (opts.activeOnly) sql += " AND status = 'active'";
  if (opts.agentId) { sql += ' AND agent_id = ?'; p.push(opts.agentId); }
  return all(sql + ' ORDER BY created_at', ...p).map(findingFromRow);
};
export const listProjectFindings = (projectId: string) =>
  all(`SELECT f.* FROM findings f JOIN investigations i ON i.id = f.investigation_id WHERE i.project_id = ? AND f.status = 'active' ORDER BY f.created_at DESC`, projectId).map(findingFromRow);

export function insertFinding(f: Omit<Finding, 'id' | 'createdAt' | 'rootId' | 'version' | 'status'> & { rootId?: string; version?: number; status?: Finding['status'] }, projectId: string) {
  const id = newId('F');
  run(`INSERT INTO findings (id, investigation_id, agent_id, task_id, root_id, parent_id, version, question, claim, explanation,
        classification, confidence, assumptions_json, limitations_json, contradictions_json, revision_rationale, change_type, addressed_json, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, f.investigationId, f.agentId, f.taskId, f.rootId ?? id, f.parentId, f.version ?? 1, f.question, f.claim, f.explanation,
    f.classification, f.confidence, j(f.assumptions), j(f.limitations), j(f.contradictions), f.revisionRationale, f.changeType,
    j(f.addressedCritiqueIds), f.status ?? 'active', now());
  for (const e of f.evidence) {
    run('INSERT OR IGNORE INTO finding_evidence (finding_id, source_id, stance, excerpt, excerpt_verified) VALUES (?,?,?,?,?)',
      id, e.sourceId, e.stance, e.excerpt, e.excerptVerified ? 1 : 0);
  }
  indexMemory('finding', id, projectId, f.investigationId, f.claim, `${f.explanation}\nAssumptions: ${f.assumptions.join('; ')}\nLimitations: ${f.limitations.join('; ')}`);
  publish({ type: 'state', investigationId: f.investigationId, entity: 'finding' });
  return getFinding(id)!;
}
export const setFindingStatus = (id: string, status: Finding['status']) => run('UPDATE findings SET status = ? WHERE id = ?', status, id);

// ---------- critiques ----------
export const listCritiques = (investigationId: string) => all('SELECT * FROM critiques WHERE investigation_id = ? ORDER BY created_at', investigationId).map(toCritique);
export const getCritique = (id: string) => { const r = get('SELECT * FROM critiques WHERE id = ?', id); return r ? toCritique(r) : undefined; };
export function insertCritique(c: Omit<Critique, 'id' | 'createdAt'>, projectId: string) {
  const id = newId('C');
  run(`INSERT INTO critiques (id, investigation_id, finding_id, agent_id, task_id, round, verdict, strongest, weakest,
        unsupported_json, missing_json, alternatives_json, logical_json, suggestions_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, c.investigationId, c.findingId, c.agentId, c.taskId, c.round, c.verdict, c.strongest, c.weakest, j(c.unsupportedClaims),
    j(c.missingEvidence), j(c.alternativeExplanations), j(c.logicalIssues), j(c.suggestions), now());
  indexMemory('critique', id, projectId, c.investigationId, `Critique of ${c.findingId}`, `${c.weakest}\n${c.alternativeExplanations.join('; ')}\n${c.logicalIssues.join('; ')}`);
  publish({ type: 'state', investigationId: c.investigationId, entity: 'critique' });
  return getCritique(id)!;
}

// ---------- hypotheses ----------
export const getHypothesis = (id: string) => { const r = get('SELECT * FROM hypotheses WHERE id = ?', id); return r ? toHypothesis(r) : undefined; };
export const listHypotheses = (projectId: string, investigationId?: string) =>
  (investigationId ? all('SELECT * FROM hypotheses WHERE investigation_id = ? ORDER BY created_at', investigationId)
    : all('SELECT * FROM hypotheses WHERE project_id = ? ORDER BY created_at DESC', projectId)).map(toHypothesis);
export function insertHypothesis(h: Omit<Hypothesis, 'id' | 'createdAt' | 'updatedAt' | 'challenges'>) {
  const id = newId('H'), t = now();
  run(`INSERT INTO hypotheses (id, project_id, investigation_id, statement, mechanism, classification, status, proposed_by, tests_json, challenges_json, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, h.projectId, h.investigationId, h.statement, h.mechanism, h.classification, h.status,
    h.proposedBy, j(h.tests), '[]', t, t);
  indexMemory('hypothesis', id, h.projectId, h.investigationId, h.statement, `${h.mechanism}\nTests: ${h.tests.join('; ')}`);
  if (h.investigationId) publish({ type: 'state', investigationId: h.investigationId, entity: 'hypothesis' });
  return getHypothesis(id)!;
}
export function updateHypothesis(id: string, patch: Partial<Pick<Hypothesis, 'status' | 'challenges' | 'statement' | 'mechanism' | 'classification' | 'tests'>>) {
  const h = getHypothesis(id);
  if (!h) throw new Error('Hypothesis not found');
  const n = { ...h, ...patch };
  run('UPDATE hypotheses SET status=?, challenges_json=?, statement=?, mechanism=?, classification=?, tests_json=?, updated_at=? WHERE id=?',
    n.status, j(n.challenges), n.statement, n.mechanism, n.classification, j(n.tests), now(), id);
  if (h.investigationId) publish({ type: 'state', investigationId: h.investigationId, entity: 'hypothesis' });
  return getHypothesis(id)!;
}
export const linkHypothesis = (hypothesisId: string, refType: string, refId: string, relation: string) =>
  run('INSERT OR IGNORE INTO hypothesis_links (hypothesis_id, ref_type, ref_id, relation) VALUES (?,?,?,?)', hypothesisId, refType, refId, relation);
export const listHypothesisLinks = (investigationId: string) =>
  all('SELECT l.* FROM hypothesis_links l JOIN hypotheses h ON h.id = l.hypothesis_id WHERE h.investigation_id = ?', investigationId);

// ---------- dossiers ----------
export const listDossiers = (investigationId: string): Dossier[] =>
  all('SELECT * FROM dossiers WHERE investigation_id = ? ORDER BY version DESC', investigationId).map(r => ({
    id: r.id, investigationId: r.investigation_id, version: r.version, agentId: r.agent_id, markdown: r.markdown, createdAt: r.created_at,
  }));
export function insertDossier(investigationId: string, agentId: string, sections: unknown, markdown: string) {
  const v = (get('SELECT MAX(version) AS v FROM dossiers WHERE investigation_id = ?', investigationId)?.v ?? 0) + 1;
  const id = newId('D');
  run('INSERT INTO dossiers (id, investigation_id, version, agent_id, sections_json, markdown, created_at) VALUES (?,?,?,?,?,?,?)',
    id, investigationId, v, agentId, j(sections), markdown, now());
  publish({ type: 'state', investigationId, entity: 'dossier' });
  return { id, version: v };
}

// ---------- notebook ----------
export const listNotebook = (projectId: string) => all('SELECT * FROM notebook WHERE project_id = ? ORDER BY updated_at DESC', projectId).map(toNotebook);
export const getNote = (id: string) => { const r = get('SELECT * FROM notebook WHERE id = ?', id); return r ? toNotebook(r) : undefined; };
export function saveNote(n: Partial<NotebookEntry> & { projectId: string; kind: NotebookEntry['kind']; title: string; body: string }) {
  const t = now();
  if (n.id && getNote(n.id)) {
    run('UPDATE notebook SET kind=?, title=?, body=?, links_json=?, updated_at=? WHERE id=?', n.kind, n.title, n.body, j(n.links ?? []), t, n.id);
  } else {
    n.id = newId('N');
    run(`INSERT INTO notebook (id, project_id, investigation_id, kind, title, body, links_json, author, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      n.id, n.projectId, n.investigationId ?? null, n.kind, n.title, n.body, j(n.links ?? []), n.author ?? 'user', t, t);
  }
  indexMemory('note', n.id!, n.projectId, n.investigationId ?? null, n.title, n.body);
  if (n.investigationId) publish({ type: 'state', investigationId: n.investigationId, entity: 'notebook' });
  return getNote(n.id!)!;
}
export const deleteNote = (id: string) => { run('DELETE FROM notebook WHERE id = ?', id); run("DELETE FROM memory_fts WHERE kind = 'note' AND ref_id = ?", id); };

// ---------- attachments ----------
export const listAttachments = (projectId: string, investigationId?: string) =>
  (investigationId ? all('SELECT * FROM attachments WHERE project_id = ? AND (investigation_id = ? OR investigation_id IS NULL) ORDER BY created_at', projectId, investigationId)
    : all('SELECT * FROM attachments WHERE project_id = ? ORDER BY created_at', projectId)).map(toAttachment);
export const getAttachmentRow = (id: string) => get('SELECT * FROM attachments WHERE id = ?', id);

// ---------- traces, events, usage ----------
export function insertTrace(t: Omit<TraceEntry, 'id' | 'createdAt'>) {
  const id = newId('X');
  const clip = (v: unknown) => { const s = JSON.stringify(v ?? null); return s.length > 20000 ? JSON.stringify({ truncated: true, preview: s.slice(0, 20000) }) : s; };
  run('INSERT INTO traces (id, investigation_id, task_id, agent_id, principal, fn, input_json, output_json, error, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    id, t.investigationId, t.taskId, t.agentId, t.principal, t.fn, clip(t.input), clip(t.output), t.error, t.durationMs, now());
  if (t.investigationId) publish({ type: 'state', investigationId: t.investigationId, entity: 'trace' });
}
export const listTraces = (investigationId: string, limit = 500) => all('SELECT * FROM traces WHERE investigation_id = ? ORDER BY created_at DESC LIMIT ?', investigationId, limit).map(toTrace);
export const listEvents = (opts: { investigationId?: string; limit?: number }): ActivityEvent[] =>
  (opts.investigationId ? all('SELECT * FROM events WHERE investigation_id = ? ORDER BY id DESC LIMIT ?', opts.investigationId, opts.limit ?? 200)
    : all('SELECT * FROM events ORDER BY id DESC LIMIT ?', opts.limit ?? 50)).map(r => ({
      id: r.id, investigationId: r.investigation_id, projectId: r.project_id, type: r.type, message: r.message, data: pj(r.data_json, null), createdAt: r.created_at,
    }));
export const recordUsage = (agentId: string, taskId: string | null, investigationId: string | null, u: { inputTokens?: number; outputTokens?: number; costUsd?: number }) =>
  run('INSERT INTO usage (agent_id, task_id, investigation_id, input_tokens, output_tokens, cost_usd, created_at) VALUES (?,?,?,?,?,?,?)',
    agentId, taskId, investigationId, u.inputTokens ?? 0, u.outputTokens ?? 0, u.costUsd ?? 0, now());
export const usageSummary = (investigationId?: string): UsageSummary[] =>
  (investigationId
    ? all('SELECT agent_id, SUM(input_tokens) i, SUM(output_tokens) o, SUM(cost_usd) c, COUNT(*) n FROM usage WHERE investigation_id = ? GROUP BY agent_id', investigationId)
    : all('SELECT agent_id, SUM(input_tokens) i, SUM(output_tokens) o, SUM(cost_usd) c, COUNT(*) n FROM usage GROUP BY agent_id')
  ).map(r => ({ agentId: r.agent_id, inputTokens: r.i, outputTokens: r.o, costUsd: r.c, turns: r.n }));

// ---------- settings ----------
export const getSetting = <T>(key: string, fallback: T): T => pj(get('SELECT value_json FROM settings WHERE key = ?', key)?.value_json, fallback);
export const setSetting = (key: string, value: unknown) =>
  run('INSERT INTO settings (key, value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json', key, j(value));

// ---------- lab messages (lead ↔ agents, agent ↔ agent) ----------
const toMessage = (r: Row): LabMessage => ({
  id: r.id, investigationId: r.investigation_id, from: r.from_id, to: r.to_id, body: r.body, createdAt: r.created_at,
  deliveredTo: all('SELECT agent_id, task_id, delivered_at FROM message_deliveries WHERE message_id = ? ORDER BY delivered_at', r.id)
    .map(d => ({ agentId: d.agent_id, taskId: d.task_id, deliveredAt: d.delivered_at })),
});
export function insertMessage(m: { investigationId: string; from: string; to: string; body: string }): LabMessage {
  const id = newId('M');
  run('INSERT INTO messages (id, investigation_id, from_id, to_id, body, created_at) VALUES (?,?,?,?,?,?)', id, m.investigationId, m.from, m.to, m.body, now());
  publish({ type: 'state', investigationId: m.investigationId, entity: 'message' });
  return toMessage(get('SELECT * FROM messages WHERE id = ?', id)!);
}
export const listMessages = (investigationId: string) => all('SELECT * FROM messages WHERE investigation_id = ? ORDER BY created_at', investigationId).map(toMessage);
/** Messages addressed to this agent (directly or to "all") that it has not yet received. Never its own. */
export const pendingMessagesFor = (investigationId: string, agentId: string) =>
  all(`SELECT m.* FROM messages m WHERE m.investigation_id = ? AND (m.to_id = ? OR m.to_id = 'all') AND m.from_id != ?
       AND NOT EXISTS (SELECT 1 FROM message_deliveries d WHERE d.message_id = m.id AND d.agent_id = ?) ORDER BY m.created_at`,
  investigationId, agentId, agentId, agentId).map(toMessage);
export function markDelivered(messageIds: string[], agentId: string, taskId: string | null, investigationId: string) {
  for (const id of messageIds) run('INSERT OR IGNORE INTO message_deliveries (message_id, agent_id, task_id, delivered_at) VALUES (?,?,?,?)', id, agentId, taskId, now());
  if (messageIds.length) publish({ type: 'state', investigationId, entity: 'message' });
}
export const countMessagesFrom = (investigationId: string) =>
  Object.fromEntries(all('SELECT from_id, COUNT(*) n FROM messages WHERE investigation_id = ? GROUP BY from_id', investigationId).map(r => [r.from_id, r.n])) as Record<string, number>;

// ---------- shared lab knowledge ----------
const toKnowledge = (r: Row): KnowledgeEntry => ({
  id: r.id, projectId: r.project_id, investigationId: r.investigation_id, author: r.author, category: r.category,
  title: r.title, content: r.content, createdAt: r.created_at,
});
export function insertKnowledge(k: { projectId: string; investigationId: string | null; author: string; category: KnowledgeCategory; title: string; content: string }): KnowledgeEntry {
  const id = newId('K');
  run('INSERT INTO knowledge (id, project_id, investigation_id, author, category, title, content, created_at) VALUES (?,?,?,?,?,?,?,?)',
    id, k.projectId, k.investigationId, k.author, k.category, k.title, k.content, now());
  indexMemory('knowledge', id, k.projectId, k.investigationId, `${k.category}: ${k.title}`, k.content);
  if (k.investigationId) publish({ type: 'state', investigationId: k.investigationId, entity: 'knowledge' });
  return toKnowledge(get('SELECT * FROM knowledge WHERE id = ?', id)!);
}
export const getKnowledge = (id: string) => { const r = get('SELECT * FROM knowledge WHERE id = ?', id); return r ? toKnowledge(r) : undefined; };
export const listKnowledge = (projectId: string, opts: { investigationId?: string; category?: string } = {}) =>
  all(`SELECT * FROM knowledge WHERE project_id = ?${opts.investigationId ? ' AND investigation_id = ?' : ''}${opts.category ? ' AND category = ?' : ''} ORDER BY created_at DESC`,
    ...[projectId, opts.investigationId, opts.category].filter(v => v !== undefined)).map(toKnowledge);
export function deleteKnowledge(id: string) {
  const k = getKnowledge(id);
  run('DELETE FROM knowledge WHERE id = ?', id);
  run("DELETE FROM memory_fts WHERE kind = 'knowledge' AND ref_id = ?", id);
  if (k?.investigationId) publish({ type: 'state', investigationId: k.investigationId, entity: 'knowledge' });
}
