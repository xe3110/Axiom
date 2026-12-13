// Parent side of the Code Mode sandbox: spawns the permission-restricted host, services RPC
// calls through the runtime dispatcher, and enforces wall-clock, call-count and memory limits.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { call } from './runtime.ts';
import type { CallContext } from './types.ts';

const HOST = fileURLToPath(new URL('./sandbox-host.cjs', import.meta.url));

export interface ExecutionLimits { wallTimeoutMs: number; cpuTimeoutMs: number; maxCalls: number; memoryMb: number }
export const DEFAULT_LIMITS: ExecutionLimits = { wallTimeoutMs: 120_000, cpuTimeoutMs: 5_000, maxCalls: 30, memoryMb: 128 };

export interface ExecutionRecord { fn: string; args: unknown; ok: boolean; result?: unknown; error?: { code: string; message: string }; ms: number }
export interface ExecutionResult {
  ok: boolean;
  value?: unknown;
  error?: { name?: string; code?: string; message: string };
  logs: string[];
  calls: ExecutionRecord[];
  durationMs: number;
}

/** Strips TypeScript annotations so agents may write TS or JS. */
export function prepareCode(code: string) {
  // Programs are function bodies (top-level return/await), so strip inside a wrapper.
  // Strip mode replaces types with whitespace, so the wrapper can be removed by length.
  const head = 'async function __axiom_program__() {\n', tail = '\n}';
  try {
    const out = stripTypeScriptTypes(head + code + tail, { mode: 'strip' });
    return out.slice(head.length, out.length - tail.length);
  } catch {
    return code; // let the sandbox report the syntax error
  }
}

export function executeProgram(code: string, functions: string[], ctx: CallContext, limits: Partial<ExecutionLimits> = {}): Promise<ExecutionResult> {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const started = Date.now();
  const records: ExecutionRecord[] = [];
  const allowed = new Set(functions);

  return new Promise(resolve => {
    const child = fork(HOST, [], {
      execArgv: ['--permission', `--allow-fs-read=${HOST}`, `--max-old-space-size=${lim.memoryMb}`, '--disallow-code-generation-from-strings'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { NODE_OPTIONS: '' },
      serialization: 'json',
    });
    let stderr = '';
    let settled = false;
    child.stderr?.on('data', d => { if (stderr.length < 4000) stderr += String(d); });

    const finish = (r: Omit<ExecutionResult, 'calls' | 'durationMs'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve({ ...r, calls: records, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => finish({ ok: false, error: { code: 'LIMIT', message: `Program exceeded the ${lim.wallTimeoutMs / 1000}s wall-clock limit` }, logs: [] }), lim.wallTimeoutMs);
    const onAbort = () => finish({ ok: false, error: { code: 'CANCELLED', message: 'Execution cancelled' }, logs: [] });
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    child.on('message', async (msg: any) => {
      if (msg.type === 'ready') {
        child.send({ type: 'run', code: prepareCode(code), functions, maxCalls: lim.maxCalls, cpuTimeoutMs: lim.cpuTimeoutMs });
      } else if (msg.type === 'rpc') {
        const t = Date.now();
        const r = allowed.has(msg.fn)
          ? await call(msg.fn, msg.args, ctx)
          : { ok: false, error: { code: 'PERMISSION', message: `${msg.fn} is not available to this program` } };
        records.push({ fn: msg.fn, args: msg.args, ok: r.ok, result: r.ok ? r.value : undefined, error: r.ok ? undefined : r.error, ms: Date.now() - t });
        if (!settled && child.connected) child.send({ type: 'rpc-result', id: msg.id, ok: r.ok, value: r.value, error: r.error });
      } else if (msg.type === 'done') {
        finish({ ok: msg.ok, value: msg.value, error: msg.error, logs: msg.logs ?? [] });
      }
    });
    child.on('exit', (codeN, sig) => {
      finish({ ok: false, error: { code: 'CRASH', message: `Sandbox exited (${sig ?? codeN})${stderr ? `: ${stderr.slice(0, 600)}` : ''}` }, logs: [] });
    });
    child.on('error', e => finish({ ok: false, error: { code: 'CRASH', message: e.message }, logs: [] }));
  });
}
