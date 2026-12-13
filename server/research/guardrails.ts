// Guardrails and supervision. Investigation-level limits (turns, running time, cost) pause the
// investigation when reached; per-agent limits (restarts, messages) stop that agent from retrying
// or messaging. Crash-loop ("flap") detection stops restarting an agent that keeps failing.
import { DEFAULT_GUARDRAILS, type Guardrails, type GuardrailStatus, type Investigation } from '../../shared/types.ts';
import * as store from '../store.ts';
import { activity } from '../bus.ts';
import { all, get } from '../db.ts';

export const FLAP_WINDOW_MS = 5 * 60_000;
export const FLAP_MAX = 3;

export const limitsFor = (inv: Investigation): Guardrails => ({ ...DEFAULT_GUARDRAILS, ...(inv.config.guardrails ?? {}) });

function restartsByAgent(investigationId: string, sinceIso?: string): Record<string, number> {
  const rows = all(
    `SELECT json_extract(data_json, '$.agentId') AS agent, COUNT(*) AS n FROM events
     WHERE investigation_id = ? AND type = 'agent.restart'${sinceIso ? ' AND created_at >= ?' : ''} GROUP BY agent`,
    ...[investigationId, sinceIso].filter(Boolean),
  );
  return Object.fromEntries(rows.map(r => [r.agent, r.n]));
}

export function guardrailStatus(investigationId: string): GuardrailStatus {
  const inv = store.getInvestigation(investigationId)!;
  const limits = limitsFor(inv);
  const agentTurns = Number(get("SELECT COUNT(*) AS n FROM agent_turns a JOIN tasks t ON t.id = a.task_id WHERE t.investigation_id = ? AND a.kind = 'response'", investigationId)?.n ?? 0);
  const nowMs = Date.now();
  const durationMs = store.listTasks(investigationId).reduce((sum, t) => {
    if (!t.startedAt) return sum;
    const end = t.status === 'running' ? nowMs : t.completedAt ? Date.parse(t.completedAt) : Date.parse(t.startedAt);
    return sum + Math.max(0, end - Date.parse(t.startedAt));
  }, 0);
  const costUsd = Number(get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage WHERE investigation_id = ?', investigationId)?.c ?? 0);
  const usage = {
    agentTurns, durationMin: Math.round(durationMs / 600) / 100, costUsd: Math.round(costUsd * 10000) / 10000,
    restarts: restartsByAgent(investigationId), messages: store.countMessagesFrom(investigationId),
  };
  let tripped: string | null = null;
  if (limits.maxAgentTurns && usage.agentTurns >= limits.maxAgentTurns) tripped = `agent-turn limit reached (${usage.agentTurns}/${limits.maxAgentTurns})`;
  else if (limits.maxDurationMin && usage.durationMin >= limits.maxDurationMin) tripped = `running-time limit reached (${usage.durationMin.toFixed(1)}/${limits.maxDurationMin} min)`;
  else if (limits.maxCostUsd && usage.costUsd >= limits.maxCostUsd) tripped = `cost limit reached ($${usage.costUsd.toFixed(2)}/$${limits.maxCostUsd})`;
  return { limits, usage, tripped };
}

/** Supervisor decision: may this agent be restarted after a provider failure? */
export function restartDecision(investigationId: string, agentId: string): { allowed: true } | { allowed: false; reason: string } {
  const inv = store.getInvestigation(investigationId)!;
  const { maxRestartsPerAgent } = limitsFor(inv);
  const total = restartsByAgent(investigationId)[agentId] ?? 0;
  if (maxRestartsPerAgent && total >= maxRestartsPerAgent) return { allowed: false, reason: `restart limit reached (${total}/${maxRestartsPerAgent})` };
  const recent = restartsByAgent(investigationId, new Date(Date.now() - FLAP_WINDOW_MS).toISOString())[agentId] ?? 0;
  if (recent >= FLAP_MAX) return { allowed: false, reason: `crash loop detected (${recent} restarts in ${FLAP_WINDOW_MS / 60_000} min)` };
  return { allowed: true };
}

export function recordRestart(inv: Investigation, agentId: string, taskId: string, reason: string, waitSec: number) {
  activity('agent.restart', `Supervisor: restarting ${agentId} in ${waitSec}s, resuming its session — ${reason.slice(0, 160)}`, {
    investigationId: inv.id, projectId: inv.projectId, data: { agentId, taskId },
  });
}

export function updateGuardrails(investigationId: string, patch: Partial<Guardrails>) {
  const inv = store.getInvestigation(investigationId);
  if (!inv) throw new Error('Not found');
  const clean = Object.fromEntries(Object.entries(patch).filter(([k, v]) => k in DEFAULT_GUARDRAILS && Number.isFinite(v) && (v as number) >= 0)) as Partial<Guardrails>;
  store.updateInvestigation(investigationId, { config: { ...inv.config, guardrails: { ...(inv.config.guardrails ?? {}), ...clean } } });
  activity('guardrails.updated', `Guardrails updated: ${Object.entries(clean).map(([k, v]) => `${k}=${v}`).join(', ')}`, { investigationId, projectId: inv.projectId });
  return guardrailStatus(investigationId);
}

/** Set by the orchestrator: pauses an investigation with a reason when a guardrail trips. */
export const supervisor: { pause?: (investigationId: string, reason: string) => void } = {};
