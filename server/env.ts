// Loads ./.env (if present) before any other module reads process.env.
// Import this first in every entry point. Values already set in the shell win.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** The AXIOM checkout (set by bin/axiom.mjs so the CLI works from any directory); defaults to the cwd. */
export const ROOT = resolve(process.env.AXIOM_ROOT ?? process.cwd());

// ./.env in the current directory wins; otherwise the checkout's .env.
const file = process.env.AXIOM_ENV_FILE ? resolve(process.env.AXIOM_ENV_FILE) : [resolve('.env'), resolve(ROOT, '.env')].find(f => existsSync(f));
if (file && existsSync(file)) process.loadEnvFile(file);

/** Optional values that identify the person running AXIOM. Never passed to agents; redacted from logs. */
export const PERSONAL_ENV = ['AXIOM_CONTACT_EMAIL', 'NCBI_API_KEY', 'SEMANTIC_SCHOLAR_API_KEY'] as const;
/** Provider API keys. They reach a provider CLI only for agents on the paid plan, and are always redacted. */
export const PROVIDER_KEY_ENV = { 'claude-code': ['ANTHROPIC_API_KEY'], codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'], antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], ollama: [] as string[] } as const;

const opt = (k: string) => process.env[k]?.trim() || undefined;
export const config = {
  contactEmail: opt('AXIOM_CONTACT_EMAIL'),
  ncbiApiKey: opt('NCBI_API_KEY'),
  semanticScholarApiKey: opt('SEMANTIC_SCHOLAR_API_KEY'),
};
