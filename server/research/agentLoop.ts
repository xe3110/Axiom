// The Code Mode agent loop: prompt → agent writes a program → sandbox executes it against the
// typed runtime → results go back to the agent → … until the task's required output exists.
import type { ResearchTask } from '../../shared/types.ts';
import * as store from '../store.ts';
import { publish, activity } from '../bus.ts';
import { instantiate, withSlot } from '../agents/registry.ts';
import { AgentError, type AgentEvent } from '../agents/types.ts';
import { executeProgram } from '../runtime/sandbox.ts';
import { agentFunctionNames } from '../runtime/runtime.ts';
import { newScratch, type CallContext, type TaskScratch } from '../runtime/types.ts';
import { hooks } from '../runtime/functions.ts';
import { taskContext } from './context.ts';
import { getStrategy, DISCIPLINE_LENSES } from './strategies.ts';
import { systemPrompt, initialPrompt, executionReport, extractProgram, NO_PROGRAM } from './prompts.ts';
import { redact } from '../security.ts';
import { all } from '../db.ts';
import { guardrailStatus, restartDecision, recordRestart, supervisor } from './guardrails.ts';
import type { LabMessage, ProviderId } from '../../shared/types.ts';
import { classifyLimit, markExhausted, restFor } from '../agents/quota.ts';
import { isRateLimit } from '../agents/process.ts';

/** Tasks that stopped because their agent cannot run for free right now (quota used up, or a billed login). The orchestrator hands these to another agent. */
export const handoffNeeded = new Map<string, string>();

const fmtUntil = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Throws QUOTA if the provider is resting; never calls a provider whose free allowance is used up. */
function assertNotResting(provider: ProviderId, name: string) {
  const rest = restFor(provider);
  if (rest) throw new AgentError(`${name}'s provider quota is used up until ${fmtUntil(rest.until)} (${rest.reason.slice(0, 160)})`, false, 'QUOTA');
}

/** Turns a provider limit error into a rest period when it means the allowance is used up. Returns the QUOTA error to throw, or null for a brief limit. */
function quotaError(provider: ProviderId, name: string, msg: string, ctx: { investigationId?: string; projectId?: string }) {
  if (!isRateLimit(msg)) return null;
  const c = classifyLimit(msg);
  if (!c.exhausted) return null;
  const rest = markExhausted(provider, c.until, msg);
  activity('provider.resting', `${name}: free quota used up. AXIOM will not call ${provider} until ${fmtUntil(rest.until)}.`, { ...ctx, data: { provider, until: rest.until } });
  return new AgentError(`${name}'s provider quota is used up until ${fmtUntil(rest.until)}: ${msg.slice(0, 300)}`, false, 'QUOTA');
}

/** Formats queued lab messages so the agent sees them at the top of its next prompt. */
function messageBlock(msgs: LabMessage[]) {
  if (!msgs.length) return '';
  const who = (id: string) => (id === 'lead' ? 'the research lead (the human running this lab)' : `agent ${id}`);
  return `MESSAGES FOR YOU (${msgs.length}) — read these first; they may change what you should do:\n` +
    msgs.map(m => `- [${m.id}] from ${who(m.from)}${m.to === 'all' ? ' to everyone' : ''}: ${m.body}`).join('\n') +
    '\nYou can reply with axiom.sendMessage({ to, body }) if your stage allows it.\n\n---\n\n';
}

const REQUIREMENT: Record<string, string> = {
  planning: 'Required: axiom.submitResearchPlan, then axiom.completeResearchTask.',
  investigation: 'Required: at least one axiom.publishFinding, then axiom.completeResearchTask.',
  review: 'Required: one axiom.submitCritique per finding under review, then axiom.completeResearchTask.',
  revision: 'Required: axiom.reviseFinding for each critiqued finding of yours, then axiom.completeResearchTask.',
  synthesis: 'Required: axiom.updateResearchDossier, then axiom.completeResearchTask.',
};

/** Rebuilds per-task scratch state from the database so a resumed task knows what it already produced. */
function restoreScratch(task: ResearchTask): TaskScratch {
  const s = newScratch();
  s.published = all('SELECT id FROM findings WHERE task_id = ? AND change_type = ?', task.id, 'original').map(r => r.id);
  s.critiques = all('SELECT id FROM critiques WHERE task_id = ?', task.id).map(r => r.id);
  s.revisions = all("SELECT id FROM findings WHERE task_id = ? AND change_type != 'original'", task.id).map(r => r.id);
  s.dossier = all('SELECT id FROM dossiers WHERE investigation_id = ? AND created_at >= ? ORDER BY version DESC LIMIT 1', task.investigationId, task.createdAt)[0]?.id;
  s.plan = task.stage === 'planning' && !!store.getInvestigation(task.investigationId)?.plan;
  return s;
}

function hasRequiredOutput(stage: string, s: TaskScratch) {
  return { planning: !!s.plan, investigation: s.published.length > 0, review: s.critiques.length > 0, revision: s.revisions.length > 0, synthesis: !!s.dossier }[stage] ?? false;
}

async function sleep(ms: number, signal: AbortSignal) {
  await new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('cancelled')); }, { once: true });
  });
}

export async function runAgentTask(taskId: string, signal: AbortSignal): Promise<ResearchTask> {
  let task = store.getTask(taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (task.status === 'completed') return task;
  const inv = store.getInvestigation(task.investigationId)!;
  const role = store.getRole(task.roleId) ?? store.getRole('evidence')!;
  const { config, agent } = instantiate(task.agentId);
  if (!config.enabled) {
    return store.updateTask(taskId, { status: 'failed', error: `Agent ${config.id} is disabled`, completedAt: new Date().toISOString() });
  }
  const strategy = getStrategy(inv.strategy);

  return withSlot(config, signal, async () => {
    task = store.updateTask(taskId, { status: 'running', attempt: task!.attempt + 1, error: null, startedAt: new Date().toISOString(), step: 0 });
    activity('task.started', `${config.name} started “${task.title}” (${task.stage})`, { investigationId: inv.id, projectId: inv.projectId, data: { taskId } });

    const scratch = restoreScratch(task);
    const ctx: CallContext = {
      principal: { kind: 'agent', agentId: config.id, roleId: role.id, taskId, investigationId: inv.id, projectId: inv.projectId, stage: task.stage },
      scratch, signal,
    };
    const functions = agentFunctionNames(role.id, task.stage);
    const system = systemPrompt(role, task.stage, strategy, config.maxSteps);

    let extra = '';
    if (task.attempt > 1 && hasRequiredOutput(task.stage, scratch)) extra = 'NOTE: this task was interrupted and is being resumed. Work you already published is listed in the context; continue from there.';
    let prompt = initialPrompt(taskContext(taskId), extra);
    // Handoff on resume: continue the provider session the interrupted attempt was using.
    let sessionId: string | null = task.attempt > 1 ? (store.getTaskRow(taskId)?.session_id ?? null) : null;
    if (sessionId) activity('agent.handoff', `${config.name} resumes its previous provider session for “${task.title}”`, { investigationId: inv.id, projectId: inv.projectId, data: { agentId: config.id, taskId } });
    let invalidReplies = 0;

    try {
      for (let step = 1; step <= config.maxSteps; step++) {
        if (signal.aborted) throw new AgentError('cancelled', false, 'CANCELLED');
        const gr = guardrailStatus(inv.id);
        if (gr.tripped) { supervisor.pause?.(inv.id, `Guardrail: ${gr.tripped}`); throw new AgentError(`Guardrail: ${gr.tripped}`, false, 'CANCELLED'); }
        const inbox = store.pendingMessagesFor(inv.id, config.id);
        if (inbox.length) prompt = messageBlock(inbox) + prompt;
        store.updateTask(taskId, { step });
        store.addTurn(taskId, config.id, inv.id, step, 'prompt', step === 1 ? `[system prompt: ${system.length} chars]\n\n${prompt}` : prompt);

        // ---- one agent turn, with retry on transient provider errors ----
        let text = '';
        for (let attempt = 1; ; attempt++) {
          try {
            assertNotResting(config.provider, config.name);
            text = '';
            for await (const e of agent.stream({ taskId, system, prompt, sessionId }, { signal, timeoutMs: config.timeoutSec * 1000 }) as AsyncIterable<AgentEvent>) {
              if (e.type === 'session') { sessionId = e.sessionId; store.updateTask(taskId, { sessionId }); }
              else if (e.type === 'text') { text += e.delta; publish({ type: 'agent.delta', investigationId: inv.id, taskId, agentId: config.id, step, text: e.delta, channel: 'text' }); }
              else if (e.type === 'thinking') publish({ type: 'agent.delta', investigationId: inv.id, taskId, agentId: config.id, step, text: e.delta, channel: 'thinking' });
              else if (e.type === 'usage') store.recordUsage(config.id, taskId, inv.id, e);
              else if (e.type === 'done') text = e.text || text;
              else if (e.type === 'error') throw new AgentError(e.message, e.retryable, e.code);
            }
            break;
          } catch (err: any) {
            const ae = err instanceof AgentError ? err : new AgentError(String(err?.message ?? err), false);
            if (ae.code === 'CANCELLED' || signal.aborted) throw ae;
            if (ae.code === 'QUOTA' || ae.code === 'BILLING') throw ae;
            // Free loop: a used-up allowance is not retried; the provider rests and the task is handed off.
            const quota = quotaError(config.provider, config.name, ae.message, { investigationId: inv.id, projectId: inv.projectId });
            if (quota) throw quota;
            if (!ae.retryable) throw ae;
            // Supervisor: restart the agent (same provider session) unless the restart budget is spent or it is crash-looping.
            const decision = restartDecision(inv.id, config.id);
            if (!decision.allowed) throw new AgentError(`${ae.message} — not restarting: ${decision.reason}`, false, ae.code);
            const wait = ae.code === 'RATE_LIMIT' ? 30_000 : 4_000 * attempt;
            recordRestart(inv, config.id, taskId, ae.message, wait / 1000);
            await sleep(wait, signal);
          }
        }
        store.addTurn(taskId, config.id, inv.id, step, 'response', redact(text));
        // Acknowledge delivery only once the provider has returned a reply to the prompt that carried the messages.
        if (inbox.length) {
          store.markDelivered(inbox.map(m => m.id), config.id, taskId, inv.id);
          activity('message.delivered', `${inbox.length} message(s) delivered to ${config.name}`, { investigationId: inv.id, projectId: inv.projectId, data: { agentId: config.id, messageIds: inbox.map(m => m.id) } });
        }

        // ---- execute the program ----
        const program = extractProgram(text);
        const remaining = config.maxSteps - step;
        if (!program) {
          invalidReplies++;
          if (invalidReplies >= 3) throw new AgentError('Agent did not produce an executable axiom program after 3 replies', false, 'PROTOCOL');
          prompt = NO_PROGRAM(remaining);
          store.addTurn(taskId, config.id, inv.id, step, 'error', prompt);
          continue;
        }
        const result = await executeProgram(program, functions, ctx);
        const report = executionReport(step, result, remaining, { completed: scratch.completed, requirement: REQUIREMENT[task.stage] ?? '', halfway: !hasRequiredOutput(task.stage, scratch) && step >= Math.ceil(config.maxSteps / 2) });
        store.addTurn(taskId, config.id, inv.id, step, 'execution', redact(report));
        if (scratch.completed) break;
        prompt = report;
      }

      if (!scratch.completed) {
        if (hasRequiredOutput(task.stage, scratch)) {
          scratch.summary = `(Auto-completed: ${config.name} produced the required output but reached its ${config.maxSteps}-program limit without calling completeResearchTask.)`;
        } else {
          throw new AgentError(`Reached the ${config.maxSteps}-program limit without producing the required output`, false, 'LIMIT');
        }
      }
      const done = store.updateTask(taskId, { status: 'completed', summary: scratch.summary ?? null, completedAt: new Date().toISOString() });
      activity('task.completed', `${config.name} completed “${task.title}”`, { investigationId: inv.id, projectId: inv.projectId, data: { taskId } });
      return done;
    } catch (err: any) {
      const cancelled = signal.aborted || err?.code === 'CANCELLED';
      const msg = redact(String(err?.message ?? err)).slice(0, 1500);
      if (!cancelled && (err?.code === 'QUOTA' || err?.code === 'BILLING')) handoffNeeded.set(taskId, msg);
      const t = store.updateTask(taskId, { status: cancelled ? 'cancelled' : 'failed', error: cancelled ? 'Cancelled' : msg, completedAt: new Date().toISOString() });
      if (!cancelled) {
        store.addTurn(taskId, config.id, inv.id, t.step, 'error', msg);
        activity('task.failed', `${config.name} failed “${task!.title}”: ${msg.slice(0, 200)}`, { investigationId: inv.id, projectId: inv.projectId, data: { taskId } });
      }
      return t;
    }
  });
}

/** askAgent(): a single plain-text consultation with another agent (no Code Mode, no tools). */
hooks.askAgent = async (fromAgentId, agentId, question, investigationId, signal) => {
  const { config, agent } = instantiate(agentId);
  if (!config.enabled) throw new Error(`Agent ${agentId} is disabled`);
  const inv = store.getInvestigation(investigationId)!;
  assertNotResting(config.provider, config.name);
  const res = await withSlot(config, signal, () => agent.execute({
    taskId: `ask-${investigationId}-${Date.now()}`,
    system: 'You are a research agent being consulted by a colleague in a research lab. Answer the question directly and concisely in plain text (no code, no tools). Say when you are uncertain. Do not invent citations.',
    prompt: `Research question under investigation: ${inv.question}\n\nQuestion from ${fromAgentId}:\n${question}`,
  }, { signal, timeoutMs: config.timeoutSec * 1000 })).catch((e: any) => {
    throw quotaError(config.provider, config.name, String(e?.message ?? e), { investigationId, projectId: inv.projectId }) ?? e;
  });
  store.recordUsage(config.id, null, investigationId, res.usage);
  activity('agent.consulted', `${fromAgentId} consulted ${config.name}`, { investigationId, projectId: inv.projectId, data: { question: question.slice(0, 300), answer: res.text.slice(0, 2000) } });
  return redact(res.text).slice(0, 8000);
};

export { DISCIPLINE_LENSES };
