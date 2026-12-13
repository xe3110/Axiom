// The research orchestrator. The workflow is plain executable TypeScript that coordinates agents
// through the same typed runtime functions the agents use (as the `system` principal):
// createResearchTask → delegateTask → requestPeerReview → completeStage. Every stage is
// idempotent over persisted tasks, so investigations can be stopped and resumed at any point.
import type { Investigation, ResearchPlan, ResearchTask, Stage } from '../../shared/types.ts';
import * as store from '../store.ts';
import { activity } from '../bus.ts';
import { callOrThrow, systemContext } from '../runtime/runtime.ts';
import { getStrategy, DISCIPLINE_LENSES } from './strategies.ts';
import { indexMemory } from '../db.ts';
import { guardrailStatus, supervisor } from './guardrails.ts';
import { handoffNeeded } from './agentLoop.ts';
import { handOff, unassignable } from './handoff.ts';
import { restFor } from '../agents/quota.ts';

const controllers = new Map<string, AbortController>();
const pauseReasons = new Map<string, string>();
export const isActive = (id: string) => controllers.has(id);

// A tripped guardrail pauses the whole investigation (all running agents are cancelled).
supervisor.pause = (invId, reason) => {
  const ac = controllers.get(invId);
  if (!ac || ac.signal.aborted) return;
  pauseReasons.set(invId, reason);
  ac.abort();
};

function ctxFor(inv: Investigation, signal: AbortSignal) {
  return systemContext(inv.id, signal, inv.projectId);
}

/**
 * Runs one task. Free loop: if its agent cannot run for free (provider resting after its quota ran out,
 * or a billed login), the task is handed to another agent instead of failing. The resting provider
 * is not called at all.
 */
async function runWithHandoff(inv: Investigation, taskId: string, signal: AbortSignal): Promise<ResearchTask> {
  const ctx = ctxFor(inv, signal);
  for (let hop = 0; hop < 8; hop++) {
    let t = store.getTask(taskId)!;
    const agent = store.getAgent(t.agentId);
    const rest = agent ? restFor(agent.provider) : null;
    if (!rest) {
      await callOrThrow('delegateTask', { taskId }, ctx).catch(() => undefined);
      t = store.getTask(taskId)!;
      if (signal.aborted || t.status !== 'failed' || !handoffNeeded.has(taskId)) { handoffNeeded.delete(taskId); return t; }
    }
    const why = handoffNeeded.get(taskId) ?? `${agent?.name ?? t.agentId}'s provider quota is used up until ${new Date(rest!.until).toLocaleString()}`;
    handoffNeeded.delete(taskId);
    if (!(await handOff(inv, t, why))) return store.getTask(taskId)!;
    if (signal.aborted) throw new Error('cancelled');
  }
  return store.getTask(taskId)!;
}

/** Runs tasks in parallel; resolves with final task states. */
async function delegateAll(inv: Investigation, tasks: ResearchTask[], signal: AbortSignal) {
  const results = await Promise.all(tasks.map(t => runWithHandoff(inv, t.id, signal)));
  if (signal.aborted) throw new Error('cancelled');
  return results.map(r => store.getTask(r.id)!);
}

function resetUnfinished(tasks: ResearchTask[]) {
  return tasks.filter(t => t.status !== 'completed').map(t => (t.status === 'pending' ? t : store.updateTask(t.id, { status: 'pending', error: null })));
}

function requireSome(stage: string, tasks: ResearchTask[]) {
  const ok = tasks.filter(t => t.status === 'completed');
  const failed = tasks.filter(t => t.status === 'failed');
  if (!ok.length && tasks.length) throw new Error(`All ${stage} tasks failed: ${failed.map(t => `${t.agentId}: ${t.error}`).join(' | ').slice(0, 1200)}`);
  return { ok, failed };
}

// ---------------- stages ----------------

async function planningStage(inv: Investigation, signal: AbortSignal) {
  let tasks = store.listTasks(inv.id, 'planning');
  const ctx = ctxFor(inv, signal);
  if (!tasks.length) {
    await callOrThrow('createResearchTask', {
      stage: 'planning', roleId: 'director', agentId: inv.config.directorAgentId,
      title: 'Design the research plan',
      instructions: `Analyse the question, identify domains and subproblems, define required evidence and expected outputs, and assign one investigation task to EACH of these agents: ${inv.config.agentIds.join(', ')}. Choose roles so their perspectives are diverse. The synthesizer will be ${inv.config.synthesizerAgentId}.`,
    }, ctx);
    tasks = store.listTasks(inv.id, 'planning');
  }
  const done = await delegateAll(inv, resetUnfinished(tasks), signal);
  requireSome('planning', done.length ? done : tasks);
  if (!store.getInvestigation(inv.id)!.plan) throw new Error('The director finished without submitting a plan');
}

async function investigationStage(inv: Investigation, signal: AbortSignal) {
  const ctx = ctxFor(inv, signal);
  const strategy = getStrategy(inv.strategy);
  let tasks = store.listTasks(inv.id, 'investigation');
  if (!tasks.length) {
    const plan = inv.plan!;
    for (const [i, t] of plan.tasks.entries()) {
      let instructions = t.instructions;
      if (t.subproblem) instructions = `Subproblem: ${t.subproblem}\n\n${instructions}`;
      if (strategy.disciplines) instructions += `\n\nDisciplinary lens: approach this primarily from ${DISCIPLINE_LENSES[i % DISCIPLINE_LENSES.length]}.`;
      if (strategy.minority && i === plan.tasks.length - 1) instructions += '\n\nMINORITY BRIEF: identify the mainstream explanation, then develop the most credible ALTERNATIVE explanation. Build the best evidence-based case for it, and state honestly how strong it is.';
      await callOrThrow('createResearchTask', { stage: 'investigation', roleId: t.roleId, agentId: t.agentId, title: t.title, instructions }, ctx);
    }
    tasks = store.listTasks(inv.id, 'investigation');
  }
  const done = await delegateAll(inv, resetUnfinished(tasks), signal);
  const all = store.listTasks(inv.id, 'investigation');
  const { failed } = requireSome('investigation', all);
  if (failed.length) activity('stage.warning', `${failed.length} investigation task(s) failed; continuing with ${all.length - failed.length}`, { investigationId: inv.id, projectId: inv.projectId });
  if (!store.listFindings(inv.id, { activeOnly: true }).length) throw new Error('No findings were published');
  void done;
}

function reviewAssignments(inv: Investigation, round: number) {
  const strategy = getStrategy(inv.strategy);
  const findings = store.listFindings(inv.id, { activeOnly: true });
  const authors = [...new Set(findings.map(f => f.agentId))];
  const reviewers = inv.config.agentIds.filter(a => store.getAgent(a)?.enabled);
  const pairs: { reviewer: string; author: string; findingIds: string[] }[] = [];
  for (const author of authors) {
    const others = reviewers.filter(r => r !== author);
    if (!others.length) continue;
    // Cyclic rotation over the agent list: each agent reviews the next agent's work, shifting each round.
    const idx = Math.max(0, reviewers.indexOf(author));
    const rotated = [...reviewers.slice(idx + 1), ...reviewers.slice(0, idx)].filter(r => r !== author);
    const chosen = strategy.reviewers === 'all' ? rotated.slice(0, 3) : [rotated[(round - 1) % rotated.length]];
    const ids = findings.filter(f => f.agentId === author).map(f => f.id);
    for (const reviewer of chosen) pairs.push({ reviewer, author, findingIds: ids });
  }
  return pairs;
}

async function reviewStage(inv: Investigation, round: number, signal: AbortSignal) {
  const ctx = ctxFor(inv, signal);
  const strategy = getStrategy(inv.strategy);
  let tasks = store.listTasks(inv.id, 'review').filter(t => t.round === round);
  if (!tasks.length) {
    for (const p of reviewAssignments(inv, round)) {
      await callOrThrow('requestPeerReview', {
        findingIds: p.findingIds, reviewerAgentId: p.reviewer, round,
        instructions: `Review each of ${p.author}'s findings listed in findingsUnderReview (${p.findingIds.join(', ')}). Identify the strongest and weakest arguments, unsupported claims, missing evidence, alternative explanations, contradictions and logical weaknesses, and suggest improvements. Check their cited sources (retrieveEvidence) and search for counter-evidence. ${strategy.review}${round > 1 ? ' This is a second round: focus on whether the revisions resolved earlier critiques.' : ''}`,
      }, ctx);
    }
    tasks = store.listTasks(inv.id, 'review').filter(t => t.round === round);
  }
  await delegateAll(inv, resetUnfinished(tasks), signal);
  const roundTasks = store.listTasks(inv.id, 'review').filter(t => t.round === round);
  // Free loop: if no agent with free quota is left to review (an agent never reviews its own work),
  // continue without peer review rather than failing. The synthesizer is told to say so in the dossier.
  if (roundTasks.length && roundTasks.every(t => t.status === 'failed' && unassignable.has(t.id))) {
    activity('stage.warning', `Cross-review round ${round} skipped: no second agent has free quota left. Findings go to synthesis without peer review, and the dossier will say so.`, { investigationId: inv.id, projectId: inv.projectId });
    return;
  }
  const { failed } = requireSome('review', roundTasks);
  if (failed.length) activity('stage.warning', `${failed.length} review task(s) failed`, { investigationId: inv.id, projectId: inv.projectId });
}

async function revisionStage(inv: Investigation, round: number, signal: AbortSignal) {
  const ctx = ctxFor(inv, signal);
  const strategy = getStrategy(inv.strategy);
  let tasks = store.listTasks(inv.id, 'revision').filter(t => t.round === round);
  if (!tasks.length) {
    const critiques = store.listCritiques(inv.id).filter(c => c.round === round);
    const critiquedAuthors = new Set(critiques.map(c => store.getFinding(c.findingId)?.agentId).filter(Boolean) as string[]);
    for (const author of critiquedAuthors) {
      const roleId = store.listTasks(inv.id, 'investigation').find(t => t.agentId === author)?.roleId ?? 'evidence';
      await callOrThrow('createResearchTask', {
        stage: 'revision', roleId, agentId: author, round, title: `Round ${round}: revise findings after peer review`,
        instructions: `Your findings received critiques (see yourFindings[].critiques). For each critiqued finding decide whether to revise it, maintain it, or withdraw it. Record the rationale, reference the critique ids you addressed, and adjust confidence honestly. You may retrieve new evidence. ${strategy.revision}`,
      }, ctx);
    }
    tasks = store.listTasks(inv.id, 'revision').filter(t => t.round === round);
  }
  if (!tasks.length) return;
  await delegateAll(inv, resetUnfinished(tasks), signal);
  const { failed } = requireSome('revision', store.listTasks(inv.id, 'revision').filter(t => t.round === round));
  if (failed.length) activity('stage.warning', `${failed.length} revision task(s) failed; their original findings stand`, { investigationId: inv.id, projectId: inv.projectId });
}

async function synthesisStage(inv: Investigation, signal: AbortSignal) {
  const ctx = ctxFor(inv, signal);
  const strategy = getStrategy(inv.strategy);
  let tasks = store.listTasks(inv.id, 'synthesis');
  if (!tasks.length) {
    await callOrThrow('createResearchTask', {
      stage: 'synthesis', roleId: 'synthesizer', agentId: inv.plan?.synthesizerAgentId ?? inv.config.synthesizerAgentId,
      title: 'Synthesize the research dossier',
      instructions: `Integrate all findings (with their revision history), critiques and hypotheses into the research dossier. Fill every section. Distinguish established findings, strongly supported interpretations, plausible hypotheses and speculative ideas. Preserve unresolved disagreements explicitly. ${strategy.synthesis}${store.listCritiques(inv.id).length ? '' : ' IMPORTANT: no cross-review took place in this investigation (no second agent had free quota left), so no finding was peer-reviewed. State this plainly in the limitations and do not describe any finding as reviewed or confirmed by other agents.'}`,
    }, ctx);
    tasks = store.listTasks(inv.id, 'synthesis');
  }
  await delegateAll(inv, resetUnfinished(tasks), signal);
  requireSome('synthesis', store.listTasks(inv.id, 'synthesis'));
}

// ---------------- control ----------------

function nextStage(inv: Investigation, current: Stage, round: number): { stage: Stage; round: number } {
  const rounds = inv.config.reviewRounds || getStrategy(inv.strategy).reviewRounds;
  if (current === 'investigation') return { stage: 'review', round: 1 };
  if (current === 'review') return { stage: 'revision', round };
  if (current === 'revision') return round < rounds ? { stage: 'review', round: round + 1 } : { stage: 'synthesis', round };
  if (current === 'synthesis') return { stage: 'done', round };
  return { stage: 'done', round };
}

function currentRound(inv: Investigation) {
  const rounds = store.listTasks(inv.id).filter(t => t.stage === inv.stage).map(t => t.round);
  return rounds.length ? Math.max(...rounds) : 1;
}

async function drive(invId: string, mode: 'plan' | 'run') {
  if (controllers.has(invId)) throw new Error('Investigation is already running');
  const ac = new AbortController();
  controllers.set(invId, ac);
  let inv = store.getInvestigation(invId)!;
  try {
    if (mode === 'plan') {
      store.updateInvestigation(invId, { status: 'planning', stage: 'planning', error: null });
      activity('investigation.planning', 'Research Director is designing the plan', { investigationId: invId, projectId: inv.projectId });
      await planningStage(store.getInvestigation(invId)!, ac.signal);
      store.updateInvestigation(invId, { status: 'awaiting_approval' });
      activity('milestone', 'Research plan ready for review', { investigationId: invId, projectId: inv.projectId });
      return;
    }
    store.updateInvestigation(invId, { status: 'running', error: null });
    let round = currentRound(inv);
    while (true) {
      inv = store.getInvestigation(invId)!;
      if (ac.signal.aborted) throw new Error('cancelled');
      const stage = inv.stage;
      activity('stage.started', `Stage: ${stage}${stage === 'review' || stage === 'revision' ? ` (round ${round})` : ''}`, { investigationId: invId, projectId: inv.projectId });
      if (stage === 'investigation') await investigationStage(inv, ac.signal);
      else if (stage === 'review') await reviewStage(inv, round, ac.signal);
      else if (stage === 'revision') await revisionStage(inv, round, ac.signal);
      else if (stage === 'synthesis') await synthesisStage(inv, ac.signal);
      else if (stage === 'done') break;
      else throw new Error(`Cannot run from stage ${stage}`);
      const n = nextStage(inv, stage, round);
      round = n.round;
      await callOrThrow('completeStage', { next: n.stage }, ctxFor(inv, ac.signal));
      activity('milestone', `Completed ${stage}`, { investigationId: invId, projectId: inv.projectId });
    }
    inv = store.updateInvestigation(invId, { status: 'completed', stage: 'done' });
    const dossier = store.listDossiers(invId)[0];
    if (dossier) indexMemory('dossier', dossier.id, inv.projectId, invId, `Dossier: ${inv.question.slice(0, 200)}`, dossier.markdown);
    activity('milestone', 'Investigation complete — dossier ready', { investigationId: invId, projectId: inv.projectId });
  } catch (e: any) {
    if (ac.signal.aborted) {
      const reason = pauseReasons.get(invId);
      store.updateInvestigation(invId, { status: 'paused', error: reason ? `${reason}. Raise the limit under Guardrails, then resume.` : null });
      activity('investigation.paused', reason ? `Paused by ${reason}` : 'Investigation stopped by user; resume to continue', { investigationId: invId, projectId: inv.projectId });
    } else {
      store.updateInvestigation(invId, { status: 'failed', error: String(e.message ?? e).slice(0, 2000) });
      activity('investigation.failed', `Investigation failed: ${String(e.message ?? e).slice(0, 300)}`, { investigationId: invId, projectId: inv.projectId });
    }
  } finally {
    controllers.delete(invId);
    pauseReasons.delete(invId);
  }
}

/** Starts planning in the background. */
export function startPlanning(invId: string) {
  void drive(invId, 'plan');
}

/** Approves (optionally edited) plan and starts the investigation in the background. */
export function approvePlan(invId: string, plan?: ResearchPlan) {
  const inv = store.getInvestigation(invId);
  if (!inv) throw new Error('Not found');
  if (controllers.has(invId)) throw new Error('Investigation is busy');
  const p = plan ?? inv.plan;
  if (!p || !p.tasks.length) throw new Error('No plan to approve');
  for (const t of p.tasks) {
    if (!store.getAgent(t.agentId)) throw new Error(`Unknown agent ${t.agentId}`);
    if (!store.getRole(t.roleId)) throw new Error(`Unknown role ${t.roleId}`);
  }
  const agentIds = [...new Set([...inv.config.agentIds, ...p.tasks.map(t => t.agentId)])];
  store.updateInvestigation(invId, { plan: p, stage: 'investigation', config: { ...inv.config, agentIds } });
  activity('plan.approved', `Plan approved: ${p.tasks.length} independent tasks`, { investigationId: invId, projectId: inv.projectId });
  void drive(invId, 'run');
}

export function stopInvestigation(invId: string) {
  const ac = controllers.get(invId);
  if (!ac) return false;
  ac.abort();
  return true;
}

export function resumeInvestigation(invId: string) {
  const inv = store.getInvestigation(invId);
  if (!inv) throw new Error('Not found');
  if (controllers.has(invId)) throw new Error('Already running');
  if (inv.status === 'completed') throw new Error('Investigation already completed');
  const gr = guardrailStatus(invId);
  if (gr.tripped) throw new Error(`Guardrail still exceeded: ${gr.tripped}. Raise the limit first.`);
  if (inv.stage === 'planning') { void drive(invId, 'plan'); return; }
  void drive(invId, 'run');
}

/** Called at boot: anything marked running was interrupted by a restart. */
export function recoverInterrupted() {
  for (const inv of store.listInvestigations()) {
    if (inv.status === 'running' || inv.status === 'planning') {
      for (const t of store.listTasks(inv.id)) if (t.status === 'running') store.updateTask(t.id, { status: 'cancelled', error: 'Interrupted by server restart' });
      store.updateInvestigation(inv.id, { status: 'paused', error: 'Interrupted by a server restart — resume to continue.' });
    }
  }
}

/** Re-run synthesis on a completed investigation (e.g. after adding notes). */
export function resynthesize(invId: string) {
  const inv = store.getInvestigation(invId);
  if (!inv) throw new Error('Not found');
  if (controllers.has(invId)) throw new Error('Busy');
  store.createTask({ investigationId: invId, stage: 'synthesis', roleId: 'synthesizer', agentId: inv.plan?.synthesizerAgentId ?? inv.config.synthesizerAgentId, title: 'Re-synthesize the research dossier', instructions: 'Produce an updated dossier reflecting all current findings, critiques, hypotheses and notebook entries.' });
  store.updateInvestigation(invId, { stage: 'synthesis', status: 'paused' });
  void drive(invId, 'run');
}
