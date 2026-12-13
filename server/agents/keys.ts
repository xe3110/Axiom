// API keys handed to AXIOM in code (SDK `keys` / `apiKey`, or POST /api/run `keys`), as opposed to .env.
// They live only in this process's memory: never written to disk or the database, never put in
// process.env, and always redacted from logs and results. A key reaches its agent's CLI only while
// that agent is on the Paid plan (see providerKeyValues in quota.ts).
import type { ProviderId } from '../../shared/types.ts';
import { registerSecret } from '../security.ts';

/** Friendly key names → the provider they unlock and the variables its CLI reads. */
export const KEY_TARGETS = {
  anthropic: { provider: 'claude-code', env: ['ANTHROPIC_API_KEY'] },
  openai: { provider: 'codex', env: ['CODEX_API_KEY', 'OPENAI_API_KEY'] },
  gemini: { provider: 'antigravity', env: ['GEMINI_API_KEY'] },
} as const satisfies Record<string, { provider: ProviderId; env: string[] }>;

export type KeyName = keyof typeof KEY_TARGETS;
export type ApiKeys = Partial<Record<KeyName, string>>;

export const keyNameFor = (provider: ProviderId): KeyName | null =>
  (Object.keys(KEY_TARGETS) as KeyName[]).find(k => KEY_TARGETS[k].provider === provider) ?? null;

// Keyed by the agent's config object, so two SDK instances reusing an agent id never share a key.
const byAgent = new WeakMap<object, Record<string, string>>();

/** Checks a key's shape and returns it trimmed; throws a readable error for an obviously wrong one. */
export function checkKey(name: KeyName, value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v.length < 20 || /\s/.test(v)) throw new Error(`The ${name} API key looks wrong (empty, too short or contains spaces).`);
  const expect = { anthropic: /^sk-ant-/, openai: /^sk-/, gemini: /^AIza/ }[name];
  if (!expect.test(v)) throw new Error(`That does not look like ${name === 'anthropic' ? 'an Anthropic key (sk-ant-…)' : name === 'openai' ? 'an OpenAI key (sk-…)' : 'a Gemini key (AIza…)'}.`);
  return v;
}

/** Attaches a key to one agent (its config object). */
export function setAgentKey(agent: { provider: ProviderId }, value: string) {
  const name = keyNameFor(agent.provider);
  if (!name) throw new Error(`${agent.provider} does not use an API key.`);
  const v = checkKey(name, value);
  registerSecret(v);
  byAgent.set(agent, Object.fromEntries(KEY_TARGETS[name].env.map(e => [e, v])));
}

/** Explicit key variables for this agent, if any were attached. */
export const agentKeyEnv = (agent: object): Record<string, string> => byAgent.get(agent) ?? {};
export const hasAgentKey = (agent: object) => byAgent.has(agent);
