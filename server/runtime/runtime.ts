// Single dispatch point for every runtime call: permission check → validation → execution → trace.
import { z } from 'zod';
import { FUNCTION_MAP, functionsFor } from './functions.ts';
import { RuntimeError, newScratch, type CallContext, type Principal, type TaskScratch } from './types.ts';
import { insertTrace } from '../store.ts';
import { redactDeep } from '../security.ts';

export interface CallResult<T = unknown> { ok: boolean; value?: T; error?: { code: string; message: string } }

function principalLabel(p: Principal) {
  return p.kind === 'agent' ? `agent:${p.agentId}/${p.roleId}` : p.kind;
}

export function checkAccess(name: string, p: Principal) {
  const fn = FUNCTION_MAP.get(name);
  if (!fn) throw new RuntimeError('NOT_FOUND', `Unknown runtime function "${name}"`);
  const principals = fn.access.principals ?? ['agent', 'system'];
  if (!principals.includes(p.kind)) throw new RuntimeError('PERMISSION', `${name} is not available to ${p.kind} principals`);
  if (p.kind === 'agent') {
    if (fn.access.stages && !fn.access.stages.includes(p.stage!)) throw new RuntimeError('PERMISSION', `${name} is not available during the ${p.stage} stage (allowed: ${fn.access.stages.join(', ')})`);
    if (fn.access.roles && !fn.access.roles.includes(p.roleId!)) throw new RuntimeError('PERMISSION', `${name} is restricted to roles: ${fn.access.roles.join(', ')}`);
  }
  return fn;
}

/** Models often send `null` for unknown optional fields; treat null object properties as absent. */
export function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
  return v;
}

/** Executes a runtime function. Never throws: errors are returned as structured values and traced. */
export async function call<T = unknown>(name: string, input: unknown, ctx: CallContext): Promise<CallResult<T>> {
  const started = Date.now();
  let result: CallResult<T>;
  try {
    if (ctx.signal.aborted) throw new RuntimeError('CANCELLED', 'Task was cancelled');
    const fn = checkAccess(name, ctx.principal);
    const parsed = fn.input.safeParse(dropNulls(input ?? {}));
    if (!parsed.success) {
      throw new RuntimeError('VALIDATION', `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
    }
    const value = await fn.handler(ctx, parsed.data);
    result = { ok: true, value: value as T };
  } catch (e: any) {
    const code = e instanceof RuntimeError ? e.code : 'INTERNAL';
    result = { ok: false, error: { code, message: String(e?.message ?? e).slice(0, 2000) } };
  }
  insertTrace({
    investigationId: ctx.principal.investigationId ?? null, taskId: ctx.principal.taskId ?? null, agentId: ctx.principal.agentId ?? null,
    principal: principalLabel(ctx.principal), fn: name, input: redactDeep(input), output: result.ok ? redactDeep(result.value) : null,
    error: result.ok ? null : `${result.error!.code}: ${result.error!.message}`, durationMs: Date.now() - started,
  });
  return result;
}

/** Convenience for orchestrator code: throws on error. */
export async function callOrThrow<T = any>(name: string, input: unknown, ctx: CallContext): Promise<T> {
  const r = await call<T>(name, input, ctx);
  if (!r.ok) throw new RuntimeError(r.error!.code as any, r.error!.message);
  return r.value as T;
}

export function systemContext(investigationId: string, signal: AbortSignal, projectId?: string, scratch: TaskScratch = newScratch()): CallContext {
  return { principal: { kind: 'system', investigationId, projectId }, scratch, signal };
}

const SHARED_TYPES = `type SourceSummary = { sourceId: string; title: string; authors: string[]; year: number | null; doi: string | null; venue: string | null; kind: string; provider: string; verified: boolean; abstract: string | null };
type Finding = { findingId: string; agentId: string; version: number; claim: string; explanation: string; classification: string; confidence: number; assumptions: string[]; limitations: string[]; contradictions: string[]; evidence: { sourceId: string; stance: string; excerpt: string; excerptVerified: boolean }[]; changeType: string; revisionRationale: string | null; status: string };
type ResearchContext = Record<string, unknown>;`;

/** The TypeScript declaration of the `axiom` object an agent sees for its role and stage. */
export function apiDeclaration(roleId: string, stage: string) {
  const fns = functionsFor(roleId, stage);
  const body = fns.map(f => `  /** ${f.description} */\n  ${f.signature.replace(/\n/g, '\n  ')};`).join('\n\n');
  return `${SHARED_TYPES}\n\ndeclare const axiom: {\n${body}\n};`;
}

export const agentFunctionNames = (roleId: string, stage: string) => functionsFor(roleId, stage).map(f => f.name);
