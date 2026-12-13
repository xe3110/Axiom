// Free-loop handoff: when an agent cannot run for free right now (its provider's quota is used up,
// or it is on a billed login), its task moves to another agent that can. Local models go last.
import type { AgentConfig, Investigation, ProviderId, ResearchTask } from '../../shared/types.ts';
import * as store from '../store.ts';
import { activity } from '../bus.ts';
import { detectProviders } from '../agents/registry.ts';
import { restFor } from '../agents/quota.ts';

/** Agents already tried for each task, so a handoff never bounces back. */
const tried = new Map<string, Set<string>>();
/** Tasks no free agent could take (as opposed to tasks that failed on their own). */
export const unassignable = new Set<string>();

export async function pickSubstitute(inv: Investigation, task: ResearchTask, exclude: Set<string>, availableProviders?: Set<ProviderId>): Promise<AgentConfig | null> {
  // Revisions must be written by the finding's own author (the runtime enforces ownership).
  if (task.stage === 'revision') return null;
  const available = availableProviders ?? new Set((await detectProviders()).filter(p => p.available).map(p => p.id));
  const authors = new Set(task.targetFindingIds.map(id => store.getFinding(id)?.agentId).filter(Boolean) as string[]);
  const inThisInvestigation = new Set([...inv.config.agentIds, inv.config.directorAgentId, inv.config.synthesizerAgentId]);
  const load = (id: string) => store.listTasks(inv.id).filter(t => t.agentId === id).length;
  const candidates = store.listAgents().filter(a =>
    a.enabled && !exclude.has(a.id) && available.has(a.provider) && !restFor(a.provider) &&
    !authors.has(a.id)); // a reviewer never reviews its own findings
  candidates.sort((a, b) =>
    Number(a.provider === 'ollama') - Number(b.provider === 'ollama') ||      // local models last
    Number(!inThisInvestigation.has(a.id)) - Number(!inThisInvestigation.has(b.id)) ||
    load(a.id) - load(b.id));
  return candidates[0] ?? null;
}

/** Reassigns the task to a substitute and resets it to pending. Returns the new agent, or null if none can take it. */
export async function handOff(inv: Investigation, task: ResearchTask, why: string, availableProviders?: Set<ProviderId>): Promise<AgentConfig | null> {
  const seen = tried.get(task.id) ?? new Set([task.agentId]);
  seen.add(task.agentId);
  tried.set(task.id, seen);
  const from = store.getAgent(task.agentId);
  const sub = await pickSubstitute(inv, task, seen, availableProviders);
  const fromName = from?.name ?? task.agentId;
  if (!sub) {
    const msg = task.stage === 'revision'
      ? `${fromName} cannot run for free right now, so its revision is skipped; its original findings stand. (${why.slice(0, 200)})`
      : `${fromName} cannot run for free right now and no other agent is free to take “${task.title}”. (${why.slice(0, 200)})`;
    store.updateTask(task.id, { status: 'failed', error: msg, completedAt: new Date().toISOString() });
    unassignable.add(task.id);
    activity('agent.handoff_failed', msg, { investigationId: inv.id, projectId: inv.projectId, data: { taskId: task.id, from: task.agentId } });
    return null;
  }
  unassignable.delete(task.id);
  store.updateTask(task.id, { agentId: sub.id, status: 'pending', error: null, sessionId: null, attempt: 0, step: 0, startedAt: null, completedAt: null });
  activity('agent.handoff', `Free loop: ${fromName} cannot run for free right now. “${task.title}” handed to ${sub.name}.`, {
    investigationId: inv.id, projectId: inv.projectId, data: { taskId: task.id, from: task.agentId, to: sub.id, reason: why.slice(0, 300) },
  });
  return sub;
}

export function forgetHandoffs(taskIds: string[]) { for (const id of taskIds) tried.delete(id); }
