// Types for sdk/client.mjs (the AXIOM HTTP client).

export interface RunTask { id?: string; agent: string; prompt: string; system?: string; sessionId?: string | null }
export interface RunUsage { inputTokens: number; outputTokens: number; costUsd: number }
export interface RunResult {
  id: string; ok: boolean; agent: string; provider: string; text: string; sessionId: string | null;
  usage: RunUsage; ms: number; error?: string; code?: string; handedOffFrom: string[];
}
export type RunEvent =
  | { type: 'start'; task: string; agent: string }
  | { type: 'text'; task: string; agent: string; delta: string }
  | { type: 'status'; task: string; agent: string; message: string }
  | { type: 'handoff'; task: string; from: string; to: string; reason: string }
  | { type: 'result'; task: string; result: RunResult }
  | { type: 'race'; winner: string | null };

/** API keys for one request (memory only, never stored). Billed per token: needs plan: 'paid'. */
export interface ApiKeys { anthropic?: string; openai?: string; gemini?: string }
interface RunCommon {
  mode?: 'all' | 'race';
  fallback?: boolean;
  /** Plan for this request only; default is each agent's own plan. 'paid' lets agents use API keys and bills per use. */
  plan?: 'free' | 'paid';
  keys?: ApiKeys;
}
export type RunRequest =
  | ({ tasks: RunTask[] } & RunCommon)
  | ({ prompt: string; agents?: 'all' | string[]; system?: string } & RunCommon);

export type InvestigationStatus = 'draft' | 'planning' | 'awaiting_approval' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | (string & {});

export class AxiomError extends Error { status: number }

export class AxiomClient {
  /** keys + plan: 'paid' apply to every run() / stream() / fanOut() / race() call of this client. */
  constructor(opts?: { url?: string; fetch?: typeof fetch; plan?: 'free' | 'paid'; keys?: ApiKeys });
  readonly url: string;
  request<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  health(): Promise<{ ok: boolean; version: string; time: string }>;
  agents(): Promise<any[]>;
  providers(): Promise<any[]>;
  quota(): Promise<{ plan: 'free' | 'paid'; resting: { provider: string; until: string; reason: string }[] }>;

  run(req: RunRequest & { mode?: 'all' }, opts?: { signal?: AbortSignal }): Promise<{ results: RunResult[] }>;
  run(req: RunRequest & { mode: 'race' }, opts?: { signal?: AbortSignal }): Promise<{ winner: RunResult | null; results: RunResult[] }>;
  fanOut(prompt: string, agents?: 'all' | string[], opts?: { system?: string } & RunCommon): Promise<RunResult[]>;
  race(tasks: RunTask[], opts?: Omit<RunCommon, 'mode'>): Promise<{ winner: RunResult | null; results: RunResult[] }>;
  stream(req: RunRequest, opts?: { signal?: AbortSignal }): AsyncGenerator<RunEvent>;

  projects(): Promise<any[]>;
  createProject(title: string, description?: string): Promise<{ id: string; title: string }>;
  investigate(opts: { projectId: string; question: string; agents?: string[]; director?: string; synthesizer?: string; strategy?: string; kind?: string; reviewRounds?: number }): Promise<{ id: string; status: InvestigationStatus }>;
  investigation(id: string): Promise<{ investigation: { id: string; status: InvestigationStatus; plan?: unknown }; [k: string]: any }>;
  approve(id: string, plan?: unknown): Promise<{ ok: true }>;
  stop(id: string): Promise<{ ok: boolean }>;
  resume(id: string): Promise<{ ok: true }>;
  dossier(id: string): Promise<string>;
  waitFor(id: string, opts?: { until?: InvestigationStatus[]; intervalMs?: number; timeoutMs?: number; signal?: AbortSignal; onStatus?: (status: InvestigationStatus, data: any) => void }): Promise<{ investigation: { id: string; status: InvestigationStatus }; [k: string]: any }>;
}
