// Parallel multi-agent runner for developers: send prompts to several agents at once and collect
// their answers. Shared by the in-process SDK (sdk/) and the HTTP endpoint POST /api/run.
// No MCP: agents are reached through their own CLIs / local HTTP (the same adapters the lab uses),
// and results come back as plain values. The free loop applies here too: a provider whose quota is
// used up rests, and with fallback on, its task moves to another agent in the pool.
import type { AgentConfig, ProviderId } from '../shared/types.ts';
import { AgentError, type AgentEvent, type ResearchAgent } from './agents/types.ts';
import { classifyLimit, markExhausted, restFor } from './agents/quota.ts';
import { isRateLimit } from './agents/process.ts';
import { redact } from './security.ts';

export interface Member { config: AgentConfig; agent: ResearchAgent }

export interface SwarmTask {
  /** Optional caller id, echoed back in the result. Defaults to the task's index. */
  id?: string;
  /** Id of the agent that should run it (a pool member). */
  agent: string;
  prompt: string;
  /** System / role instructions for the first turn. */
  system?: string;
  /** Continue an earlier conversation with the same agent (from a previous result's sessionId). */
  sessionId?: string | null;
}

export interface SwarmUsage { inputTokens: number; outputTokens: number; costUsd: number }

export interface SwarmResult {
  id: string;
  ok: boolean;
  /** Agent that produced the answer (after any handoff). */
  agent: string;
  /** Provider id, or custom:<id> for agents you registered yourself. */
  provider: string;
  text: string;
  sessionId: string | null;
  usage: SwarmUsage;
  ms: number;
  error?: string;
  /** QUOTA, BILLING, TIMEOUT, CANCELLED, … */
  code?: string;
  /** Agents that tried this task first and could not run it (quota used up or billed login). */
  handedOffFrom: string[];
}

export type SwarmEvent =
  | { type: 'start'; task: string; agent: string }
  | { type: 'text'; task: string; agent: string; delta: string }
  | { type: 'status'; task: string; agent: string; message: string }
  | { type: 'handoff'; task: string; from: string; to: string; reason: string }
  | { type: 'result'; task: string; result: SwarmResult };

export interface SwarmOptions {
  /** On quota / billed-login refusal, move the task to another pool member. Default true. */
  fallback?: boolean;
  /** Max agent calls running at once across the swarm. Default 4. */
  concurrency?: number;
  signal?: AbortSignal;
  onEvent?: (e: SwarmEvent) => void;
  /** Called after each successful call, e.g. to record usage. */
  onUsage?: (agentId: string, usage: SwarmUsage) => void;
}

class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(public limit: number) {}
  async acquire(signal?: AbortSignal) {
    if (signal?.aborted) throw new AgentError('cancelled', false, 'CANCELLED');
    if (this.active < this.limit) { this.active++; return; }
    await new Promise<void>((res, rej) => {
      const go = () => { signal?.removeEventListener('abort', ab); this.active++; res(); };
      const ab = () => { this.queue = this.queue.filter(q => q !== go); rej(new AgentError('cancelled', false, 'CANCELLED')); };
      this.queue.push(go);
      signal?.addEventListener('abort', ab, { once: true });
    });
  }
  release() { this.active--; this.queue.shift()?.(); }
}

const CANT_RUN = new Set(['QUOTA', 'BILLING']);

/** A pool of agents that run tasks in parallel. Holds the concurrency limits between calls. */
export class Swarm {
  private members = new Map<string, Member>();
  private global: Semaphore;
  private perAgent = new Map<string, Semaphore>();
  private load = new Map<string, number>();

  constructor(members: Member[], private defaults: SwarmOptions = {}) {
    for (const m of members) this.add(m);
    this.global = new Semaphore(defaults.concurrency ?? 4);
  }

  add(m: Member) { this.members.set(m.config.id, m); return this; }
  get ids() { return [...this.members.keys()]; }
  member(id: string) { return this.members.get(id); }

  /** Runs every task at the same time (within the concurrency limits). Never throws for a failed task: check result.ok. */
  async all(tasks: SwarmTask[], opts: SwarmOptions = {}): Promise<SwarmResult[]> {
    const o = { ...this.defaults, ...opts };
    return Promise.all(tasks.map((t, i) => this.runTask({ ...t, id: t.id ?? String(i) }, o)));
  }

  /** Same prompt to several agents in parallel. Default: every agent in the pool. */
  fanOut(prompt: string, agents: string[] = this.ids, opts: SwarmOptions & { system?: string } = {}) {
    return this.all(agents.map(a => ({ id: a, agent: a, prompt, system: opts.system })), opts);
  }

  /** Runs the tasks in parallel and returns the first successful answer; the rest are cancelled. */
  async race(tasks: SwarmTask[], opts: SwarmOptions = {}): Promise<{ winner: SwarmResult | null; results: SwarmResult[] }> {
    const ctl = new AbortController();
    const outer = opts.signal ?? this.defaults.signal;
    const stop = () => ctl.abort();
    outer?.addEventListener('abort', stop, { once: true });
    let winner: SwarmResult | null = null;
    try {
      const results = await Promise.all(tasks.map((t, i) => this.runTask({ ...t, id: t.id ?? String(i) }, { ...this.defaults, ...opts, signal: ctl.signal }).then(r => {
        if (r.ok && !winner) { winner = r; ctl.abort(); }
        return r;
      })));
      return { winner, results };
    } finally { outer?.removeEventListener('abort', stop); }
  }

  /** One prompt per item, spread across the agents round-robin, all in parallel within the limits. Results keep the item order. */
  map<T>(items: T[], toPrompt: (item: T, i: number) => string | Omit<SwarmTask, 'agent'>, agents: string[] = this.ids, opts: SwarmOptions = {}) {
    if (!agents.length) throw new Error('No agents to run on');
    return this.all(items.map((it, i) => {
      const p = toPrompt(it, i);
      return { ...(typeof p === 'string' ? { prompt: p } : p), id: String(i), agent: agents[i % agents.length] };
    }), opts);
  }

  /** Like all(), but yields live events (text deltas, handoffs, results) as they happen. */
  async *stream(tasks: SwarmTask[], opts: SwarmOptions = {}): AsyncGenerator<SwarmEvent> {
    const queue: SwarmEvent[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    const push = (e: SwarmEvent) => { queue.push(e); opts.onEvent?.(e); wake?.(); wake = null; };
    const run = this.all(tasks, { ...opts, onEvent: push }).finally(() => { done = true; wake?.(); });
    while (true) {
      if (queue.length) { yield queue.shift()!; continue; }
      if (done) break;
      await new Promise<void>(r => (wake = r));
    }
    await run;
  }

  // ---------------- internals ----------------

  private slot(c: AgentConfig) {
    let s = this.perAgent.get(c.id);
    if (!s) { s = new Semaphore(Math.max(1, c.maxConcurrent)); this.perAgent.set(c.id, s); }
    s.limit = Math.max(1, c.maxConcurrent);
    return s;
  }

  /** Another pool member that can take a task this agent could not run. Local Ollama models last, then least busy. */
  private substitute(tried: Set<string>, exclude: ProviderId[]): Member | null {
    const cands = [...this.members.values()].filter(m => m.config.enabled && !tried.has(m.config.id) && !exclude.includes(m.config.provider) && !restFor(m.config.provider));
    cands.sort((a, b) => Number(a.config.provider === 'ollama') - Number(b.config.provider === 'ollama') || (this.load.get(a.config.id) ?? 0) - (this.load.get(b.config.id) ?? 0));
    return cands[0] ?? null;
  }

  private async runTask(task: SwarmTask & { id: string }, o: SwarmOptions): Promise<SwarmResult> {
    const started = Date.now();
    const tried = new Set<string>();
    const handedOffFrom: string[] = [];
    const noRun: ProviderId[] = [];
    let m = this.members.get(task.agent);
    const fail = (agent: string, provider: string, error: string, code?: string): SwarmResult =>
      ({ id: task.id, ok: false, agent, provider, text: '', sessionId: null, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, ms: Date.now() - started, error: redact(error).slice(0, 1200), code, handedOffFrom: [...handedOffFrom] });
    const emit = (e: SwarmEvent) => { try { o.onEvent?.(e); } catch { /* listener errors never break a run */ } };
    if (!m) { const r = fail(task.agent, 'unknown', `Unknown agent "${task.agent}". Pool: ${this.ids.join(', ') || 'empty'}`, 'UNKNOWN_AGENT'); emit({ type: 'result', task: task.id, result: r }); return r; }

    let sessionId = task.sessionId ?? null;
    while (true) {
      const { config, agent } = m!;
      tried.add(config.id);
      let res: SwarmResult;
      try {
        if (!config.enabled) throw new AgentError(`${config.name} is disabled`, false, 'DISABLED');
        const rest = restFor(config.provider);
        if (rest) throw new AgentError(`${config.name}'s provider quota is used up until ${rest.until}`, false, 'QUOTA');
        res = { ...(await this.call(task, m!, sessionId, o, emit)), ms: Date.now() - started, handedOffFrom: [...handedOffFrom] };
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        let code: string | undefined = e?.code;
        if (!CANT_RUN.has(code ?? '') && isRateLimit(msg)) {
          const c = classifyLimit(msg);
          if (c.exhausted) { markExhausted(config.provider, c.until, msg); code = 'QUOTA'; }
        }
        res = fail(config.id, config.provider, msg, code ?? (o.signal?.aborted ? 'CANCELLED' : undefined));
      }
      if (res.ok || !CANT_RUN.has(res.code ?? '') || o.fallback === false || o.signal?.aborted) {
        emit({ type: 'result', task: task.id, result: res });
        return res;
      }
      // This agent cannot run for free right now: hand the task to another pool member.
      if (res.code === 'QUOTA') noRun.push(config.provider);
      const next = this.substitute(tried, noRun);
      if (!next) { res.error += ' No other agent in the pool can take this task.'; emit({ type: 'result', task: task.id, result: res }); return res; }
      handedOffFrom.push(config.id);
      emit({ type: 'handoff', task: task.id, from: config.id, to: next.config.id, reason: res.code! });
      m = next;
      sessionId = null; // a session belongs to the provider that created it
    }
  }

  private async call(task: SwarmTask & { id: string }, m: Member, sessionId: string | null, o: SwarmOptions, emit: (e: SwarmEvent) => void): Promise<SwarmResult> {
    const { config, agent } = m;
    const started = Date.now();
    const timeoutMs = config.timeoutSec * 1000;
    const signal = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    await this.global.acquire(o.signal);
    this.load.set(config.id, (this.load.get(config.id) ?? 0) + 1);
    try {
      await this.slot(config).acquire(o.signal);
      try {
        emit({ type: 'start', task: task.id, agent: config.id });
        let text = '', sid = sessionId;
        const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
        const turn = { taskId: `swarm-${task.id}-${Date.now().toString(36)}`, system: task.system ?? '', prompt: task.prompt, sessionId };
        for await (const e of agent.stream(turn, { signal, timeoutMs }) as AsyncIterable<AgentEvent>) {
          if (e.type === 'session') sid = e.sessionId;
          else if (e.type === 'text') { text += e.delta; emit({ type: 'text', task: task.id, agent: config.id, delta: e.delta }); }
          else if (e.type === 'status') emit({ type: 'status', task: task.id, agent: config.id, message: e.message });
          else if (e.type === 'usage') { usage.inputTokens += e.inputTokens ?? 0; usage.outputTokens += e.outputTokens ?? 0; usage.costUsd += e.costUsd ?? 0; }
          else if (e.type === 'done') { text = e.text || text; sid = e.sessionId ?? sid; }
          else if (e.type === 'error') throw new AgentError(e.message, e.retryable, e.code);
        }
        if (signal.aborted) throw new AgentError(o.signal?.aborted ? 'cancelled' : `${config.name} timed out after ${config.timeoutSec}s`, false, o.signal?.aborted ? 'CANCELLED' : 'TIMEOUT');
        o.onUsage?.(config.id, usage);
        return { id: task.id, ok: true, agent: config.id, provider: config.provider, text: redact(text), sessionId: sid, usage, ms: Date.now() - started, handedOffFrom: [] };
      } finally { this.slot(config).release(); }
    } finally {
      this.load.set(config.id, (this.load.get(config.id) ?? 1) - 1);
      this.global.release();
    }
  }
}
