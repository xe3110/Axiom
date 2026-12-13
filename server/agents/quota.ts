// Plans and the free loop.
//  - Lab-wide plan (free | paid), overridable per agent. Free: only logins you already have
//    (subscriptions, free tiers, local models); billed API-key logins are refused. Paid: the agent may
//    use an API key, and only then is that provider's key passed to its CLI.
//  - A provider whose quota is exhausted "rests" until its reset time; AXIOM stops calling it and
//    hands its tasks to another agent (local Ollama models last).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, Plan, ProviderId } from '../../shared/types.ts';
import { all, get, now, run } from '../db.ts';
import { PROVIDER_KEY_ENV } from '../env.ts';
import { agentKeyEnv } from './keys.ts';

/** Default before the user picks a plan in the UI: free, unless AXIOM_ALLOW_PAID=1. */
export const envDefaultPlan = (): Plan => (process.env.AXIOM_ALLOW_PAID === '1' ? 'paid' : 'free');

export function labPlan(): Plan {
  const r = get<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', 'plan');
  const v = r ? JSON.parse(r.value_json) : null;
  return v === 'paid' || v === 'free' ? v : envDefaultPlan();
}

export function setLabPlan(plan: Plan) {
  run('INSERT INTO settings (key, value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json', 'plan', JSON.stringify(plan));
}

/** The plan that applies to one agent: its own override, or the lab-wide plan. */
export function planFor(agent: Pick<AgentConfig, 'plan'> | null | undefined): Plan {
  return agent?.plan === 'free' || agent?.plan === 'paid' ? agent.plan : labPlan();
}

/** Environment variables passed to the agent's CLI: the provider's API keys, for paid agents only. */
export function providerKeyEnv(agent: Pick<AgentConfig, 'plan' | 'provider'>): string[] {
  return planFor(agent) === 'paid' ? [...(PROVIDER_KEY_ENV[agent.provider] ?? [])] : [];
}

/** Keys attached to this agent in code (SDK / API). Like .env keys, passed to the CLI on the Paid plan only. */
export function providerKeyValues(agent: Pick<AgentConfig, 'plan' | 'provider'>): Record<string, string> {
  return planFor(agent) === 'paid' ? agentKeyEnv(agent) : {};
}

/** Quota words that mean "this allowance is used up", as opposed to a short burst limit. */
const EXHAUSTED = /quota|usage limit|limit reached|hit your (usage )?limit|RESOURCE_EXHAUSTED|upgrade your (subscription|plan)|out of credits|insufficient[_ ]quota|credit balance/i;
const SHORT_WINDOW = /per.?minute|per_minute|\bRPM\b|requests per second|overloaded/i;
const MIN_REST_MS = 10 * 60_000;
const DEFAULT_REST_MS = 60 * 60_000;

const UNIT: Record<string, number> = { d: 86_400_000, day: 86_400_000, h: 3_600_000, hr: 3_600_000, hour: 3_600_000, m: 60_000, min: 60_000, minute: 60_000, s: 1000, sec: 1000, second: 1000 };

/** Reads a reset time out of a provider message. Returns epoch ms, or null if none is stated. */
export function parseReset(msg: string, from = Date.now()): number | null {
  // "Resets in 161h21m59s", "try again in 2 days 3 hours", "retry after 45 minutes"
  const rel = msg.match(/(?:resets?|try again|retry)(?: after| in)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s*)?)+)/i);
  if (rel) {
    let ms = 0;
    for (const [, n, u] of rel[1].matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) ms += Number(n) * (UNIT[u.toLowerCase().replace(/s$/, '')] ?? UNIT[u.toLowerCase()] ?? 0);
    if (ms > 0) return from + ms;
  }
  // "usage limit reached|1765900800" (epoch seconds)
  const epoch = msg.match(/\|(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  // "resets 3pm", "resets at 4:05 PM", "try again at 16:30"
  const clock = msg.match(/(?:resets?|try again)(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (clock && (clock[2] || clock[3])) {
    let h = Number(clock[1]) % 24; const m = Number(clock[2] ?? 0); const ap = clock[3]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
    const d = new Date(from); d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  // ISO timestamp
  const iso = msg.match(/(?:resets?|until|after)\D{0,6}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i);
  if (iso && !Number.isNaN(Date.parse(iso[1]))) return Date.parse(iso[1]);
  return null;
}

/** Is this provider error an exhausted quota (rest the provider) rather than a brief rate limit (retry shortly)? */
export function classifyLimit(msg: string, from = Date.now()): { exhausted: false } | { exhausted: true; until: number } {
  const reset = parseReset(msg, from);
  const longReset = reset !== null && reset - from >= MIN_REST_MS;
  if (longReset || (EXHAUSTED.test(msg) && !SHORT_WINDOW.test(msg))) {
    return { exhausted: true, until: reset !== null && reset > from ? Math.max(reset, from + 60_000) : from + DEFAULT_REST_MS };
  }
  return { exhausted: false };
}

// ---------------- provider rest state ----------------

export interface ProviderRest { provider: ProviderId; until: string; reason: string; since: string }

export function markExhausted(provider: ProviderId, until: number, reason: string): ProviderRest {
  const r = { provider, until: new Date(until).toISOString(), reason: reason.slice(0, 400), since: now() };
  run(`INSERT INTO provider_quota (provider, until, reason, since) VALUES (?,?,?,?)
       ON CONFLICT(provider) DO UPDATE SET until = excluded.until, reason = excluded.reason, since = excluded.since`, r.provider, r.until, r.reason, r.since);
  return r;
}

/** Providers resting right now. Expired rests are removed. */
export function restingProviders(at = Date.now()): ProviderRest[] {
  run('DELETE FROM provider_quota WHERE until <= ?', new Date(at).toISOString());
  return all<ProviderRest>('SELECT provider, until, reason, since FROM provider_quota ORDER BY until');
}

export function restFor(provider: ProviderId, at = Date.now()): ProviderRest | null {
  const r = get<ProviderRest>('SELECT provider, until, reason, since FROM provider_quota WHERE provider = ?', provider);
  return r && Date.parse(r.until) > at ? r : null;
}

export function clearRest(provider: ProviderId) { run('DELETE FROM provider_quota WHERE provider = ?', provider); }

// ---------------- billed logins ----------------

/** Codex: a ChatGPT login draws on the subscription; an API key bills per token. */
export function codexLogin(): 'subscription' | 'api-key' | null {
  try {
    const auth = JSON.parse(readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json'), 'utf8'));
    if (auth.OPENAI_API_KEY || (auth.auth_mode && auth.auth_mode !== 'chatgpt')) return 'api-key';
    return auth.auth_mode === 'chatgpt' ? 'subscription' : null;
  } catch { return null; /* not logged in: Codex itself reports that */ }
}

const switchHint = (name: string) => `switch ${name} to the Paid plan under Agents & Roles`;

export function codexBillingProblem(plan: Plan, name = 'this agent'): string | null {
  if (plan === 'paid' || codexLogin() !== 'api-key') return null;
  return `Codex is logged in with an OpenAI API key, which bills per token, and ${name} is on the Free plan. Run \`codex login\` and choose ChatGPT, or ${switchHint(name)}.`;
}

/** Claude Code reports where its credentials come from in the init event; "none" means the subscription login. */
export function claudeBillingProblem(apiKeySource: unknown, plan: Plan, name = 'this agent'): string | null {
  if (plan === 'paid' || apiKeySource === undefined || apiKeySource === null || apiKeySource === 'none') return null;
  return `Claude Code is using an API key (${String(apiKeySource)}), which bills per token, and ${name} is on the Free plan. Log in with your Claude subscription (\`claude /login\`), or ${switchHint(name)}.`;
}
