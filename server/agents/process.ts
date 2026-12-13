// Runs a provider CLI as a child process and yields its stdout as parsed NDJSON lines.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdirSync, existsSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DATA_DIR } from '../db.ts';
import { providerEnv } from '../security.ts';

const running = new Map<string, ChildProcess>();

/** Each agent gets an empty private working directory so provider CLIs cannot see the AXIOM repo or the user's files by default. */
export function agentWorkspace(agentId: string) {
  const dir = join(DATA_DIR, 'agent-workspaces', agentId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function findBinary(candidates: string[]): string | undefined {
  for (const c of candidates) {
    const expanded = c.replace(/^~/, homedir());
    if (expanded.includes('/')) {
      try { accessSync(expanded, constants.X_OK); return expanded; } catch { continue; }
    }
    for (const dir of (process.env.PATH ?? '').split(':')) {
      const p = join(dir, expanded);
      if (existsSync(p)) { try { accessSync(p, constants.X_OK); return p; } catch { /* next */ } }
    }
  }
  return undefined;
}

export interface ProcessLine { kind: 'json'; value: any }
export interface ProcessText { kind: 'text'; value: string }

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  stdin?: string;
  signal: AbortSignal;
  timeoutMs: number;
  key: string;
  envAllow?: string[];
  /** Extra variables (explicit API keys of a paid agent). */
  envExtra?: Record<string, string>;
}

/** Spawns the CLI, streams parsed stdout lines, and guarantees the process is killed on abort/timeout. */
export async function* runProcess(o: RunOptions): AsyncGenerator<ProcessLine | ProcessText, { code: number | null; stderr: string; timedOut: boolean; aborted: boolean }> {
  const child = spawn(o.bin, o.args, { cwd: o.cwd, env: providerEnv(o.envAllow, o.envExtra), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  running.set(o.key, child);
  let stderr = '', timedOut = false, aborted = false;
  const kill = () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { child.kill('SIGTERM'); } setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, 3000).unref(); };
  const timer = setTimeout(() => { timedOut = true; kill(); }, o.timeoutMs);
  const onAbort = () => { aborted = true; kill(); };
  o.signal.addEventListener('abort', onAbort, { once: true });
  child.stderr!.on('data', d => { if (stderr.length < 20000) stderr += String(d); });
  if (o.stdin != null) child.stdin!.end(o.stdin); else child.stdin!.end();

  const exit = new Promise<number | null>(res => child.on('close', c => res(c)));
  let buf = '';
  try {
    for await (const chunk of child.stdout!) {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith('{')) {
          try { yield { kind: 'json', value: JSON.parse(line) }; continue; } catch { /* treat as text */ }
        }
        yield { kind: 'text', value: line };
      }
    }
    if (buf.trim()) {
      const line = buf.trim();
      try { yield { kind: 'json', value: JSON.parse(line) }; } catch { yield { kind: 'text', value: line }; }
    }
    const code = await exit;
    return { code, stderr, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener('abort', onAbort);
    running.delete(o.key);
    if (child.exitCode === null && !child.killed) kill();
  }
}

/** Runs a short command asynchronously (never blocks the event loop) and never throws. */
export function runCommand(bin: string, args: string[], timeoutMs = 15000): Promise<{ stdout: string; stderr: string; ok: boolean; error?: string }> {
  return new Promise(res => {
    execFile(bin, args, { timeout: timeoutMs, env: providerEnv(), maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      res({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ok: !err, error: err?.message });
    });
  });
}

export function killRunning(key: string) {
  const c = running.get(key);
  if (!c) return false;
  try { process.kill(-c.pid!, 'SIGTERM'); } catch { c.kill('SIGTERM'); }
  return true;
}

export function isRateLimit(text: string) {
  return /rate.?limit|quota|429|RESOURCE_EXHAUSTED|usage limit|too many requests|overloaded/i.test(text);
}
