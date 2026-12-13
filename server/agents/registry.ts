// Agent registry: provider detection, agent instances and execution slots.
// The orchestrator only ever sees ResearchAgent; adding a provider means adding a ProviderFactory here.
import type { AgentConfig, ProviderId, ProviderInfo } from '../../shared/types.ts';
import type { ProviderFactory, ResearchAgent } from './types.ts';
import { claudeProvider } from './claude.ts';
import { codexProvider } from './codex.ts';
import { antigravityProvider } from './antigravity.ts';
import { ollamaProvider } from './ollama.ts';
import * as store from '../store.ts';

export const PROVIDERS: Record<ProviderId, ProviderFactory> = {
  'claude-code': claudeProvider,
  codex: codexProvider,
  antigravity: antigravityProvider,
  ollama: ollamaProvider,
};

let cache: { at: number; info: ProviderInfo[] } | null = null;

export async function detectProviders(force = false): Promise<ProviderInfo[]> {
  if (!force && cache && Date.now() - cache.at < 60_000) return cache.info;
  const info = await Promise.all(Object.values(PROVIDERS).map(async p => {
    try {
      const d = await p.detect();
      return { id: p.id, name: p.name, kind: p.kind, capabilities: p.capabilities, ...d };
    } catch (e: any) {
      return { id: p.id, name: p.name, kind: p.kind, capabilities: p.capabilities, available: false, detail: String(e.message), models: [] };
    }
  }));
  cache = { at: Date.now(), info };
  return info;
}

export function instantiate(agentId: string): { config: AgentConfig; agent: ResearchAgent } {
  const config = store.getAgent(agentId);
  if (!config) throw new Error(`Agent ${agentId} is not registered`);
  const factory = PROVIDERS[config.provider];
  if (!factory) throw new Error(`Unknown provider ${config.provider}`);
  return { config, agent: factory.create(config) };
}

// ---------- execution slots ----------
class Semaphore {
  private queue: (() => void)[] = [];
  constructor(public limit: number, private active = 0) {}
  async acquire(signal?: AbortSignal) {
    if (this.active < this.limit) { this.active++; return; }
    await new Promise<void>((res, rej) => {
      const go = () => { signal?.removeEventListener('abort', ab); this.active++; res(); };
      const ab = () => { this.queue = this.queue.filter(q => q !== go); rej(new Error('cancelled')); };
      this.queue.push(go);
      signal?.addEventListener('abort', ab, { once: true });
    });
  }
  release() { this.active--; this.queue.shift()?.(); }
}

const GLOBAL = new Semaphore(Number(process.env.AXIOM_MAX_CONCURRENCY ?? 4));
const perAgent = new Map<string, Semaphore>();

export async function withSlot<T>(config: AgentConfig, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  let s = perAgent.get(config.id);
  if (!s) { s = new Semaphore(config.maxConcurrent); perAgent.set(config.id, s); }
  s.limit = config.maxConcurrent;
  await GLOBAL.acquire(signal);
  try {
    await s.acquire(signal);
    try { return await fn(); } finally { s.release(); }
  } finally { GLOBAL.release(); }
}

const COLORS = ['#e0895a', '#5fb3a1', '#7c8cff', '#d1688f', '#c9b458', '#6aa9e9'];

/** First launch: registers one agent per available provider. Never overwrites user configuration. */
export async function seedAgents() {
  if (store.listAgents().length) return;
  const info = await detectProviders(true);
  const avail = (id: ProviderId) => info.find(p => p.id === id);
  const defs: Omit<AgentConfig, 'createdAt'>[] = [];
  const claude = avail('claude-code');
  if (claude) defs.push({ id: 'claude', name: 'Claude', provider: 'claude-code', model: 'sonnet', defaultRole: 'director', enabled: claude.available, timeoutSec: 420, maxSteps: 8, maxConcurrent: 2, effort: null, color: COLORS[0] });
  const codex = avail('codex');
  if (codex) defs.push({ id: 'codex', name: 'Codex', provider: 'codex', model: null, defaultRole: 'hypothesis', enabled: codex.available, timeoutSec: 600, maxSteps: 8, maxConcurrent: 2, effort: null, color: COLORS[1] });
  const agy = avail('antigravity');
  if (agy) defs.push({ id: 'gemini', name: 'Gemini', provider: 'antigravity', model: agy.models[0] ?? null, defaultRole: 'evidence', enabled: agy.available, timeoutSec: 600, maxSteps: 8, maxConcurrent: 1, effort: null, color: COLORS[2] });
  const ollama = avail('ollama');
  if (ollama?.available) defs.push({ id: 'local-llama', name: 'Local Llama', provider: 'ollama', model: ollama.models.find(m => /llama|qwen|mistral|gemma/.test(m)) ?? ollama.models[0], defaultRole: 'critic', enabled: true, timeoutSec: 600, maxSteps: 6, maxConcurrent: 1, effort: null, color: COLORS[3] });
  for (const d of defs) store.upsertAgent(d);
}
