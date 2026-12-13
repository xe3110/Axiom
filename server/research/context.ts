// Context management: selects what each agent sees for each task. Enforces independence
// during planning/investigation and budgets context instead of injecting full history.
import type { Finding, KnowledgeEntry } from '../../shared/types.ts';
import * as store from '../store.ts';
import { all, searchMemory } from '../db.ts';
import type { Principal } from '../runtime/types.ts';
import { STRATEGIES } from './strategies.ts';

const clip = (s: string | null | undefined, n: number) => (!s ? '' : s.length > n ? s.slice(0, n) + '…' : s);

export function isFindingVisible(p: Principal, f: Finding) {
  if (p.kind !== 'agent') return true;
  if (f.investigationId !== p.investigationId) return true; // earlier investigations are research memory
  if (p.stage === 'planning' || p.stage === 'investigation') return f.agentId === p.agentId;
  return true;
}

/** Lab knowledge follows the same independence rule: during planning/investigation an agent sees
 *  only its own entries and the lead's for the current investigation (earlier ones are memory). */
export function isKnowledgeVisible(p: Principal, k: KnowledgeEntry) {
  if (p.kind !== 'agent') return true;
  if (k.investigationId !== p.investigationId) return true;
  if (p.stage === 'planning' || p.stage === 'investigation') return k.author === p.agentId || k.author === 'lead';
  return true;
}

export function visibleFindingsFor(p: Principal) {
  if (!p.investigationId) return [];
  return store.listFindings(p.investigationId, { activeOnly: true }).filter(f => isFindingVisible(p, f));
}

const compactFinding = (f: Finding, explanationChars = 2500) => ({
  findingId: f.id, agentId: f.agentId, version: f.version, changeType: f.changeType, claim: f.claim,
  explanation: clip(f.explanation, explanationChars), classification: f.classification, confidence: f.confidence,
  assumptions: f.assumptions, limitations: f.limitations, contradictions: f.contradictions,
  evidence: f.evidence.map(e => ({ sourceId: e.sourceId, stance: e.stance, excerpt: clip(e.excerpt, 300), excerptVerified: e.excerptVerified })),
  revisionRationale: f.revisionRationale,
});

function sourcesFor(ids: Iterable<string>, abstractChars = 700) {
  return [...new Set(ids)].map(id => store.getSource(id)).filter(Boolean).map(s => ({
    sourceId: s!.id, title: s!.title, authors: s!.authors.slice(0, 4), year: s!.year, doi: s!.doi, venue: s!.venue,
    verified: s!.verified, abstract: clip(s!.abstract, abstractChars),
  }));
}

function attachmentContext(projectId: string, investigationId: string, query: string) {
  const atts = store.listAttachments(projectId, investigationId);
  if (!atts.length) return [];
  const hits = searchMemory(projectId, query, { limit: 6, kinds: ['attachment'] });
  const byId = new Map(atts.map(a => [a.id, a]));
  const excerpts = hits.map(h => {
    const [attId] = h.refId.split('#');
    const a = byId.get(attId);
    if (!a) return null;
    const chunk = all('SELECT body FROM memory_fts WHERE kind = ? AND ref_id = ?', 'attachment', h.refId)[0]?.body as string | undefined;
    return { attachmentId: a.id, filename: a.filename, excerpt: clip(chunk, 1500) };
  }).filter(Boolean);
  return [{ files: atts.map(a => ({ attachmentId: a.id, filename: a.filename, mime: a.mime, textAvailable: a.hasText })) }, ...excerpts];
}

/** The context object for a task, as returned by axiom.readResearchContext() and embedded in prompts. */
export function taskContext(taskId: string) {
  const task = store.getTask(taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  const inv = store.getInvestigation(task.investigationId)!;
  const strategy = STRATEGIES.find(s => s.id === inv.strategy);
  const query = `${inv.question} ${task.title} ${task.instructions}`;
  const p: Principal = { kind: 'agent', agentId: task.agentId, roleId: task.roleId, investigationId: inv.id, stage: task.stage };

  // Prior research from earlier investigations in this project (never the current one's peer work).
  const prior = searchMemory(inv.projectId, query, { limit: 6, excludeInvestigation: inv.id, kinds: ['finding', 'hypothesis', 'note', 'question'] })
    .map(h => ({ kind: h.kind, refId: h.refId, title: clip(h.title, 200), snippet: h.snippet }));
  const notes = store.listNotebook(inv.projectId).filter(n => n.author === 'user').slice(0, 5).map(n => ({ kind: n.kind, title: n.title, body: clip(n.body, 600) }));

  const ctx: Record<string, unknown> = {
    question: inv.question,
    questionKind: inv.kind,
    strategy: strategy ? { id: strategy.id, name: strategy.name, description: strategy.description } : inv.strategy,
    stage: task.stage,
    you: { agentId: task.agentId, roleId: task.roleId },
    task: { taskId: task.id, title: task.title, instructions: task.instructions, round: task.round, targetFindingIds: task.targetFindingIds },
    constraints: [
      'Cite only sourceIds returned by AXIOM functions. Never invent papers, DOIs, authors, dates or results.',
      'If you rely on a reference you remember but have not retrieved, call verifyCitation; unverified references are labelled as such.',
      'Separate established science from interpretation, hypothesis and speculation.',
      'State uncertainty honestly. Disagreement with other agents is acceptable.',
    ],
  };
  if (inv.plan && task.stage !== 'planning') {
    ctx.plan = { summary: inv.plan.summary, domains: inv.plan.domains, subproblems: inv.plan.subproblems, requiredEvidence: inv.plan.requiredEvidence };
  }
  const att = attachmentContext(inv.projectId, inv.id, query);
  if (att.length) ctx.attachments = att;
  if (prior.length) ctx.priorResearch = prior;
  if (notes.length) ctx.userNotes = notes;
  const knowledge = store.listKnowledge(inv.projectId).filter(k => isKnowledgeVisible(p, k)).slice(0, 12)
    .map(k => ({ knowledgeId: k.id, category: k.category, title: k.title, content: clip(k.content, 500), author: k.author, currentInvestigation: k.investigationId === inv.id }));
  if (knowledge.length) ctx.labKnowledge = knowledge;

  if (task.stage === 'planning') {
    ctx.availableAgents = inv.config.agentIds.map(id => store.getAgent(id)).filter(Boolean).map(a => ({ agentId: a!.id, name: a!.name, provider: a!.provider, model: a!.model, defaultRole: a!.defaultRole }));
    ctx.roles = store.listRoles().filter(r => r.enabled && r.id !== 'director').map(r => ({ roleId: r.id, name: r.name, description: r.description }));
    ctx.synthesizerAgentId = inv.config.synthesizerAgentId;
  }

  if (task.stage === 'investigation') {
    const own = visibleFindingsFor(p);
    if (own.length) ctx.yourPublishedFindings = own.map(f => compactFinding(f, 600));
  }

  if (task.stage === 'review' && task.targetFindingIds.length) {
    const targets = task.targetFindingIds.map(id => store.getFinding(id)).filter(Boolean) as Finding[];
    const critiques = store.listCritiques(inv.id);
    ctx.findingsUnderReview = targets.map(t => ({
      ...compactFinding(t, 5000),
      earlierCritiques: critiques.filter(c => c.findingId === t.id || store.getFinding(c.findingId)?.rootId === t.rootId)
        .filter(c => c.agentId !== task.agentId || c.round < task.round)
        .map(c => ({ critiqueId: c.id, reviewer: c.agentId, round: c.round, verdict: c.verdict, weakest: clip(c.weakest, 800), alternatives: c.alternativeExplanations })),
    }));
    ctx.sourcesOfFindings = sourcesFor(targets.flatMap(t => t.evidence.map(e => e.sourceId)), 1500);
    const authors = new Set(targets.map(t => t.agentId));
    const others = store.listFindings(inv.id, { activeOnly: true }).filter(f => !authors.has(f.agentId) && f.agentId !== task.agentId);
    if (others.length) ctx.otherAgentsFindings = others.map(f => ({ findingId: f.id, agentId: f.agentId, claim: clip(f.claim, 400), classification: f.classification, confidence: f.confidence }));
  }

  if (task.stage === 'revision') {
    const mine = store.listFindings(inv.id, { activeOnly: true, agentId: task.agentId });
    const crit = store.listCritiques(inv.id);
    const lineage = (fid: string) => store.getFinding(fid)?.rootId;
    ctx.yourFindings = mine.map(f => ({
      ...compactFinding(f, 4000),
      critiques: crit.filter(c => lineage(c.findingId) === f.rootId).map(c => ({
        critiqueId: c.id, reviewer: c.agentId, round: c.round, verdict: c.verdict, strongest: c.strongest, weakest: c.weakest,
        unsupportedClaims: c.unsupportedClaims, missingEvidence: c.missingEvidence, alternativeExplanations: c.alternativeExplanations,
        logicalIssues: c.logicalIssues, suggestions: c.suggestions,
      })),
    }));
    ctx.sourcesOfYourFindings = sourcesFor(mine.flatMap(f => f.evidence.map(e => e.sourceId)), 500);
  }

  if (task.stage === 'synthesis') {
    const findings = store.listFindings(inv.id);
    const active = findings.filter(f => f.status !== 'superseded');
    ctx.findings = active.map(f => ({
      ...compactFinding(f, 1800),
      status: f.status,
      history: findings.filter(o => o.rootId === f.rootId && o.id !== f.id).map(o => ({ findingId: o.id, version: o.version, claim: clip(o.claim, 300), confidence: o.confidence, classification: o.classification })),
    }));
    ctx.critiques = store.listCritiques(inv.id).map(c => ({
      critiqueId: c.id, findingId: c.findingId, reviewer: c.agentId, round: c.round, verdict: c.verdict, weakest: clip(c.weakest, 600),
      alternativeExplanations: c.alternativeExplanations, missingEvidence: c.missingEvidence,
    }));
    ctx.hypotheses = store.listHypotheses(inv.projectId, inv.id).map(h => ({ hypothesisId: h.id, statement: h.statement, mechanism: clip(h.mechanism, 800), status: h.status, classification: h.classification, tests: h.tests, challenges: h.challenges.map(c => ({ agentId: c.agentId, argument: clip(c.argument, 400), proposedStatus: c.proposedStatus })) }));
    ctx.sources = sourcesFor(active.flatMap(f => f.evidence.map(e => e.sourceId)), 300);
    ctx.notebook = store.listNotebook(inv.projectId).filter(n => n.investigationId === inv.id).map(n => ({ kind: n.kind, title: n.title, body: clip(n.body, 400), author: n.author }));
  }
  return ctx;
}
