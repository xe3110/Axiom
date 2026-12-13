// AXIOM HTTP API + Server-Sent Events. Binds to 127.0.0.1 only.
import { ROOT } from './env.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { z } from 'zod';
import * as store from './store.ts';
import { subscribe, activity } from './bus.ts';
import { searchMemory, all, run } from './db.ts';
import { detectProviders, seedAgents, instantiate, PROVIDERS } from './agents/registry.ts';
import { seedRoles } from './research/roles.ts';
import { STRATEGIES } from './research/strategies.ts';
import { guardrailStatus, updateGuardrails } from './research/guardrails.ts';
import { KNOWLEDGE_CATEGORIES, DEFAULT_GUARDRAILS, type KnowledgeCategory } from '../shared/types.ts';
import { startPlanning, approvePlan, stopInvestigation, resumeInvestigation, recoverInterrupted, resynthesize, isActive } from './research/workflow.ts';
import { buildGraph } from './research/graph.ts';
import { saveAttachment } from './attachments.ts';
import { searchLiterature, LIT_PROVIDERS, type LitProvider } from './literature/index.ts';
import { redact } from './security.ts';
import { clearRest, envDefaultPlan, labPlan, restingProviders, setLabPlan } from './agents/quota.ts';
import { Swarm, type SwarmEvent } from './swarm.ts';
import { checkKey, keyNameFor, setAgentKey, type KeyName } from './agents/keys.ts';
import type { LiveEvent, ProviderId, StrategyId } from '../shared/types.ts';
import './research/agentLoop.ts'; // registers runtime hooks

const PORT = Number(process.env.AXIOM_PORT ?? 4317);
const HOST = '127.0.0.1';
const DIST = resolve(ROOT, 'dist');

type Handler = (req: IncomingMessage, res: ServerResponse, params: Record<string, string>, url: URL) => Promise<unknown> | unknown;
const routes: { method: string; re: RegExp; keys: string[]; h: Handler }[] = [];
function route(method: string, path: string, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, h });
}

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const notFound = (what: string) => new HttpError(404, `${what} not found`);

async function body<T = any>(req: IncomingMessage, schema?: z.ZodType<T>, limit = 2_000_000): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  const data = raw ? JSON.parse(raw) : {};
  if (!schema) return data;
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, z.prettifyError(r.error));
  return r.data;
}
async function rawBody(req: IncomingMessage, limit = 40 * 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new HttpError(413, 'File too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}

// ---------------- providers / agents / roles ----------------
route('GET', '/api/health', () => ({ ok: true, version: '0.1.0', time: new Date().toISOString() }));
route('GET', '/api/providers', async (_q, _s, _p, url) => {
  const rest = new Map(restingProviders().map(r => [r.provider, r]));
  return (await detectProviders(url.searchParams.has('refresh'))).map(p => ({ ...p, resting: rest.has(p.id) ? { until: rest.get(p.id)!.until, reason: rest.get(p.id)!.reason } : null }));
});
// Free loop: which providers are resting after using up their quota, and whether billed logins are refused.
route('GET', '/api/quota', () => ({ plan: labPlan(), resting: restingProviders() }));
// Lab-wide plan. Each agent can override it (agent.plan = 'free' | 'paid'; 'inherit' follows this).
route('GET', '/api/plan', () => ({ plan: labPlan(), envDefault: envDefaultPlan() }));
route('PUT', '/api/plan', async req => {
  const { plan } = await body(req, z.object({ plan: z.enum(['free', 'paid']) }));
  setLabPlan(plan);
  activity('plan.changed', plan === 'paid'
    ? 'Lab plan set to Paid: agents may use API keys and are billed per use by their provider'
    : 'Lab plan set to Free: only existing logins, free tiers and local models; billed logins are refused', {});
  return { plan: labPlan(), envDefault: envDefaultPlan() };
});
route('DELETE', '/api/quota/:provider', (_q, _s, p) => {
  if (!(p.provider in PROVIDERS)) throw notFound('Provider');
  clearRest(p.provider as ProviderId);
  activity('provider.rest_cleared', `${p.provider}: quota rest cleared by the lead; AXIOM will call it again`, {});
  return { ok: true };
});
route('GET', '/api/strategies', () => STRATEGIES.map(s => ({ id: s.id, name: s.name, description: s.description, reviewRounds: s.reviewRounds })));
route('GET', '/api/literature/providers', () => LIT_PROVIDERS);

const agentFields = {
  name: z.string().min(1).max(60),
  provider: z.enum(Object.keys(PROVIDERS) as [ProviderId, ...ProviderId[]]), model: z.string().max(100).nullable(),
  defaultRole: z.string().nullable(), enabled: z.boolean(), timeoutSec: z.number().int().min(30).max(3600),
  maxSteps: z.number().int().min(2).max(20), maxConcurrent: z.number().int().min(1).max(4),
  effort: z.string().max(20).nullable(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  plan: z.enum(['inherit', 'free', 'paid']),
};
const agentSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, 'lowercase letters, digits and dashes'),
  name: agentFields.name, provider: agentFields.provider, model: agentFields.model.optional(), defaultRole: agentFields.defaultRole.optional(),
  enabled: agentFields.enabled.default(true), timeoutSec: agentFields.timeoutSec.default(420), maxSteps: agentFields.maxSteps.default(8),
  maxConcurrent: agentFields.maxConcurrent.default(1), effort: agentFields.effort.optional(), color: agentFields.color.default('#7c8cff'),
  plan: agentFields.plan.default('inherit'),
});
// Updates change only the fields sent: no defaults here, or a partial update would reset the others.
const agentUpdateSchema = z.object(agentFields).partial();

route('GET', '/api/agents', () => store.listAgents());
route('POST', '/api/agents', async req => {
  const a = await body(req, agentSchema);
  if (store.getAgent(a.id)) throw new HttpError(409, 'Agent id already exists');
  return store.upsertAgent(a);
});
route('PUT', '/api/agents/:id', async (req, _s, p) => {
  const cur = store.getAgent(p.id) ?? (() => { throw notFound('Agent'); })();
  const a = await body(req, agentUpdateSchema);
  return store.upsertAgent({ ...cur, ...a, id: cur.id });
});
route('DELETE', '/api/agents/:id', (_q, _s, p) => { store.deleteAgent(p.id); return { ok: true }; });
route('POST', '/api/agents/:id/test', async (_q, _s, p) => {
  const { config, agent } = instantiate(p.id);
  const started = Date.now();
  try {
    const r = await agent.execute({ taskId: `test-${p.id}-${Date.now()}`, system: 'You are being health-checked. Follow the instruction exactly.', prompt: 'Reply with exactly: AXIOM_READY' }, { signal: AbortSignal.timeout(config.timeoutSec * 1000), timeoutMs: config.timeoutSec * 1000 });
    store.recordUsage(config.id, null, null, r.usage);
    const ok = r.text.includes('AXIOM_READY');
    activity('agent.test', `${config.name} health check ${ok ? 'passed' : 'returned unexpected output'}`, {});
    return { ok, reply: redact(r.text).slice(0, 500), ms: Date.now() - started, usage: r.usage, sessionId: r.sessionId };
  } catch (e: any) {
    activity('agent.test', `${config.name} health check failed: ${String(e.message).slice(0, 200)}`, {});
    return { ok: false, error: redact(String(e.message)).slice(0, 800), code: e.code, ms: Date.now() - started };
  }
});

// ---------------- developer API: run agents in parallel ----------------
// POST /api/run — send prompts to several registered agents at once (no MCP; plain JSON over HTTP).
// mode "all": every task, answers in task order. "race": first successful answer wins, others cancelled.
// stream: true returns NDJSON (one SwarmEvent per line) instead of one JSON body.
const runSchema = z.object({
  tasks: z.array(z.object({
    id: z.string().max(80).optional(),
    agent: z.string().min(1).max(80),
    prompt: z.string().min(1).max(200_000),
    system: z.string().max(50_000).optional(),
    sessionId: z.string().max(200).nullable().optional(),
  })).min(1).max(50).optional(),
  /** Shorthand: the same prompt to each of these agents ("all" = every enabled agent). */
  prompt: z.string().min(1).max(200_000).optional(),
  agents: z.union([z.literal('all'), z.array(z.string().min(1).max(80)).min(1).max(50)]).optional(),
  system: z.string().max(50_000).optional(),
  mode: z.enum(['all', 'race']).default('all'),
  fallback: z.boolean().default(true),
  stream: z.boolean().default(false),
  /** Plan for this request only. 'paid' lets the agents use API keys (from `keys` or .env) and bills per use. Default: each agent's own plan. */
  plan: z.enum(['free', 'paid']).optional(),
  /** API keys for this request only (memory, never stored): { anthropic, openai, gemini }. Needs plan: 'paid'. */
  keys: z.object({ anthropic: z.string().max(400).optional(), openai: z.string().max(400).optional(), gemini: z.string().max(400).optional() }).strict().optional(),
}).refine(b => !!b.tasks !== !!b.prompt, { message: 'Send either tasks, or prompt (+ agents)' })
  .refine(b => !b.keys || !Object.values(b.keys).some(Boolean) || b.plan === 'paid', { message: "API keys are billed per token by the provider: send plan: 'paid' with them" });

let apiSwarm: Swarm | null = null;
route('POST', '/api/run', async (req, res) => {
  const b = await body(req, runSchema);
  const enabled = store.listAgents().filter(a => a.enabled);
  const tasks = b.tasks ?? (b.agents === undefined || b.agents === 'all' ? enabled.map(a => a.id) : b.agents).map(a => ({ id: a, agent: a, prompt: b.prompt!, system: b.system }));
  if (!tasks.length) throw new HttpError(400, 'No enabled agents. Add one under Agents & Roles.');
  for (const t of tasks) if (!enabled.some(a => a.id === t.agent)) throw new HttpError(400, `Unknown or disabled agent ${t.agent}. Enabled: ${enabled.map(a => a.id).join(', ')}`);
  for (const [k, v] of Object.entries(b.keys ?? {})) if (v) try { checkKey(k as KeyName, v); } catch (e: any) { throw new HttpError(400, e.message); }
  let swarm: Swarm;
  if (b.plan || b.keys) {
    // Plan or keys for this request only: a private pool, so they never touch other requests or the lab.
    swarm = new Swarm([], { concurrency: Number(process.env.AXIOM_MAX_CONCURRENCY ?? 4) });
    for (const a of enabled) {
      const config = { ...a, plan: b.plan ?? a.plan };
      const kn = keyNameFor(a.provider);
      if (kn && b.keys?.[kn] && config.plan === 'paid') setAgentKey(config, b.keys[kn]!);
      swarm.add({ config, agent: PROVIDERS[a.provider].create(config) });
    }
  } else {
    // One pool for the server, so per-agent concurrency limits hold across requests; configs refresh per request.
    apiSwarm ??= new Swarm([], { concurrency: Number(process.env.AXIOM_MAX_CONCURRENCY ?? 4) });
    for (const a of enabled) apiSwarm.add({ config: a, agent: PROVIDERS[a.provider].create(a) });
    swarm = apiSwarm;
  }
  const ctl = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ctl.abort(); });
  const opts = { fallback: b.fallback, signal: ctl.signal, onUsage: (id: string, u: { inputTokens: number; outputTokens: number; costUsd: number }) => store.recordUsage(id, null, null, u) };
  activity('api.run', `Developer API: ${tasks.length} task(s) on ${[...new Set(tasks.map(t => t.agent))].join(', ')} (${b.mode}${b.plan ? `, ${b.plan} plan` : ''}${b.keys && Object.values(b.keys).some(Boolean) ? ', with API keys' : ''})`, {});
  if (!b.stream) {
    if (b.mode === 'race') return swarm.race(tasks, opts);
    return { results: await swarm.all(tasks, opts) };
  }
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  const write = (e: SwarmEvent) => { if (!res.writableEnded) res.write(JSON.stringify(e.type === 'text' ? { ...e, delta: redact(e.delta) } : e) + '\n'); };
  if (b.mode === 'race') { const r = await swarm.race(tasks, { ...opts, onEvent: write }); write({ type: 'race', winner: r.winner?.id ?? null } as any); }
  else await swarm.all(tasks, { ...opts, onEvent: write });
  res.end();
  return undefined;
});

const roleSchema = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/), name: z.string().min(1).max(80), description: z.string().max(500), instructions: z.string().min(10).max(8000), enabled: z.boolean().default(true) });
route('GET', '/api/roles', () => store.listRoles());
route('POST', '/api/roles', async req => {
  const r = await body(req, roleSchema);
  if (store.getRole(r.id)) throw new HttpError(409, 'Role id exists');
  return store.upsertRole({ ...r, builtin: false });
});
route('PUT', '/api/roles/:id', async (req, _s, p) => {
  const cur = store.getRole(p.id) ?? (() => { throw notFound('Role'); })();
  const r = await body(req, roleSchema.partial());
  if (cur.builtin && r.enabled === false && (p.id === 'director' || p.id === 'synthesizer')) throw new HttpError(400, 'Director and Synthesizer roles are required by the workflow');
  return store.upsertRole({ ...cur, ...r, id: cur.id, builtin: cur.builtin });
});
route('DELETE', '/api/roles/:id', (_q, _s, p) => { store.deleteRole(p.id); return { ok: true }; });

// ---------------- dashboard ----------------
route('GET', '/api/dashboard', () => {
  const running = all("SELECT * FROM tasks WHERE status = 'running' ORDER BY started_at").map(store.toTask);
  const pending = all("SELECT t.* FROM tasks t JOIN investigations i ON i.id = t.investigation_id WHERE t.status = 'pending' AND i.status IN ('running','planning') ORDER BY t.created_at").map(store.toTask);
  return {
    projects: store.listProjects(),
    investigations: store.listInvestigations(),
    activeTasks: running, pendingTasks: pending,
    reports: all('SELECT d.id, d.investigation_id, d.version, d.created_at, i.question, i.project_id FROM dossiers d JOIN investigations i ON i.id = d.investigation_id ORDER BY d.created_at DESC LIMIT 10'),
    openHypotheses: all("SELECT * FROM hypotheses WHERE status IN ('proposed','open','challenged') ORDER BY updated_at DESC LIMIT 12").map(store.toHypothesis),
    events: store.listEvents({ limit: 40 }),
    usage: store.usageSummary(),
    agents: store.listAgents(),
    quota: { plan: labPlan(), resting: restingProviders() },
  };
});

// ---------------- projects ----------------
route('GET', '/api/projects', () => store.listProjects());
route('POST', '/api/projects', async req => {
  const b = await body(req, z.object({ title: z.string().min(1).max(200), description: z.string().max(5000).default('') }));
  const p = store.createProject(b.title, b.description);
  activity('project.created', `Project “${p.title}” created`, { projectId: p.id });
  return p;
});
route('GET', '/api/projects/:id', (_q, _s, p) => {
  const project = store.getProject(p.id) ?? (() => { throw notFound('Project'); })();
  return {
    project, investigations: store.listInvestigations(p.id), hypotheses: store.listHypotheses(p.id), notebook: store.listNotebook(p.id),
    sources: store.listSources(p.id), attachments: store.listAttachments(p.id), findings: store.listProjectFindings(p.id).slice(0, 100),
  };
});
route('PUT', '/api/projects/:id', async (req, _s, p) => store.updateProject(p.id, await body(req, z.object({ title: z.string().min(1).max(200).optional(), description: z.string().max(5000).optional() }))));
route('DELETE', '/api/projects/:id', (_q, _s, p) => {
  if (store.listInvestigations(p.id).some(i => isActive(i.id))) throw new HttpError(409, 'Stop running investigations first');
  store.deleteProject(p.id);
  return { ok: true };
});
route('GET', '/api/projects/:id/search', (_q, _s, p, url) => searchMemory(p.id, url.searchParams.get('q') ?? '', { limit: 25 }));

route('POST', '/api/projects/:id/attachments', async (req, _s, p, url) => {
  if (!store.getProject(p.id)) throw notFound('Project');
  const filename = url.searchParams.get('filename') ?? 'upload';
  const inv = url.searchParams.get('investigationId');
  return saveAttachment(p.id, inv || null, filename, String(req.headers['content-type'] ?? 'application/octet-stream'), await rawBody(req));
});
route('GET', '/api/attachments/:id/text', (_q, _s, p) => {
  const a = store.getAttachmentRow(p.id) ?? (() => { throw notFound('Attachment'); })();
  return { id: a.id, filename: a.filename, text: a.text ?? null };
});

// notebook
const noteSchema = z.object({
  kind: z.enum(['idea', 'observation', 'hypothesis', 'paper', 'annotation', 'finding', 'question', 'experiment']), title: z.string().min(1).max(300),
  body: z.string().max(50000).default(''), investigationId: z.string().nullable().optional(),
  links: z.array(z.object({ type: z.enum(['finding', 'source', 'hypothesis', 'investigation']), id: z.string() })).max(50).default([]),
});
route('GET', '/api/projects/:id/notebook', (_q, _s, p) => store.listNotebook(p.id));
route('POST', '/api/projects/:id/notebook', async (req, _s, p) => {
  if (!store.getProject(p.id)) throw notFound('Project');
  const n = await body(req, noteSchema);
  return store.saveNote({ ...n, projectId: p.id, author: 'user' });
});
route('PUT', '/api/notebook/:id', async (req, _s, p) => {
  const cur = store.getNote(p.id) ?? (() => { throw notFound('Note'); })();
  const n = await body(req, noteSchema.partial());
  return store.saveNote({ ...cur, ...n, id: cur.id, projectId: cur.projectId });
});
route('DELETE', '/api/notebook/:id', (_q, _s, p) => { store.deleteNote(p.id); return { ok: true }; });

// user-driven literature search (adds sources to the project)
route('POST', '/api/projects/:id/literature', async (req, _s, p) => {
  if (!store.getProject(p.id)) throw notFound('Project');
  const b = await body(req, z.object({ query: z.string().min(2).max(300), providers: z.array(z.enum(LIT_PROVIDERS as [LitProvider, ...LitProvider[]])).optional(), limit: z.number().int().min(1).max(10).default(5) }));
  const r = await searchLiterature(b.query, b.providers, { limit: b.limit });
  return { sources: r.records.map(x => store.saveSource(p.id, x)), errors: r.errors };
});

// ---------------- investigations ----------------
const newInvestigation = z.object({
  question: z.string().min(10).max(5000), kind: z.enum(['question', 'idea', 'hypothesis', 'problem', 'mechanism', 'thread']).default('question'),
  strategy: z.enum(STRATEGIES.map(s => s.id) as [StrategyId, ...StrategyId[]]).default('independent'),
  agentIds: z.array(z.string()).min(1).max(8), directorAgentId: z.string(), synthesizerAgentId: z.string(),
  reviewRounds: z.number().int().min(1).max(3).optional(), autoPlan: z.boolean().default(true),
});
route('POST', '/api/projects/:id/investigations', async (req, _s, p) => {
  if (!store.getProject(p.id)) throw notFound('Project');
  const b = await body(req, newInvestigation);
  for (const id of new Set([...b.agentIds, b.directorAgentId, b.synthesizerAgentId])) {
    const a = store.getAgent(id);
    if (!a) throw new HttpError(400, `Unknown agent ${id}`);
    if (!a.enabled) throw new HttpError(400, `Agent ${id} is disabled`);
  }
  const strategy = STRATEGIES.find(s => s.id === b.strategy)!;
  const inv = store.createInvestigation({
    projectId: p.id, question: b.question, kind: b.kind, strategy: b.strategy,
    config: { agentIds: b.agentIds, directorAgentId: b.directorAgentId, synthesizerAgentId: b.synthesizerAgentId, reviewRounds: b.reviewRounds ?? strategy.reviewRounds },
  });
  activity('investigation.created', `New investigation: ${b.question.slice(0, 160)}`, { investigationId: inv.id, projectId: p.id });
  if (b.autoPlan) startPlanning(inv.id);
  return inv;
});

function invOr404(id: string) { return store.getInvestigation(id) ?? (() => { throw notFound('Investigation'); })(); }

route('GET', '/api/investigations/:id', (_q, _s, p) => {
  const inv = invOr404(p.id);
  return {
    investigation: inv, active: isActive(inv.id), project: store.getProject(inv.projectId),
    tasks: store.listTasks(inv.id), findings: store.listFindings(inv.id), critiques: store.listCritiques(inv.id),
    hypotheses: store.listHypotheses(inv.projectId, inv.id), sources: store.listInvestigationSources(inv.id),
    dossiers: store.listDossiers(inv.id), notes: store.listNotebook(inv.projectId).filter(n => n.investigationId === inv.id),
    attachments: store.listAttachments(inv.projectId, inv.id), usage: store.usageSummary(inv.id),
    agents: store.listAgents(), messages: store.listMessages(inv.id), knowledge: store.listKnowledge(inv.projectId),
    guardrails: guardrailStatus(inv.id), plan: labPlan(),
  };
});
route('GET', '/api/investigations/:id/events', (_q, _s, p) => store.listEvents({ investigationId: p.id, limit: 400 }));
route('GET', '/api/investigations/:id/traces', (_q, _s, p) => store.listTraces(p.id));
route('GET', '/api/investigations/:id/graph', (_q, _s, p) => buildGraph(p.id));
route('GET', '/api/tasks/:id/turns', (_q, _s, p) => store.listTurns(p.id));

route('POST', '/api/investigations/:id/plan', (_q, _s, p) => {
  const inv = invOr404(p.id);
  if (isActive(inv.id)) throw new HttpError(409, 'Busy');
  if (inv.stage !== 'planning') throw new HttpError(409, 'Plan already approved');
  // (Re)generate: discard previous planning tasks and plan.
  run("DELETE FROM tasks WHERE investigation_id = ? AND stage = 'planning'", inv.id);
  if (inv.plan) store.updateInvestigation(inv.id, { plan: null });
  startPlanning(inv.id);
  return { ok: true };
});
const planSchema = z.object({
  summary: z.string().max(8000), domains: z.array(z.string()), subproblems: z.array(z.string()), requiredEvidence: z.array(z.string()),
  expectedOutputs: z.array(z.string()), synthesizerAgentId: z.string(),
  tasks: z.array(z.object({ title: z.string().min(1).max(300), instructions: z.string().min(1).max(8000), roleId: z.string(), agentId: z.string(), subproblem: z.string().optional() })).min(1).max(12),
  reviewPairs: z.array(z.object({ reviewerAgentId: z.string(), targetAgentId: z.string() })).optional(),
});
route('PUT', '/api/investigations/:id/plan', async (req, _s, p) => {
  const inv = invOr404(p.id);
  if (inv.stage !== 'planning') throw new HttpError(409, 'Plan already approved');
  return store.updateInvestigation(inv.id, { plan: await body(req, planSchema), status: 'awaiting_approval' });
});
route('POST', '/api/investigations/:id/approve', async (req, _s, p) => {
  invOr404(p.id);
  const b = await body(req, z.object({ plan: planSchema.optional() }));
  approvePlan(p.id, b.plan);
  return { ok: true };
});
route('POST', '/api/investigations/:id/stop', (_q, _s, p) => ({ ok: stopInvestigation(p.id) }));
route('POST', '/api/investigations/:id/resume', (_q, _s, p) => { resumeInvestigation(p.id); return { ok: true }; });
route('POST', '/api/investigations/:id/resynthesize', (_q, _s, p) => { resynthesize(p.id); return { ok: true }; });
route('GET', '/api/investigations/:id/dossier.md', (_q, res, p) => {
  const d = store.listDossiers(p.id)[0] ?? (() => { throw notFound('Dossier'); })();
  res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="axiom-dossier-${p.id}.md"` });
  res.end(d.markdown);
  return undefined;
});

// ---------------- lab coordination: messages, knowledge, guardrails, export ----------------
route('GET', '/api/investigations/:id/messages', (_q, _s, p) => store.listMessages(invOr404(p.id).id));
route('POST', '/api/investigations/:id/messages', async (req, _s, p) => {
  const inv = invOr404(p.id);
  const b = await body(req, z.object({ to: z.string().min(1).max(80).default('all'), body: z.string().trim().min(1).max(4000) }));
  if (b.to !== 'all' && !inv.config.agentIds.includes(b.to)) throw new HttpError(400, `Unknown recipient ${b.to}; use "all" or one of ${inv.config.agentIds.join(', ')}`);
  const m = store.insertMessage({ investigationId: inv.id, from: 'lead', to: b.to, body: b.body });
  activity('message.sent', `lead → ${b.to}: ${b.body.slice(0, 160)}`, { investigationId: inv.id, projectId: inv.projectId, data: { messageId: m.id, from: 'lead', to: b.to } });
  return m;
});

const knowledgeSchema = z.object({
  category: z.enum(KNOWLEDGE_CATEGORIES as unknown as [KnowledgeCategory, ...KnowledgeCategory[]]),
  title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(6000),
});
route('GET', '/api/projects/:id/knowledge', (_q, _s, p, url) => store.listKnowledge(p.id, { category: url.searchParams.get('category') ?? undefined }));
route('GET', '/api/investigations/:id/knowledge', (_q, _s, p) => { const inv = invOr404(p.id); return store.listKnowledge(inv.projectId); });
route('POST', '/api/investigations/:id/knowledge', async (req, _s, p) => {
  const inv = invOr404(p.id);
  const k = store.insertKnowledge({ projectId: inv.projectId, investigationId: inv.id, author: 'lead', ...(await body(req, knowledgeSchema)) });
  activity('knowledge.stored', `lead stored ${k.category}: ${k.title.slice(0, 120)}`, { investigationId: inv.id, projectId: inv.projectId });
  return k;
});
route('DELETE', '/api/knowledge/:id', (_q, _s, p) => { if (!store.getKnowledge(p.id)) throw notFound('Knowledge entry'); store.deleteKnowledge(p.id); return { ok: true }; });

route('GET', '/api/investigations/:id/guardrails', (_q, _s, p) => guardrailStatus(invOr404(p.id).id));
route('PUT', '/api/investigations/:id/guardrails', async (req, _s, p) => {
  invOr404(p.id);
  const shape = Object.fromEntries(Object.keys(DEFAULT_GUARDRAILS).map(k => [k, z.number().min(0).max(1_000_000).optional()]));
  return updateGuardrails(p.id, await body(req, z.object(shape).strict()) as any);
});

/** Full JSON transcript of an investigation: plan, tasks with every turn, research state, messages, traces. */
route('GET', '/api/investigations/:id/export', (_q, res, p) => {
  const inv = invOr404(p.id);
  const tasks = store.listTasks(inv.id).map(t => ({ ...t, turns: store.listTurns(t.id) }));
  const out = {
    exportedAt: new Date().toISOString(), axiomVersion: '0.1.0', investigation: inv, project: store.getProject(inv.projectId),
    tasks, findings: store.listFindings(inv.id), critiques: store.listCritiques(inv.id), hypotheses: store.listHypotheses(inv.projectId, inv.id),
    sources: store.listInvestigationSources(inv.id), dossiers: store.listDossiers(inv.id), messages: store.listMessages(inv.id),
    knowledge: store.listKnowledge(inv.projectId, { investigationId: inv.id }), usage: store.usageSummary(inv.id),
    guardrails: guardrailStatus(inv.id), events: store.listEvents({ investigationId: inv.id, limit: 5000 }), traces: store.listTraces(inv.id, 10000),
  };
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="axiom-${inv.id}.json"` });
  res.end(JSON.stringify(out, null, 2));
  return undefined;
});

// ---------------- SSE ----------------
function sse(req: IncomingMessage, res: ServerResponse, url: URL) {
  const inv = url.searchParams.get('investigationId');
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write('retry: 2000\n\n');
  const send = (e: LiveEvent) => {
    if (inv) {
      const id = 'investigationId' in e ? e.investigationId : e.type === 'investigation' ? e.investigation.id : e.type === 'activity' ? e.event.investigationId : null;
      if (id !== inv) return;
    } else if (e.type === 'agent.delta') return; // dashboards don't need token streams
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  const unsub = subscribe(send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { unsub(); clearInterval(ping); });
}

// ---------------- static (production build) ----------------
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
function serveStatic(res: ServerResponse, pathname: string) {
  if (!existsSync(DIST)) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('UI not built. Run `npm run dev` (development) or `npm run build`.'); return; }
  let file = resolve(DIST, '.' + decodeURIComponent(pathname));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable' });
  res.end(readFileSync(file));
}

// ---------------- server ----------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  try {
    if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
    // Local-only API: reject cross-origin browser requests (DNS-rebinding / CSRF protection).
    const host = String(req.headers.host ?? '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, 'Forbidden host');
    if (req.method !== 'GET' && req.headers['x-axiom'] !== '1') throw new HttpError(403, 'Missing X-Axiom header');
    if (url.pathname === '/api/events') return sse(req, res, url);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const out = await r.h(req, res, params, url);
      if (res.headersSent) return;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out ?? null));
      return;
    }
    throw new HttpError(404, `No route ${req.method} ${url.pathname}`);
  } catch (e: any) {
    const status = e instanceof HttpError ? e.status : e instanceof SyntaxError ? 400 : 500;
    if (status === 500) console.error('[axiom]', e);
    if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: redact(String(e.message ?? e)) }));
  }
});

seedRoles();
recoverInterrupted();
await seedAgents();
server.listen(PORT, HOST, () => {
  console.log(`\n  AXIOM research runtime listening on http://${HOST}:${PORT}`);
  console.log(`  agents: ${store.listAgents().map(a => `${a.id}(${a.provider}${a.enabled ? '' : ', disabled'})`).join(', ') || 'none'}\n`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { server.close(); process.exit(0); });
