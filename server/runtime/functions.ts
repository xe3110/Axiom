// The AXIOM research runtime: the typed functions agents (and the orchestrator) call.
// Agents reach these only through Code Mode programs executed in the sandbox; the
// orchestrator calls them directly through runtime.call(). One contract, one trace.
import { z } from 'zod';
import type { Classification, ResearchPlan } from '../../shared/types.ts';
import { CLASSIFICATIONS, KNOWLEDGE_CATEGORIES, type KnowledgeCategory } from '../../shared/types.ts';
import { limitsFor } from '../research/guardrails.ts';
import * as store from '../store.ts';
import { searchMemory } from '../db.ts';
import { activity } from '../bus.ts';
import { searchLiterature, verifyReference, resolveDoi, excerptAppearsIn, LIT_PROVIDERS, type LitProvider } from '../literature/index.ts';
import { RuntimeError, type CallContext, type RuntimeFunction } from './types.ts';
import { taskContext, visibleFindingsFor, isFindingVisible, isKnowledgeVisible } from '../research/context.ts';
import { renderDossier, DOSSIER_SECTIONS } from '../research/dossier.ts';

/** Orchestrator-provided capabilities, injected to avoid import cycles. */
export const hooks: {
  askAgent?: (fromAgentId: string, agentId: string, question: string, investigationId: string, signal: AbortSignal) => Promise<string>;
} = {};

const str = (max = 4000) => z.string().trim().min(1).max(max);
const strList = (max = 30) => z.array(z.string().trim().min(1).max(2000)).max(max).default([]);
const classification = z.enum(CLASSIFICATIONS as [Classification, ...Classification[]]);

const evidenceItem = z.object({
  sourceId: z.string().regex(/^S-[0-9a-f]{10}$/, 'sourceId must be an AXIOM source id like "S-0123456789" returned by searchLiterature/retrieveEvidence/verifyCitation'),
  stance: z.enum(['supports', 'contradicts', 'context']),
  excerpt: z.string().max(1500).default(''),
});

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === null) throw new RuntimeError('NOT_FOUND', `${what} not found`);
  return v;
}
function inv(ctx: CallContext) {
  return need(ctx.principal.investigationId ? store.getInvestigation(ctx.principal.investigationId) : undefined, 'Investigation');
}
function agentId(ctx: CallContext) {
  return ctx.principal.agentId ?? `${ctx.principal.kind}`;
}

function sourceSummary(s: ReturnType<typeof store.getSource> & {}, abstractChars = 900) {
  return {
    sourceId: s.id, title: s.title, authors: s.authors.slice(0, 6).concat(s.authors.length > 6 ? ['et al.'] : []), year: s.year,
    doi: s.doi, venue: s.venue, kind: s.kind, provider: s.provider, verified: s.verified,
    abstract: s.abstract ? (s.abstract.length > abstractChars ? s.abstract.slice(0, abstractChars) + '…' : s.abstract) : null,
  };
}

/** Validates evidence links against stored sources and checks excerpts against abstracts. */
function checkEvidence(projectId: string, evidence: z.infer<typeof evidenceItem>[]) {
  return evidence.map(e => {
    const s = store.getSource(e.sourceId);
    if (!s || s.projectId !== projectId) throw new RuntimeError('NOT_FOUND', `Unknown sourceId ${e.sourceId}. Only cite sources returned by searchLiterature, retrieveEvidence or verifyCitation.`);
    return { ...e, excerptVerified: excerptAppearsIn(e.excerpt, s.abstract) };
  });
}

/** Never let speculation be labelled as established: strong labels require verified supporting sources. */
function enforceClassification(c: Classification, evidence: { sourceId: string; stance: string }[]) {
  if (c !== 'established' && c !== 'supported') return;
  const verifiedSupport = evidence.filter(e => e.stance === 'supports' && store.getSource(e.sourceId)?.verified);
  const need = c === 'established' ? 2 : 1;
  if (verifiedSupport.length < need) {
    throw new RuntimeError('PRECONDITION', `classification "${c}" requires at least ${need} supporting evidence item(s) from verified sources; found ${verifiedSupport.length}. Add evidence or use "plausible"/"speculative".`);
  }
}

const findingView = (f: NonNullable<ReturnType<typeof store.getFinding>>) => ({
  findingId: f.id, agentId: f.agentId, version: f.version, claim: f.claim, explanation: f.explanation,
  classification: f.classification, confidence: f.confidence, assumptions: f.assumptions, limitations: f.limitations,
  contradictions: f.contradictions, evidence: f.evidence, changeType: f.changeType, revisionRationale: f.revisionRationale, status: f.status,
});

/** Active findings by this agent that received critiques in this round and have not been revised in this task. */
function unaddressedFindings(investigationId: string, agentIdV: string, round: number, revisedIds: string[]) {
  const revisedRoots = new Set(revisedIds.map(id => store.getFinding(id)?.rootId));
  const crit = store.listCritiques(investigationId).filter(c => c.round === round);
  const critRoots = new Set(crit.map(c => store.getFinding(c.findingId)?.rootId));
  return store.listFindings(investigationId, { activeOnly: true, agentId: agentIdV })
    .filter(f => critRoots.has(f.rootId) && !revisedRoots.has(f.rootId) && !revisedIds.includes(f.id))
    .map(f => f.id);
}

/** Declares a runtime function; the handler's input type is inferred from its zod schema. */
function fn<S extends z.ZodType>(f: Omit<RuntimeFunction<z.output<S>>, 'input'> & { input: S }): RuntimeFunction {
  return f as unknown as RuntimeFunction;
}

export const FUNCTIONS: RuntimeFunction[] = [
  fn({
    name: 'readResearchContext',
    description: 'Returns the research question, plan, your current task, and the context selected for this task (attachments, prior research, and — outside the independent stage — other agents\' findings and critiques).',
    signature: 'readResearchContext(): Promise<ResearchContext>',
    input: z.object({}).default({}),
    access: {},
    handler: ctx => taskContext(need(ctx.principal.taskId, 'Task')),
  }),
  fn({
    name: 'getResearchStatus',
    description: 'Stage, status and task progress of the investigation.',
    signature: 'getResearchStatus(): Promise<{ stage: string; status: string; tasks: { id: string; stage: string; role: string; agentId: string; status: string; title: string }[] }>',
    input: z.object({}).default({}),
    access: {},
    handler: ctx => {
      const i = inv(ctx);
      return {
        stage: i.stage, status: i.status, strategy: i.strategy,
        tasks: store.listTasks(i.id).map(t => ({ id: t.id, stage: t.stage, role: t.roleId, agentId: t.agentId, status: t.status, title: t.title })),
      };
    },
  }),
  fn({
    name: 'searchLiterature',
    description: `Searches real scholarly registries (${LIT_PROVIDERS.join(', ')}) and stores results as citable sources. Default providers: openalex, europepmc, arxiv. Returns sourceIds you can cite.`,
    signature: 'searchLiterature(args: { query: string; providers?: ("openalex"|"europepmc"|"pubmed"|"arxiv"|"crossref"|"semanticscholar")[]; limit?: number /*1-10 per provider*/; yearFrom?: number; yearTo?: number }): Promise<{ results: SourceSummary[]; errors: { provider: string; error: string }[] }>',
    input: z.object({
      query: str(300), providers: z.array(z.enum(LIT_PROVIDERS as [LitProvider, ...LitProvider[]])).max(6).optional(),
      limit: z.number().int().min(1).max(10).default(5), yearFrom: z.number().int().optional(), yearTo: z.number().int().optional(),
    }),
    access: {},
    handler: async (ctx, a) => {
      const i = inv(ctx);
      const res = await searchLiterature(a.query, a.providers, { limit: a.limit, yearFrom: a.yearFrom, yearTo: a.yearTo });
      const results = res.records.map(r => { const s = store.saveSource(i.projectId, r); store.linkInvestigationSource(i.id, s.id, ctx.principal.agentId ?? null); return sourceSummary(s, 600); });
      activity('literature.search', `${agentId(ctx)} searched “${a.query}” → ${results.length} sources`, { investigationId: i.id, projectId: i.projectId });
      store.touchProject(i.projectId);
      return { results, errors: res.errors };
    },
  }),
  fn({
    name: 'retrieveEvidence',
    description: 'Retrieves the full stored record (incl. full abstract) of a source by sourceId, or resolves a DOI through Crossref/OpenAlex and stores it.',
    signature: 'retrieveEvidence(args: { sourceId?: string; doi?: string }): Promise<SourceSummary & { abstract: string | null; url: string | null; verificationNote: string }>',
    input: z.object({ sourceId: z.string().optional(), doi: z.string().max(300).optional() }).refine(a => a.sourceId || a.doi, 'Provide sourceId or doi'),
    access: {},
    handler: async (ctx, a) => {
      const i = inv(ctx);
      let s = a.sourceId ? store.getSource(a.sourceId) : undefined;
      if (a.sourceId && (!s || s.projectId !== i.projectId)) throw new RuntimeError('NOT_FOUND', `Source ${a.sourceId} not found`);
      if (!s && a.doi) {
        const rec = await resolveDoi(a.doi);
        if (!rec) throw new RuntimeError('NOT_FOUND', `DOI ${a.doi} does not resolve in Crossref or OpenAlex`);
        s = store.saveSource(i.projectId, rec);
      }
      store.linkInvestigationSource(i.id, s!.id, ctx.principal.agentId ?? null);
      return { ...sourceSummary(s!, 6000), url: s!.url, verificationNote: s!.verificationNote };
    },
  }),
  fn({
    name: 'verifyCitation',
    description: 'Checks a reference you recall from memory (title, optional DOI/year) against Crossref/OpenAlex. Stores it as a source either way; unverified references are clearly labelled UNVERIFIED and cannot support "established"/"supported" claims.',
    signature: 'verifyCitation(args: { title: string; doi?: string; year?: number; authors?: string[] }): Promise<{ sourceId: string; verified: boolean; note: string; registryTitle?: string }>',
    input: z.object({ title: str(500), doi: z.string().max(300).optional(), year: z.number().int().optional(), authors: z.array(z.string()).max(20).optional() }),
    access: {},
    handler: async (ctx, a) => {
      const i = inv(ctx);
      const v = await verifyReference(a);
      if (v.verified && v.record) {
        const s = store.saveSource(i.projectId, { ...v.record, verificationNote: v.note });
        store.linkInvestigationSource(i.id, s.id, ctx.principal.agentId ?? null);
        return { sourceId: s.id, verified: true, note: v.note, registryTitle: s.title };
      }
      const s = store.saveSource(i.projectId, {
        kind: 'other', title: a.title, authors: a.authors ?? [], year: a.year ?? null, doi: null, url: a.doi ? `https://doi.org/${a.doi}` : null,
        venue: null, abstract: null, provider: 'model-recalled', externalId: `recall:${a.title.toLowerCase().slice(0, 120)}`,
        verified: false, verificationNote: `UNVERIFIED: ${v.note}`,
      });
      store.linkInvestigationSource(i.id, s.id, ctx.principal.agentId ?? null);
      activity('citation.unverified', `${agentId(ctx)} cited an unverifiable reference: “${a.title}”`, { investigationId: i.id, projectId: i.projectId });
      return { sourceId: s.id, verified: false, note: v.note, registryTitle: v.record?.title };
    },
  }),
  fn({
    name: 'searchMemory',
    description: 'Full-text search over this project\'s research memory: previous investigations\' findings, hypotheses, notebook entries, sources and attachments. During independent investigation, other agents\' work on the current question is excluded.',
    signature: 'searchMemory(args: { query: string; limit?: number }): Promise<{ kind: string; refId: string; title: string; snippet: string }[]>',
    input: z.object({ query: str(300), limit: z.number().int().min(1).max(20).default(8) }),
    access: {},
    handler: (ctx, a) => {
      const i = inv(ctx);
      const independent = ctx.principal.kind === 'agent' && (ctx.principal.stage === 'investigation' || ctx.principal.stage === 'planning');
      const hits = searchMemory(i.projectId, a.query, { limit: a.limit * 2 });
      return hits
        .filter(h => !(independent && h.investigationId === i.id && (h.kind === 'finding' || h.kind === 'critique' || h.kind === 'hypothesis')))
        .filter(h => h.kind !== 'knowledge' || (() => { const k = store.getKnowledge(h.refId); return !!k && isKnowledgeVisible(ctx.principal, k); })())
        .slice(0, a.limit)
        .map(h => ({ kind: h.kind, refId: h.refId, title: h.title, snippet: h.snippet, fromCurrentInvestigation: h.investigationId === i.id }));
    },
  }),
  fn({
    name: 'publishFinding',
    description: 'Publishes one finding to the shared research state. Cite only AXIOM sourceIds. Excerpts are checked against the stored abstract. "established" needs ≥2 and "supported" ≥1 verified supporting sources. Findings with no evidence are recorded as model reasoning, not as sourced claims.',
    signature: `publishFinding(args: {
  claim: string;              // one precise, falsifiable statement
  explanation: string;        // reasoning / mechanism, citing [S-…] ids inline
  classification: "established" | "supported" | "plausible" | "speculative";
  confidence: number;         // 0..1
  evidence?: { sourceId: string; stance: "supports" | "contradicts" | "context"; excerpt?: string /* quote from the abstract */ }[];
  assumptions?: string[]; limitations?: string[]; contradictions?: string[];
}): Promise<{ findingId: string; evidence: { sourceId: string; excerptVerified: boolean }[] }>`,
    input: z.object({
      claim: str(1200), explanation: str(8000), classification, confidence: z.number().min(0).max(1),
      evidence: z.array(evidenceItem).max(25).default([]), assumptions: strList(), limitations: strList(), contradictions: strList(),
    }),
    access: { principals: ['agent', 'system'], stages: ['investigation'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      if (ctx.scratch.published.length >= 6) throw new RuntimeError('LIMIT', 'At most 6 findings per task. Consolidate.');
      const evidence = checkEvidence(i.projectId, a.evidence);
      enforceClassification(a.classification, evidence);
      const f = store.insertFinding({
        investigationId: i.id, agentId: agentId(ctx), taskId: ctx.principal.taskId ?? null, parentId: null, question: i.question,
        claim: a.claim, explanation: a.explanation, classification: a.classification, confidence: a.confidence,
        assumptions: a.assumptions, limitations: a.limitations, contradictions: a.contradictions, evidence,
        revisionRationale: null, changeType: 'original', addressedCritiqueIds: [],
      }, i.projectId);
      ctx.scratch.published.push(f.id);
      activity('finding.published', `${agentId(ctx)} published ${f.id}: ${f.claim.slice(0, 140)}`, { investigationId: i.id, projectId: i.projectId, data: { findingId: f.id } });
      return { findingId: f.id, evidence: evidence.map(e => ({ sourceId: e.sourceId, excerptVerified: e.excerptVerified })) };
    },
  }),
  fn({
    name: 'proposeHypothesis',
    description: 'Records a candidate hypothesis / causal model with proposed tests. Optionally link it to findings.',
    signature: 'proposeHypothesis(args: { statement: string; mechanism?: string; classification: "established"|"supported"|"plausible"|"speculative"; tests?: string[]; findingIds?: string[] }): Promise<{ hypothesisId: string }>',
    input: z.object({ statement: str(1500), mechanism: z.string().max(6000).default(''), classification, tests: strList(15), findingIds: z.array(z.string()).max(10).default([]) }),
    access: { stages: ['investigation', 'revision', 'synthesis'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const h = store.insertHypothesis({
        projectId: i.projectId, investigationId: i.id, statement: a.statement, mechanism: a.mechanism, classification: a.classification,
        status: 'proposed', proposedBy: agentId(ctx), tests: a.tests,
      });
      for (const fid of a.findingIds) if (store.getFinding(fid)?.investigationId === i.id) store.linkHypothesis(h.id, 'finding', fid, 'supported_by');
      activity('hypothesis.proposed', `${agentId(ctx)} proposed ${h.id}: ${a.statement.slice(0, 140)}`, { investigationId: i.id, projectId: i.projectId });
      return { hypothesisId: h.id };
    },
  }),
  fn({
    name: 'listHypotheses',
    description: 'Lists hypotheses for this investigation (outside the independent stage).',
    signature: 'listHypotheses(): Promise<{ hypothesisId: string; statement: string; status: string; classification: string; proposedBy: string }[]>',
    input: z.object({}).default({}),
    access: { stages: ['review', 'revision', 'synthesis'] },
    handler: ctx => store.listHypotheses(inv(ctx).projectId, inv(ctx).id).map(h => ({
      hypothesisId: h.id, statement: h.statement, mechanism: h.mechanism, status: h.status, classification: h.classification, proposedBy: h.proposedBy, tests: h.tests, challenges: h.challenges.length,
    })),
  }),
  fn({
    name: 'challengeHypothesis',
    description: 'Challenges a hypothesis with an argument and (ideally) contradicting sources. Suggest a new status.',
    signature: 'challengeHypothesis(args: { hypothesisId: string; argument: string; sourceIds?: string[]; proposedStatus: "challenged"|"refuted"|"supported"|"open" }): Promise<{ ok: true; status: string }>',
    input: z.object({ hypothesisId: z.string(), argument: str(4000), sourceIds: z.array(z.string()).max(10).default([]), proposedStatus: z.enum(['challenged', 'refuted', 'supported', 'open']) }),
    access: { stages: ['review', 'revision', 'synthesis'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const h = need(store.getHypothesis(a.hypothesisId), `Hypothesis ${a.hypothesisId}`);
      if (h.investigationId !== i.id) throw new RuntimeError('PERMISSION', 'Hypothesis belongs to another investigation');
      for (const sid of a.sourceIds) if (!store.getSource(sid)) throw new RuntimeError('NOT_FOUND', `Unknown sourceId ${sid}`);
      // "refuted" by a single agent is recorded as "challenged"; refutation is a synthesis-level judgement.
      const status = a.proposedStatus === 'refuted' && ctx.principal.stage !== 'synthesis' ? 'challenged' : a.proposedStatus;
      const updated = store.updateHypothesis(h.id, {
        status, challenges: [...h.challenges, { agentId: agentId(ctx), argument: a.argument, sourceIds: a.sourceIds, proposedStatus: a.proposedStatus, at: new Date().toISOString() }],
      });
      for (const sid of a.sourceIds) store.linkHypothesis(h.id, 'source', sid, 'challenged_by');
      activity('hypothesis.challenged', `${agentId(ctx)} challenged ${h.id} → ${status}`, { investigationId: i.id, projectId: i.projectId });
      return { ok: true, status: updated.status };
    },
  }),
  fn({
    name: 'getFinding',
    description: 'Reads one finding with its evidence. During the independent stage you may only read your own findings.',
    signature: 'getFinding(args: { findingId: string }): Promise<Finding>',
    input: z.object({ findingId: z.string() }),
    access: {},
    handler: (ctx, a) => {
      const f = need(store.getFinding(a.findingId), `Finding ${a.findingId}`);
      if (!isFindingVisible(ctx.principal, f)) throw new RuntimeError('PERMISSION', 'Other agents\' findings are hidden during independent investigation.');
      return findingView(f);
    },
  }),
  fn({
    name: 'listFindings',
    description: 'Lists the findings visible to you at this stage (active versions only).',
    signature: 'listFindings(): Promise<Finding[]>',
    input: z.object({}).default({}),
    access: {},
    handler: ctx => visibleFindingsFor(ctx.principal).map(findingView),
  }),
  fn({
    name: 'submitCritique',
    description: 'Submits a peer review of another agent\'s finding. Disagreement is welcome; do not force consensus.',
    signature: `submitCritique(args: {
  findingId: string; verdict: "agree" | "partially_agree" | "disagree";
  strongest: string; weakest: string;
  unsupportedClaims?: string[]; missingEvidence?: string[]; alternativeExplanations?: string[];
  logicalIssues?: string[]; suggestions?: string[];
}): Promise<{ critiqueId: string }>`,
    input: z.object({
      findingId: z.string(), verdict: z.enum(['agree', 'partially_agree', 'disagree']), strongest: str(3000), weakest: str(3000),
      unsupportedClaims: strList(), missingEvidence: strList(), alternativeExplanations: strList(), logicalIssues: strList(), suggestions: strList(),
    }),
    access: { stages: ['review'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const f = need(store.getFinding(a.findingId), `Finding ${a.findingId}`);
      if (f.investigationId !== i.id) throw new RuntimeError('PERMISSION', 'Finding belongs to another investigation');
      if (ctx.principal.kind === 'agent' && f.agentId === ctx.principal.agentId) throw new RuntimeError('PERMISSION', 'You cannot review your own finding');
      const task = ctx.principal.taskId ? store.getTaskRow(ctx.principal.taskId) : undefined;
      const dup = ctx.scratch.critiques.map(id => store.getCritique(id)).find(c => c?.findingId === f.id);
      if (dup) throw new RuntimeError('PRECONDITION', `You already submitted critique ${dup.id} for ${f.id} in this task. Review the remaining findings or call completeResearchTask.`);
      const c = store.insertCritique({ ...a, investigationId: i.id, findingId: f.id, agentId: agentId(ctx), taskId: ctx.principal.taskId ?? null, round: task?.round ?? 1 }, i.projectId);
      ctx.scratch.critiques.push(c.id);
      activity('critique.submitted', `${agentId(ctx)} reviewed ${f.id} (${f.agentId}): ${a.verdict}`, { investigationId: i.id, projectId: i.projectId, data: { critiqueId: c.id, findingId: f.id } });
      return { critiqueId: c.id };
    },
  }),
  fn({
    name: 'reviseFinding',
    description: 'Revises (or explicitly maintains / withdraws) one of YOUR findings in response to critiques. The original is preserved; the new version supersedes it.',
    signature: `reviseFinding(args: {
  findingId: string; changeType: "revised" | "maintained" | "withdrawn"; rationale: string;
  addressedCritiqueIds?: string[];
  claim?: string; explanation?: string; classification?: "established"|"supported"|"plausible"|"speculative"; confidence?: number;
  evidence?: { sourceId: string; stance: "supports"|"contradicts"|"context"; excerpt?: string }[];   // replaces evidence if given
  assumptions?: string[]; limitations?: string[]; contradictions?: string[];
}): Promise<{ findingId: string; version: number; confidenceChange: number }>`,
    input: z.object({
      findingId: z.string(), changeType: z.enum(['revised', 'maintained', 'withdrawn']), rationale: str(4000), addressedCritiqueIds: z.array(z.string()).max(30).default([]),
      claim: z.string().max(1200).optional(), explanation: z.string().max(8000).optional(), classification: classification.optional(),
      confidence: z.number().min(0).max(1).optional(), evidence: z.array(evidenceItem).max(25).optional(),
      assumptions: z.array(z.string()).max(30).optional(), limitations: z.array(z.string()).max(30).optional(), contradictions: z.array(z.string()).max(30).optional(),
    }),
    access: { stages: ['revision'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const f = need(store.getFinding(a.findingId), `Finding ${a.findingId}`);
      if (f.investigationId !== i.id) throw new RuntimeError('PERMISSION', 'Finding belongs to another investigation');
      if (ctx.principal.kind === 'agent' && f.agentId !== ctx.principal.agentId) throw new RuntimeError('PERMISSION', 'You can only revise your own findings');
      if (f.status !== 'active') throw new RuntimeError('PRECONDITION', `Finding ${f.id} is ${f.status}; revise the latest version`);
      const evidence = a.evidence ? checkEvidence(i.projectId, a.evidence) : f.evidence;
      const cls = a.classification ?? f.classification;
      if (a.changeType !== 'withdrawn') enforceClassification(cls, evidence);
      const next = store.insertFinding({
        investigationId: i.id, agentId: f.agentId, taskId: ctx.principal.taskId ?? null, parentId: f.id, rootId: f.rootId, version: f.version + 1,
        question: f.question, claim: a.claim ?? f.claim, explanation: a.explanation ?? f.explanation, classification: cls,
        confidence: a.confidence ?? f.confidence, assumptions: a.assumptions ?? f.assumptions, limitations: a.limitations ?? f.limitations,
        contradictions: a.contradictions ?? f.contradictions, evidence, revisionRationale: a.rationale, changeType: a.changeType,
        addressedCritiqueIds: a.addressedCritiqueIds, status: a.changeType === 'withdrawn' ? 'withdrawn' : 'active',
      }, i.projectId);
      store.setFindingStatus(f.id, 'superseded');
      ctx.scratch.revisions.push(next.id);
      const delta = Number((next.confidence - f.confidence).toFixed(3));
      activity('finding.revised', `${f.agentId} ${a.changeType} ${f.id} → ${next.id} (confidence ${f.confidence} → ${next.confidence})`, { investigationId: i.id, projectId: i.projectId });
      return { findingId: next.id, version: next.version, confidenceChange: delta };
    },
  }),
  fn({
    name: 'recordNote',
    description: 'Adds an entry to the project research notebook: an open question, experiment idea, observation or idea.',
    signature: 'recordNote(args: { kind: "question"|"experiment"|"idea"|"observation"; title: string; body: string }): Promise<{ noteId: string }>',
    input: z.object({ kind: z.enum(['question', 'experiment', 'idea', 'observation']), title: str(300), body: str(6000) }),
    access: {},
    handler: (ctx, a) => {
      const i = inv(ctx);
      const n = store.saveNote({ projectId: i.projectId, investigationId: i.id, kind: a.kind, title: a.title, body: a.body, author: agentId(ctx) });
      return { noteId: n.id };
    },
  }),
  fn({
    name: 'sendMessage',
    description: 'Sends a short message to the research lead ("lead"), to another agent, or to "all" agents in this investigation. Messages reach an agent at the start of its next turn. During planning and independent investigation you may only message the lead.',
    signature: 'sendMessage(args: { to: string /* "lead" | "all" | agentId */; body: string }): Promise<{ messageId: string }>',
    input: z.object({ to: z.string().trim().min(1).max(80), body: str(2000) }),
    access: {},
    handler: (ctx, a) => {
      const i = inv(ctx);
      const from = agentId(ctx);
      const independent = ctx.principal.kind === 'agent' && (ctx.principal.stage === 'investigation' || ctx.principal.stage === 'planning');
      if (independent && a.to !== 'lead') throw new RuntimeError('PERMISSION', 'During planning and independent investigation you may only message the lead. Peer discussion opens in the review stage.');
      if (a.to !== 'lead' && a.to !== 'all' && !i.config.agentIds.includes(a.to)) throw new RuntimeError('NOT_FOUND', `Agent ${a.to} is not part of this investigation (agents: ${i.config.agentIds.join(', ')})`);
      if (a.to === from) throw new RuntimeError('VALIDATION', 'Cannot message yourself');
      const limit = limitsFor(i).maxMessagesPerAgent;
      const sent = store.countMessagesFrom(i.id)[from] ?? 0;
      if (ctx.principal.kind === 'agent' && limit && sent >= limit) throw new RuntimeError('LIMIT', `Message limit reached (${sent}/${limit}) for this investigation`);
      const m = store.insertMessage({ investigationId: i.id, from, to: a.to, body: a.body });
      activity('message.sent', `${from} → ${a.to}: ${a.body.slice(0, 160)}`, { investigationId: i.id, projectId: i.projectId, data: { messageId: m.id, from, to: a.to } });
      return { messageId: m.id };
    },
  }),
  fn({
    name: 'storeKnowledge',
    description: `Records an entry in the shared lab knowledge store, kept across investigations in this project. Categories: ${KNOWLEDGE_CATEGORIES.join(', ')} (e.g. a methodological decision, a search strategy that worked, a dead end, a blocker). Not a substitute for publishFinding: no claims about the science here.`,
    signature: `storeKnowledge(args: { category: ${KNOWLEDGE_CATEGORIES.map(c => `"${c}"`).join(' | ')}; title: string; content: string }): Promise<{ knowledgeId: string }>`,
    input: z.object({ category: z.enum(KNOWLEDGE_CATEGORIES as unknown as [KnowledgeCategory, ...KnowledgeCategory[]]), title: str(200), content: str(3000) }),
    access: {},
    handler: (ctx, a) => {
      const i = inv(ctx);
      const k = store.insertKnowledge({ projectId: i.projectId, investigationId: i.id, author: agentId(ctx), ...a });
      activity('knowledge.stored', `${agentId(ctx)} stored ${a.category}: ${a.title.slice(0, 120)}`, { investigationId: i.id, projectId: i.projectId });
      return { knowledgeId: k.id };
    },
  }),
  fn({
    name: 'queryKnowledge',
    description: 'Searches the shared lab knowledge store (full text) or lists recent entries, optionally by category. During independent investigation, other agents\' entries for the current question are hidden.',
    signature: `queryKnowledge(args: { query?: string; category?: ${KNOWLEDGE_CATEGORIES.map(c => `"${c}"`).join(' | ')}; limit?: number }): Promise<{ knowledgeId: string; category: string; title: string; content: string; author: string; investigationId: string | null }[]>`,
    input: z.object({ query: z.string().trim().max(300).optional(), category: z.enum(KNOWLEDGE_CATEGORIES as unknown as [KnowledgeCategory, ...KnowledgeCategory[]]).optional(), limit: z.number().int().min(1).max(30).default(10) }),
    access: {},
    handler: (ctx, a) => {
      const i = inv(ctx);
      let entries = a.query
        ? searchMemory(i.projectId, a.query, { limit: a.limit * 3, kinds: ['knowledge'] }).map(h => store.getKnowledge(h.refId)).filter(Boolean) as NonNullable<ReturnType<typeof store.getKnowledge>>[]
        : store.listKnowledge(i.projectId);
      entries = entries.filter(k => isKnowledgeVisible(ctx.principal, k) && (!a.category || k.category === a.category));
      return entries.slice(0, a.limit).map(k => ({ knowledgeId: k.id, category: k.category, title: k.title, content: k.content, author: k.author, investigationId: k.investigationId }));
    },
  }),
  fn({
    name: 'removeKnowledge',
    description: 'Removes a knowledge entry you stored (e.g. one that turned out to be wrong).',
    signature: 'removeKnowledge(args: { knowledgeId: string }): Promise<{ ok: true }>',
    input: z.object({ knowledgeId: z.string() }),
    access: {},
    handler: (ctx, a) => {
      const k = need(store.getKnowledge(a.knowledgeId), `Knowledge ${a.knowledgeId}`);
      if (ctx.principal.kind === 'agent' && k.author !== ctx.principal.agentId) throw new RuntimeError('PERMISSION', 'You can only remove entries you stored');
      store.deleteKnowledge(k.id);
      return { ok: true };
    },
  }),
  fn({
    name: 'askAgent',
    description: 'Asks another registered agent a single clarifying question and returns its plain-text answer (no tools). Director in planning, synthesizer in synthesis; max 2 per task.',
    signature: 'askAgent(args: { agentId: string; question: string }): Promise<{ answer: string }>',
    input: z.object({ agentId: z.string(), question: str(4000) }),
    access: { stages: ['planning', 'synthesis'], roles: ['director', 'synthesizer'] },
    handler: async (ctx, a) => {
      const i = inv(ctx);
      if (ctx.scratch.askAgentCalls >= 2) throw new RuntimeError('LIMIT', 'askAgent may be used at most twice per task');
      if (!hooks.askAgent) throw new RuntimeError('UPSTREAM', 'askAgent is unavailable');
      if (a.agentId === ctx.principal.agentId) throw new RuntimeError('VALIDATION', 'Ask a different agent');
      ctx.scratch.askAgentCalls++;
      const answer = await hooks.askAgent(agentId(ctx), a.agentId, a.question, i.id, ctx.signal);
      return { answer };
    },
  }),
  fn({
    name: 'submitResearchPlan',
    description: 'Director only, planning stage: submits the research plan. Each task names a roleId and agentId from readResearchContext().availableAgents/roles.',
    signature: `submitResearchPlan(args: {
  summary: string; domains: string[]; subproblems: string[]; requiredEvidence: string[]; expectedOutputs: string[];
  tasks: { title: string; instructions: string; roleId: string; agentId: string; subproblem?: string }[];
  synthesizerAgentId?: string;
}): Promise<{ ok: true; taskCount: number }>`,
    input: z.object({
      summary: str(4000), domains: z.array(z.string()).max(15), subproblems: z.array(z.string()).max(15), requiredEvidence: z.array(z.string()).max(20),
      expectedOutputs: z.array(z.string()).max(15),
      tasks: z.array(z.object({ title: str(200), instructions: str(4000), roleId: z.string(), agentId: z.string(), subproblem: z.string().optional() })).min(1).max(12),
      synthesizerAgentId: z.string().optional(),
    }),
    access: { stages: ['planning'], roles: ['director'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const allowed = new Set(i.config.agentIds);
      for (const t of a.tasks) {
        if (!allowed.has(t.agentId)) throw new RuntimeError('VALIDATION', `Agent ${t.agentId} is not selected for this investigation. Use one of: ${[...allowed].join(', ')}`);
        const role = store.getRole(t.roleId);
        if (!role || !role.enabled) throw new RuntimeError('VALIDATION', `Unknown or disabled role ${t.roleId}`);
      }
      const usedAgents = new Set(a.tasks.map(t => t.agentId));
      if (usedAgents.size < Math.min(allowed.size, 3)) throw new RuntimeError('PRECONDITION', `Assign tasks to at least ${Math.min(allowed.size, 3)} different agents so the question is investigated independently.`);
      const synth = a.synthesizerAgentId && allowed.has(a.synthesizerAgentId) ? a.synthesizerAgentId : i.config.synthesizerAgentId;
      const plan: ResearchPlan = { ...a, synthesizerAgentId: synth };
      store.updateInvestigation(i.id, { plan });
      ctx.scratch.plan = true;
      activity('plan.submitted', `${agentId(ctx)} submitted a plan with ${a.tasks.length} tasks across ${usedAgents.size} agents`, { investigationId: i.id, projectId: i.projectId });
      return { ok: true, taskCount: a.tasks.length };
    },
  }),
  fn({
    name: 'updateResearchDossier',
    description: 'Synthesizer only: writes the research dossier. Cite findings as [F-…] and sources as [S-…]; AXIOM builds the reference list from the ids you cite. Every conclusion must carry a classification.',
    signature: `updateResearchDossier(args: {
  ${DOSSIER_SECTIONS.map(s => `${s.key}: string;`).join(' ')}
  conclusions: { statement: string; classification: "established"|"supported"|"plausible"|"speculative"; findingIds?: string[]; sourceIds?: string[] }[];
  disagreements?: { topic: string; positions: string }[];
}): Promise<{ dossierId: string; version: number; unknownIds: string[] }>`,
    input: z.object({
      ...Object.fromEntries(DOSSIER_SECTIONS.map(s => [s.key, z.string().trim().max(20000).default('')])) as Record<string, z.ZodDefault<z.ZodString>>,
      conclusions: z.array(z.object({ statement: str(2000), classification, findingIds: z.array(z.string()).default([]), sourceIds: z.array(z.string()).default([]) })).min(1).max(40),
      disagreements: z.array(z.object({ topic: str(500), positions: str(4000) })).max(20).default([]),
    }),
    access: { stages: ['synthesis'], roles: ['synthesizer'] },
    handler: (ctx, a: any) => {
      const i = inv(ctx);
      for (const c of a.conclusions) enforceClassification(c.classification, (c.sourceIds as string[]).map(sourceId => ({ sourceId, stance: 'supports' })));
      const { markdown, unknownIds } = renderDossier(i, a, agentId(ctx));
      const d = store.insertDossier(i.id, agentId(ctx), a, markdown);
      ctx.scratch.dossier = d.id;
      activity('dossier.updated', `${agentId(ctx)} wrote dossier v${d.version}`, { investigationId: i.id, projectId: i.projectId });
      return { dossierId: d.id, version: d.version, unknownIds };
    },
  }),
  fn({
    name: 'completeResearchTask',
    description: 'Marks your current task complete. Required to finish. Fails if the task\'s required output (finding / critique / revision / plan / dossier) has not been produced.',
    signature: 'completeResearchTask(args: { summary: string }): Promise<{ ok: true }>',
    input: z.object({ summary: str(4000) }),
    access: {},
    handler: (ctx, a) => {
      const task = need(ctx.principal.taskId ? store.getTaskRow(ctx.principal.taskId) : undefined, 'Task');
      const s = ctx.scratch;
      const targets: string[] = JSON.parse(task.targets_json || '[]');
      const critiqued = new Set(s.critiques.map(id => store.getCritique(id)?.findingId));
      const missingReviews = targets.filter(t => !critiqued.has(t));
      const pendingRevisions = task.stage === 'revision' ? unaddressedFindings(task.investigation_id, task.agent_id, task.round, s.revisions) : [];
      const req: Record<string, [boolean, string]> = {
        planning: [!!s.plan, 'Call submitResearchPlan first.'],
        investigation: [s.published.length > 0, 'Publish at least one finding with publishFinding first.'],
        review: [s.critiques.length > 0 && missingReviews.length === 0, `Submit a critique (submitCritique) for each finding under review. Missing: ${missingReviews.join(', ') || 'at least one critique'}.`],
        revision: [s.revisions.length > 0 && pendingRevisions.length === 0, `Call reviseFinding (revised, maintained or withdrawn) for each critiqued finding. Still unaddressed: ${pendingRevisions.join(', ') || 'none revised yet'}.`],
        synthesis: [!!s.dossier, 'Write the dossier with updateResearchDossier first.'],
      };
      const [ok, msg] = req[task.stage] ?? [true, ''];
      if (!ok) throw new RuntimeError('PRECONDITION', msg);
      s.completed = true;
      s.summary = a.summary;
      return { ok: true };
    },
  }),
  // ----- orchestrator-level coordination functions (system principal) -----
  fn({
    name: 'createResearchTask',
    description: 'Creates a research task in the current investigation.',
    signature: 'createResearchTask(args: { stage: string; roleId: string; agentId: string; title: string; instructions: string; targetFindingIds?: string[]; round?: number }): Promise<{ taskId: string }>',
    input: z.object({
      stage: z.enum(['planning', 'investigation', 'review', 'revision', 'synthesis']), roleId: z.string(), agentId: z.string(), title: str(300),
      instructions: str(12000), targetFindingIds: z.array(z.string()).max(20).default([]), round: z.number().int().min(1).default(1),
    }),
    access: { principals: ['system', 'user'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      if (!store.getAgent(a.agentId)) throw new RuntimeError('NOT_FOUND', `Agent ${a.agentId}`);
      const t = store.createTask({ investigationId: i.id, ...a });
      return { taskId: t.id };
    },
  }),
  fn({
    name: 'delegateTask',
    description: 'Assigns an existing task to an agent and runs it through Code Mode; resolves when the agent completes or fails.',
    signature: 'delegateTask(args: { taskId: string }): Promise<{ taskId: string; status: string; summary: string | null }>',
    input: z.object({ taskId: z.string() }),
    access: { principals: ['system'] },
    handler: async (ctx, a) => {
      const { runAgentTask } = await import('../research/agentLoop.ts');
      const t = await runAgentTask(a.taskId, ctx.signal);
      return { taskId: t.id, status: t.status, summary: t.summary };
    },
  }),
  fn({
    name: 'requestPeerReview',
    description: 'Creates a review task asking reviewerAgentId to critique the given findings (all by one author).',
    signature: 'requestPeerReview(args: { findingIds: string[]; reviewerAgentId: string; instructions: string; round?: number }): Promise<{ taskId: string }>',
    input: z.object({ findingIds: z.array(z.string()).min(1).max(12), reviewerAgentId: z.string(), instructions: str(8000), round: z.number().int().min(1).default(1) }),
    access: { principals: ['system'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      const fs = a.findingIds.map(id => need(store.getFinding(id), `Finding ${id}`));
      if (fs.some(f => f.agentId === a.reviewerAgentId)) throw new RuntimeError('VALIDATION', 'Reviewer cannot review their own findings');
      const authors = [...new Set(fs.map(f => f.agentId))];
      const t = store.createTask({
        investigationId: i.id, stage: 'review', roleId: 'critic', agentId: a.reviewerAgentId, round: a.round,
        title: `Round ${a.round}: review ${authors.join(', ')}'s finding${fs.length > 1 ? 's' : ''}`, instructions: a.instructions, targetFindingIds: a.findingIds,
      });
      return { taskId: t.id };
    },
  }),
  fn({
    name: 'completeStage',
    description: 'Advances the investigation to the next stage.',
    signature: 'completeStage(args: { next: string }): Promise<{ ok: true }>',
    input: z.object({ next: z.enum(['planning', 'investigation', 'review', 'revision', 'synthesis', 'done']) }),
    access: { principals: ['system'] },
    handler: (ctx, a) => {
      const i = inv(ctx);
      store.updateInvestigation(i.id, { stage: a.next });
      activity('stage', `Stage → ${a.next}`, { investigationId: i.id, projectId: i.projectId });
      return { ok: true };
    },
  }),
];

export const FUNCTION_MAP = new Map(FUNCTIONS.map(f => [f.name, f]));

/** Agent-facing functions callable by this role at this stage. */
export function functionsFor(roleId: string, stage: string) {
  return FUNCTIONS.filter(f => {
    const principals = f.access.principals ?? ['agent', 'system'];
    if (!principals.includes('agent')) return false;
    if (f.access.stages && !f.access.stages.includes(stage as any)) return false;
    if (f.access.roles && !f.access.roles.includes(roleId)) return false;
    return true;
  });
}
