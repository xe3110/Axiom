import type { AgentCapabilities, AgentConfig, ProviderId } from '../../shared/types.ts';

/** One conversational turn sent to an agent. The orchestrator never sees provider specifics. */
export interface AgentTurn {
  taskId: string;
  /** Role / system instructions. Sent on the first turn of a session (providers without system prompts get it inline). */
  system: string;
  prompt: string;
  /** Provider session to continue, if any. */
  sessionId?: string | null;
}

export interface AgentTurnContext {
  signal: AbortSignal;
  timeoutMs: number;
}

export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'status'; message: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { type: 'done'; text: string; sessionId: string | null }
  | { type: 'error'; message: string; retryable: boolean; code?: string };

export interface AgentResult {
  text: string;
  sessionId: string | null;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

export interface AgentStatus { ok: boolean; detail: string }

export interface ResearchAgent {
  id: string;
  provider: ProviderId;
  model?: string | null;
  execute(task: AgentTurn, context: AgentTurnContext): Promise<AgentResult>;
  stream(task: AgentTurn, context: AgentTurnContext): AsyncIterable<AgentEvent>;
  getCapabilities(): AgentCapabilities;
  getStatus(): Promise<AgentStatus>;
  cancel(sessionId: string): Promise<void>;
}

export class AgentError extends Error {
  constructor(message: string, public retryable: boolean, public code?: string) { super(message); }
}

export interface ProviderFactory {
  id: ProviderId;
  name: string;
  kind: 'cli' | 'http';
  capabilities: AgentCapabilities;
  detect(): Promise<{ available: boolean; detail: string; binary?: string; models: string[]; login?: 'subscription' | 'api-key' | null }>;
  create(config: AgentConfig): ResearchAgent;
}

/** Collects a stream into a result; shared by all adapters' execute(). */
export async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentResult> {
  let text = '', sessionId: string | null = null;
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  for await (const e of events) {
    if (e.type === 'session') sessionId = e.sessionId;
    else if (e.type === 'text') text += e.delta;
    else if (e.type === 'usage') { usage.inputTokens += e.inputTokens ?? 0; usage.outputTokens += e.outputTokens ?? 0; usage.costUsd += e.costUsd ?? 0; }
    else if (e.type === 'done') { text = e.text || text; sessionId = e.sessionId ?? sessionId; }
    else if (e.type === 'error') throw new AgentError(e.message, e.retryable, e.code);
  }
  return { text, sessionId, usage };
}
