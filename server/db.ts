import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ROOT } from './env.ts';

export const DATA_DIR = resolve(process.env.AXIOM_DATA_DIR ?? join(ROOT, 'data'));
mkdirSync(DATA_DIR, { recursive: true });

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
  default_role TEXT, enabled INTEGER NOT NULL DEFAULT 1, timeout_sec INTEGER NOT NULL DEFAULT 300,
  max_steps INTEGER NOT NULL DEFAULT 8, max_concurrent INTEGER NOT NULL DEFAULT 1, effort TEXT,
  color TEXT NOT NULL DEFAULT '#7c8cff', created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, instructions TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, builtin INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS investigations (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  question TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'question', strategy TEXT NOT NULL,
  status TEXT NOT NULL, stage TEXT NOT NULL, plan_json TEXT, config_json TEXT NOT NULL,
  error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  stage TEXT NOT NULL, role_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL,
  instructions TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
  targets_json TEXT NOT NULL DEFAULT '[]', round INTEGER NOT NULL DEFAULT 1, summary TEXT, error TEXT, step INTEGER NOT NULL DEFAULT 0,
  session_id TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_inv ON tasks(investigation_id, stage);

CREATE TABLE IF NOT EXISTS agent_turns (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, agent_id TEXT NOT NULL,
  step INTEGER NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_task ON agent_turns(task_id);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, provider TEXT NOT NULL, messages_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, authors_json TEXT NOT NULL DEFAULT '[]', year INTEGER,
  doi TEXT, url TEXT, venue TEXT, abstract TEXT, provider TEXT NOT NULL, external_id TEXT,
  verified INTEGER NOT NULL DEFAULT 0, verification_note TEXT NOT NULL DEFAULT '', retrieved_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_doi ON sources(project_id, doi) WHERE doi IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sources_ext ON sources(project_id, provider, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS investigation_sources (
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  agent_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (investigation_id, source_id)
);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL, task_id TEXT, root_id TEXT NOT NULL, parent_id TEXT, version INTEGER NOT NULL,
  question TEXT NOT NULL, claim TEXT NOT NULL, explanation TEXT NOT NULL, classification TEXT NOT NULL,
  confidence REAL NOT NULL, assumptions_json TEXT NOT NULL, limitations_json TEXT NOT NULL,
  contradictions_json TEXT NOT NULL, revision_rationale TEXT, change_type TEXT NOT NULL DEFAULT 'original',
  addressed_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_inv ON findings(investigation_id);

CREATE TABLE IF NOT EXISTS finding_evidence (
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE, source_id TEXT NOT NULL REFERENCES sources(id),
  stance TEXT NOT NULL, excerpt TEXT NOT NULL DEFAULT '', excerpt_verified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (finding_id, source_id, stance)
);

CREATE TABLE IF NOT EXISTS critiques (
  id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE, agent_id TEXT NOT NULL, task_id TEXT,
  round INTEGER NOT NULL DEFAULT 1, verdict TEXT NOT NULL, strongest TEXT NOT NULL, weakest TEXT NOT NULL,
  unsupported_json TEXT NOT NULL, missing_json TEXT NOT NULL, alternatives_json TEXT NOT NULL,
  logical_json TEXT NOT NULL, suggestions_json TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hypotheses (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investigation_id TEXT,
  statement TEXT NOT NULL, mechanism TEXT NOT NULL DEFAULT '', classification TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed', proposed_by TEXT NOT NULL, tests_json TEXT NOT NULL DEFAULT '[]',
  challenges_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hypothesis_links (
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id) ON DELETE CASCADE, ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL, relation TEXT NOT NULL, PRIMARY KEY (hypothesis_id, ref_type, ref_id, relation)
);

CREATE TABLE IF NOT EXISTS dossiers (
  id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, agent_id TEXT NOT NULL, sections_json TEXT NOT NULL, markdown TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notebook (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investigation_id TEXT,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, links_json TEXT NOT NULL DEFAULT '[]',
  author TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investigation_id TEXT,
  filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL, text TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY, investigation_id TEXT, task_id TEXT, agent_id TEXT, principal TEXT NOT NULL,
  fn TEXT NOT NULL, input_json TEXT, output_json TEXT, error TEXT, duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS traces_inv ON traces(investigation_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, investigation_id TEXT, project_id TEXT, type TEXT NOT NULL,
  message TEXT NOT NULL, data_json TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, task_id TEXT, investigation_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  kind UNINDEXED, ref_id UNINDEXED, project_id UNINDEXED, investigation_id UNINDEXED, title, body,
  tokenize = 'porter unicode61'
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL, to_id TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_inv ON messages(investigation_id);
CREATE TABLE IF NOT EXISTS message_deliveries (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, agent_id TEXT NOT NULL, task_id TEXT,
  delivered_at TEXT NOT NULL, PRIMARY KEY (message_id, agent_id)
);

CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investigation_id TEXT,
  author TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_project ON knowledge(project_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);

-- Free loop: providers whose quota is used up rest until their reset time.
CREATE TABLE IF NOT EXISTS provider_quota (provider TEXT PRIMARY KEY, until TEXT NOT NULL, reason TEXT NOT NULL, since TEXT NOT NULL);
`;

export type Row = Record<string, any>;

function open(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // Migrations for databases created by earlier versions.
  const agentCols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map(c => c.name);
  if (!agentCols.includes('plan')) db.exec("ALTER TABLE agents ADD COLUMN plan TEXT NOT NULL DEFAULT 'inherit'");
  return db;
}

export let db = open(process.env.AXIOM_DB ?? join(DATA_DIR, 'axiom.db'));

/** Tests use a fresh in-memory database. */
export function useDatabase(file: string) {
  db.close();
  db = open(file);
}

export const now = () => new Date().toISOString();

export function newId(prefix: string) {
  return `${prefix}-${randomBytes(5).toString('hex')}`;
}

export function all<T = Row>(sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function get<T = Row>(sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: any[]) {
  return db.prepare(sql).run(...params);
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const j = (v: unknown) => JSON.stringify(v ?? null);
export function pj<T>(s: string | null | undefined, fallback: T): T {
  if (s == null) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

// ---------- research memory index (FTS5) ----------

export function indexMemory(kind: string, refId: string, projectId: string, investigationId: string | null, title: string, body: string) {
  run('DELETE FROM memory_fts WHERE kind = ? AND ref_id = ?', kind, refId);
  run(
    'INSERT INTO memory_fts (kind, ref_id, project_id, investigation_id, title, body) VALUES (?,?,?,?,?,?)',
    kind, refId, projectId, investigationId ?? '', title.slice(0, 500), body.slice(0, 20000),
  );
}

/** Turns free text into a safe FTS5 OR-query of significant terms. */
export function ftsQuery(text: string) {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'what', 'how', 'why', 'are', 'does', 'into', 'about', 'which', 'their', 'there', 'these', 'those', 'have', 'has', 'can', 'could', 'would', 'should', 'between']);
  const terms = [...new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [])].filter(t => !stop.has(t)).slice(0, 24);
  return terms.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export interface MemoryHit { kind: string; refId: string; investigationId: string; title: string; snippet: string; score: number }

export function searchMemory(projectId: string, text: string, opts: { limit?: number; excludeInvestigation?: string; kinds?: string[] } = {}): MemoryHit[] {
  const q = ftsQuery(text);
  if (!q) return [];
  const rows = all(
    `SELECT kind, ref_id, investigation_id, title, snippet(memory_fts, 5, '«', '»', ' … ', 40) AS snip, bm25(memory_fts) AS score
     FROM memory_fts WHERE memory_fts MATCH ? AND project_id = ? ORDER BY score LIMIT ?`,
    q, projectId, (opts.limit ?? 8) * 3,
  );
  return rows
    .filter(r => !opts.excludeInvestigation || r.investigation_id !== opts.excludeInvestigation)
    .filter(r => !opts.kinds || opts.kinds.includes(r.kind))
    .slice(0, opts.limit ?? 8)
    .map(r => ({ kind: r.kind, refId: r.ref_id, investigationId: r.investigation_id, title: r.title, snippet: r.snip, score: r.score }));
}
