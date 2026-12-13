// AXIOM developer SDK (in-process). Run several AI agents in parallel from your own code: no server,
// no MCP. Agents are the provider CLIs you are already logged in to (Claude Code, Codex, Antigravity)
// and local Ollama models, plus any function you register yourself.
//
//   import { createAxiom } from 'axiom/sdk';
//   const ax = await createAxiom();                       // detects logged-in CLIs + Ollama
//   const answers = await ax.fanOut('Explain CRDTs in 3 bullets');
//   const { winner } = await ax.race([{ agent: 'claude', prompt: '…' }, { agent: 'local-llama', prompt: '…' }]);
//
// Free plan by default: billed API-key logins are refused, and an agent whose quota is used up rests
// while its task moves to another agent. See README "Developer SDK".
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentConfig, Plan, ProviderId, ProviderInfo } from '../shared/types.ts';
import type { AgentEvent, AgentResult, AgentTurn, AgentTurnContext, ResearchAgent } from '../server/agents/types.ts';
import type { ApiKeys } from '../server/agents/keys.ts';
import type { Member, Swarm as SwarmT, SwarmEvent, SwarmOptions, SwarmResult, SwarmTask, SwarmUsage } from '../server/swarm.ts';

export type { ApiKeys, Plan, ProviderId, ProviderInfo, SwarmEvent, SwarmOptions, SwarmResult, SwarmTask, SwarmUsage, ResearchAgent, AgentEvent };

/** A provider-backed agent. */
export interface AgentSpec {
  provider: ProviderId;
  /** Pool id used in tasks. Default: a short name for the provider ("claude", "codex", "gemini", "local-llama"). */
  id?: string;
  name?: string;
  model?: string | null;
  /** Per-call timeout. Default 300 s (600 s for Codex and Antigravity). */
  timeoutSec?: number;
  /** Calls to this agent at once. Default 1 (2 for Claude and Codex). */
  maxConcurrent?: number;
  /** Reasoning effort, for providers that take one (Codex). */
  effort?: string | null;
  /** Overrides the SDK-wide plan for this agent. */
  plan?: Plan;
  /** API key for this agent's provider (Anthropic for claude-code, OpenAI for codex, Gemini for antigravity).
   *  Billed per token by the provider, so the agent must be on the Paid plan. Kept in memory only. */
  apiKey?: string;
}

/** Your own agent: any function that turns a prompt into text (another model API, a local tool, …). */
export interface CustomAgentSpec {
  id: string;
  name?: string;
  maxConcurrent?: number;
  timeoutSec?: number;
  /** Return the answer, or yield it in pieces to stream. */
  run: (input: { prompt: string; system: string; sessionId: string | null; signal: AbortSignal }) => Promise<string> | AsyncIterable<string>;
}

export interface AxiomOptions {
  /** 'auto' (default): every provider that is installed and logged in. Or a list of providers / specs. */
  agents?: 'auto' | (ProviderId | AgentSpec | CustomAgentSpec)[];
  /** 'free' (default): only subscriptions, free tiers and local models; billed API-key logins are refused.
   *  'paid': agents may use API keys (from `keys`, an agent's `apiKey`, or the environment) and are billed per use. */
  plan?: Plan;
  /** API keys for paid agents: { anthropic, openai, gemini }. Used only by agents on the Paid plan; kept in memory, never written to disk, redacted from output. */
  keys?: ApiKeys;
  /** Where AXIOM keeps quota rest state, Ollama sessions and agent workspaces. Default ~/.axiom. */
  dataDir?: string;
  /** Agent calls running at once across all agents. Default 4. */
  concurrency?: number;
  /** Hand a task to another agent when its agent's quota is used up or its login would bill. Default true. */
  fallback?: boolean;
}

export interface AgentHandle {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly model: string | null;
  /** The plan this agent runs on. */
  readonly plan: Plan;
  /** Where its credentials come from: an API key you passed in code, a key in the environment (paid only), or its own CLI login. */
  readonly credentials: 'key' | 'environment' | 'login';
  /** One prompt to this agent. Never throws for a provider failure: check result.ok. */
  ask(prompt: string, opts?: { system?: string; sessionId?: string | null; signal?: AbortSignal; fallback?: boolean }): Promise<SwarmResult>;
  /** Streams this agent's answer as events. */
  stream(prompt: string, opts?: { system?: string; sessionId?: string | null; signal?: AbortSignal }): AsyncGenerator<SwarmEvent>;
}

export interface Axiom {
  /** Agents in the pool. */
  readonly agents: AgentHandle[];
  agent(id: string): AgentHandle;
  /** Adds a provider agent or your own function to the pool. */
  add(spec: ProviderId | AgentSpec | CustomAgentSpec): AgentHandle;
  /** Installed providers, their login state and models. */
  providers(refresh?: boolean): Promise<ProviderInfo[]>;
  /** Every task at once. Results keep the task order; failed tasks have ok: false. */
  all(tasks: SwarmTask[], opts?: SwarmOptions): Promise<SwarmResult[]>;
  /** Same prompt to several agents in parallel (default: all of them). */
  fanOut(prompt: string, agents?: string[], opts?: SwarmOptions & { system?: string }): Promise<SwarmResult[]>;
  /** First successful answer wins; the other calls are cancelled. */
  race(tasks: SwarmTask[], opts?: SwarmOptions): Promise<{ winner: SwarmResult | null; results: SwarmResult[] }>;
  /** One prompt per item, spread round-robin across the agents, in parallel. */
  map<T>(items: T[], toPrompt: (item: T, i: number) => string | Omit<SwarmTask, 'agent'>, agents?: string[], opts?: SwarmOptions): Promise<SwarmResult[]>;
  /** Like all(), yielding text deltas, handoffs and results as they happen. */
  stream(tasks: SwarmTask[], opts?: SwarmOptions): AsyncGenerator<SwarmEvent>;
  /** Providers resting after their quota ran out, and until when. */
  resting(): { provider: string; until: string; reason: string }[];
  /** Total usage of this Axiom instance so far, per agent. */
  usage(): Record<string, SwarmUsage & { calls: number }>;
}

const SHORT: Record<ProviderId, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'gemini', ollama: 'local-llama' };
const NAME: Record<ProviderId, string> = { 'claude-code': 'Claude', codex: 'Codex', antigravity: 'Gemini', ollama: 'Local model' };
const PROVIDER_IDS = Object.keys(SHORT) as ProviderId[];
const isCustom = (s: unknown): s is CustomAgentSpec => typeof s === 'object' && s !== null && typeof (s as any).run === 'function';

function customAgent(spec: CustomAgentSpec): ResearchAgent {
  const controllers = new Map<string, AbortController>();
  const agent: ResearchAgent = {
    id: spec.id, provider: 'custom' as ProviderId, model: null,
    async *stream(turn: AgentTurn, ctx: AgentTurnContext): AsyncIterable<AgentEvent> {
      const ctl = new AbortController();
      controllers.set(turn.taskId, ctl);
      const signal = AbortSignal.any([ctx.signal, ctl.signal]);
      try {
        const out = spec.run({ prompt: turn.prompt, system: turn.system, sessionId: turn.sessionId ?? null, signal });
        let text = '';
        if (typeof (out as any)?.[Symbol.asyncIterator] === 'function') {
          for await (const d of out as AsyncIterable<string>) { text += d; yield { type: 'text', delta: String(d) }; }
        } else { text = String(await out); yield { type: 'text', delta: text }; }
        yield { type: 'done', text, sessionId: turn.sessionId ?? null };
      } catch (e: any) {
        yield { type: 'error', message: String(e?.message ?? e), retryable: false, code: e?.code };
      } finally { controllers.delete(turn.taskId); }
    },
    async execute(turn, ctx): Promise<AgentResult> {
      const { collect } = await import('../server/agents/types.ts');
      return collect(agent.stream(turn, ctx));
    },
    getCapabilities: () => ({ streaming: 'tokens', sessions: false, structuredOutput: false, cancellation: true, usageReporting: 'none', images: false, notes: ['Your own function'] }),
    getStatus: async () => ({ ok: true, detail: 'custom function' }),
    async cancel(key) { controllers.get(key)?.abort(); },
  };
  return agent;
}

/** Creates an Axiom instance: a pool of agents you can run in parallel. */
export async function createAxiom(opts: AxiomOptions = {}): Promise<Axiom> {
  // The data dir must be fixed before AXIOM's modules open their database.
  process.env.AXIOM_DATA_DIR ??= resolve((opts.dataDir ?? join(homedir(), '.axiom')).replace(/^~(?=\/|$)/, homedir()));
  const [{ Swarm }, registry, quota, keys, { PROVIDER_KEY_ENV }] = await Promise.all([
    import('../server/swarm.ts'),
    import('../server/agents/registry.ts'),
    import('../server/agents/quota.ts'),
    import('../server/agents/keys.ts'),
    import('../server/env.ts'),
  ]);
  // Check every key up front, so a typo fails here rather than on the first call.
  for (const [k, v] of Object.entries(opts.keys ?? {})) {
    if (!(k in keys.KEY_TARGETS)) throw new Error(`Unknown key "${k}". Use anthropic, openai or gemini.`);
    if (v !== undefined) keys.checkKey(k as keyof typeof keys.KEY_TARGETS, v);
  }
  const plan: Plan = opts.plan ?? 'free';
  const totals: Record<string, SwarmUsage & { calls: number }> = {};
  const swarmOpts: SwarmOptions = {
    fallback: opts.fallback ?? true,
    concurrency: opts.concurrency ?? 4,
    onUsage: (id, u) => {
      const t = (totals[id] ??= { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 });
      t.inputTokens += u.inputTokens; t.outputTokens += u.outputTokens; t.costUsd += u.costUsd; t.calls++;
    },
  };
  const swarm: SwarmT = new Swarm([], swarmOpts);
  const handles = new Map<string, AgentHandle>();
  let detected: ProviderInfo[] | null = null;
  const providers = async (refresh = false) => (detected = await registry.detectProviders(refresh || !detected));
  const withDefaults = (o?: SwarmOptions): SwarmOptions => ({ ...swarmOpts, ...o, onUsage: (id, u) => { swarmOpts.onUsage!(id, u); o?.onUsage?.(id, u); } });

  const credentials = (c: AgentConfig): AgentHandle['credentials'] =>
    quota.planFor(c) !== 'paid' ? 'login' : keys.hasAgentKey(c) ? 'key' : (PROVIDER_KEY_ENV[c.provider] ?? []).some(e => process.env[e]?.trim()) ? 'environment' : 'login';
  const handle = (m: Member): AgentHandle => ({
    id: m.config.id, name: m.config.name, provider: m.config.provider, model: m.config.model ?? null,
    plan: quota.planFor(m.config), credentials: credentials(m.config),
    ask: async (prompt, o = {}) => (await swarm.all([{ id: m.config.id, agent: m.config.id, prompt, system: o.system, sessionId: o.sessionId }], withDefaults(o)))[0],
    stream: (prompt, o = {}) => swarm.stream([{ id: m.config.id, agent: m.config.id, prompt, system: o.system, sessionId: o.sessionId }], withDefaults(o)),
  });

  const add = (raw: ProviderId | AgentSpec | CustomAgentSpec): AgentHandle => {
    let member: Member;
    const base = { enabled: true, maxSteps: 1, color: '#7c8cff', defaultRole: null, createdAt: new Date().toISOString() };
    if (isCustom(raw)) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(raw.id)) throw new Error(`Agent id "${raw.id}": use 1-40 letters, digits, - or _`);
      const config: AgentConfig = { ...base, id: raw.id, name: raw.name ?? raw.id, provider: `custom:${raw.id}` as ProviderId, model: null, timeoutSec: raw.timeoutSec ?? 300, maxConcurrent: raw.maxConcurrent ?? 4, effort: null, plan: 'free' };
      member = { config, agent: customAgent(raw) };
    } else {
      const spec: AgentSpec = typeof raw === 'string' ? { provider: raw } : raw;
      const factory = registry.PROVIDERS[spec.provider];
      if (!factory) throw new Error(`Unknown provider "${spec.provider}". Use one of: ${PROVIDER_IDS.join(', ')}, or pass { id, run } for your own agent.`);
      const id = spec.id ?? SHORT[spec.provider];
      const slow = spec.provider === 'codex' || spec.provider === 'antigravity';
      let model = spec.model ?? null;
      if (model === null && spec.provider === 'ollama') {
        const ms = detected?.find(p => p.id === 'ollama')?.models ?? [];
        model = ms.find(x => /llama|qwen|mistral|gemma/.test(x)) ?? ms[0] ?? null;
        if (!model) throw new Error('Ollama: pass a model, e.g. { provider: "ollama", model: "llama3.1:8b" } (no local models found).');
      }
      const config: AgentConfig = {
        ...base, id, name: spec.name ?? (spec.provider === 'ollama' && model ? `${NAME.ollama} (${model})` : NAME[spec.provider]),
        provider: spec.provider, model, timeoutSec: spec.timeoutSec ?? (slow ? 600 : 300),
        maxConcurrent: spec.maxConcurrent ?? (spec.provider === 'claude-code' || spec.provider === 'codex' ? 2 : 1),
        effort: spec.effort ?? null, plan: spec.plan ?? plan,
      };
      const keyName = keys.keyNameFor(spec.provider);
      const key = spec.apiKey ?? (keyName && config.plan === 'paid' ? opts.keys?.[keyName] : undefined);
      if (key !== undefined) {
        if (!keyName) throw new Error(`${config.name} runs locally and does not use an API key.`);
        if (config.plan !== 'paid') throw new Error(`${config.name}: an API key is billed per token by the provider, so this agent needs the Paid plan. Pass plan: 'paid' on the agent or to createAxiom().`);
        keys.setAgentKey(config, key);
      }
      member = { config, agent: factory.create(config) };
    }
    if (swarm.member(member.config.id)) throw new Error(`Agent id "${member.config.id}" is already in the pool; pass a different id.`);
    swarm.add(member);
    const h = handle(member);
    handles.set(member.config.id, h);
    return h;
  };

  // Detection is needed for 'auto' and for picking an Ollama model.
  const list = opts.agents ?? 'auto';
  if (list === 'auto' || list.some(a => a === 'ollama' || (typeof a === 'object' && !isCustom(a) && a.provider === 'ollama' && !a.model))) await providers(true);
  if (list === 'auto') {
    for (const p of detected!) {
      if (!(p.id in SHORT)) continue;
      // An installed CLI that is not logged in can still run with a key you passed (Paid plan only).
      const kn = keys.keyNameFor(p.id);
      const keyed = plan === 'paid' && !!kn && !!opts.keys?.[kn] && !!p.binary;
      if (p.available || keyed) add(p.id === 'antigravity' ? { provider: p.id, model: p.models[0] ?? null } : p.id);
    }
  } else for (const a of list) add(a);
  if (opts.keys && Object.values(opts.keys).some(Boolean) && ![...handles.values()].some(h => h.credentials === 'key')) {
    throw new Error(plan === 'paid'
      ? 'API keys were given, but no agent in the pool uses them (is the matching CLI installed?).'
      : "API keys were given, but the plan is Free. Keys are billed per token, so pass plan: 'paid' to createAxiom() (or to the agents that should use them).");
  }

  return {
    get agents() { return [...handles.values()]; },
    agent(id) { const h = handles.get(id); if (!h) throw new Error(`No agent "${id}". Pool: ${[...handles.keys()].join(', ') || 'empty'}`); return h; },
    add,
    providers,
    all: (t, o) => swarm.all(t, withDefaults(o)),
    fanOut: (p, a, o) => swarm.fanOut(p, a, { ...withDefaults(o), system: o?.system }),
    race: (t, o) => swarm.race(t, withDefaults(o)),
    map: (items, fn, a, o) => swarm.map(items, fn, a, withDefaults(o)),
    stream: (t, o) => swarm.stream(t, withDefaults(o)),
    resting: () => quota.restingProviders().map(r => ({ provider: r.provider, until: r.until, reason: r.reason })),
    usage: () => structuredClone(totals),
  };
}
