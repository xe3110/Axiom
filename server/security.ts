// Secret redaction and environment hygiene for everything AXIOM spawns or logs.
import { homedir } from 'node:os';
import { PERSONAL_ENV, PROVIDER_KEY_ENV } from './env.ts';

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z_-]{35}/g, // Google API keys
  /ghp_[A-Za-z0-9]{30,}/g, /github_pat_[A-Za-z0-9_]{30,}/g,
  /xox[abpr]-[A-Za-z0-9-]{10,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  /(?<=bearer\s)[A-Za-z0-9._~+/-]{16,}=*/gi,
  /(?<=(api[_-]?key|token|secret|password)["'\s:=]{1,4})[A-Za-z0-9._~+/-]{12,}/gi,
];

// Exact values from .env (contact email, registry API keys) are always scrubbed as well.
/** Secrets handed to AXIOM in code (API keys passed to the SDK or POST /api/run). */
const extraSecrets = new Set<string>();
export function registerSecret(value: string) { if (value.trim().length >= 8) extraSecrets.add(value.trim()); }

const personalValues = () => [...[...PERSONAL_ENV, ...Object.values(PROVIDER_KEY_ENV).flat()].map(k => process.env[k]?.trim()), ...extraSecrets].filter((v): v is string => !!v && v.length >= 4);

export function redact(text: string): string {
  let out = text;
  for (const v of personalValues()) out = out.split(v).join('[REDACTED]');
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[REDACTED]');
  return out;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /key|token|secret|password|authorization/i.test(k) ? '[REDACTED]' : redactDeep(v)])) as T;
  }
  return value;
}

/**
 * Environment for provider CLIs: keeps what the CLI needs to locate its own stored login
 * (HOME, PATH, locale) and drops other credentials the AXIOM process may hold.
 */
export function providerEnv(allow: string[] = [], extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME', ...allow]);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (keep.has(k)) env[k] = v;
  env.HOME ??= homedir();
  Object.assign(env, extra); // explicit API keys for a paid agent (never from process.env)
  env.NO_COLOR = '1';
  return env;
}
