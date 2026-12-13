// OpenAI Codex CLI adapter: `codex exec --json` (and `codex exec resume <thread>` for sessions).
// Runs read-only, with shell/apps/browser/plugins disabled and user config ignored, in an empty workspace.
import type { AgentConfig } from '../../shared/types.ts';
import { collect, type AgentEvent, type AgentTurn, type AgentTurnContext, type ProviderFactory, type ResearchAgent } from './types.ts';
import { agentWorkspace, findBinary, isRateLimit, killRunning, runCommand, runProcess } from './process.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { codexBillingProblem, codexLogin, planFor, providerKeyEnv, providerKeyValues } from './quota.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

function candidates() {
  const list = [process.env.AXIOM_CODEX_BIN ?? '', 'codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex'];
  // The VS Code / Cursor "ChatGPT" extension ships the official Codex CLI binary.
  for (const root of [join(homedir(), '.vscode/extensions'), join(homedir(), '.cursor/extensions')]) {
    try {
      const dirs = readdirSync(root).filter(d => d.startsWith('openai.chatgpt-')).sort().reverse();
      for (const d of dirs) list.push(join(root, d, 'bin', process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64', 'codex'));
    } catch { /* no extensions dir */ }
  }
  return list.filter(Boolean);
}

const DISABLED = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation', 'view_image', 'code_mode_host', 'multi_agent'];

const capabilities = {
  streaming: 'steps' as const, sessions: true, structuredOutput: true, cancellation: true, usageReporting: 'tokens' as const, images: true,
  notes: ['Runs `codex exec --json` read-only, approval_policy=never, user config/rules ignored.', `Disabled features: ${DISABLED.join(', ')}.`, 'Codex streams per item (message/reasoning), not per token.', 'Sessions continue via `codex exec resume <thread_id>`.', 'Codex keeps a few internal tools (e.g. its own sub-agent collaboration) that cannot be disabled by flag; AXIOM instructs it not to use them.'],
};

function create(config: AgentConfig): ResearchAgent {
  const bin = findBinary(candidates());
  async function* stream(turn: AgentTurn, ctx: AgentTurnContext): AsyncGenerator<AgentEvent> {
    if (!bin) { yield { type: 'error', message: 'codex CLI not found', retryable: false, code: 'UNAVAILABLE' }; return; }
    const billing = codexBillingProblem(planFor(config), config.name);
    if (billing) { yield { type: 'error', message: billing, retryable: false, code: 'BILLING' }; return; }
    const common = ['--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', ...DISABLED.flatMap(f => ['--disable', f])];
    if (config.model) common.push('-m', config.model);
    if (config.effort) common.push('-c', `model_reasoning_effort="${config.effort}"`);
    const args = turn.sessionId ? ['exec', 'resume', turn.sessionId, ...common, '-'] : ['exec', ...common, '-'];
    // codex exec has no system-prompt flag: instructions travel with the first message of the thread.
    const input = turn.sessionId ? turn.prompt : `<instructions>\n${turn.system}\n</instructions>\n\n${turn.prompt}`;
    const gen = runProcess({ bin, args, cwd: agentWorkspace(config.id), stdin: input, signal: ctx.signal, timeoutMs: ctx.timeoutMs, key: turn.taskId, envAllow: providerKeyEnv(config), envExtra: providerKeyValues(config) });
    let sessionId: string | null = turn.sessionId ?? null, errorText = '', completed = false;
    const messages = new Map<string, string>();
    while (true) {
      const n = await gen.next();
      if (n.done) {
        const r = n.value;
        if (r.aborted) { yield { type: 'error', message: 'cancelled', retryable: false, code: 'CANCELLED' }; return; }
        if (r.timedOut) { yield { type: 'error', message: `Codex timed out after ${ctx.timeoutMs / 1000}s`, retryable: true, code: 'TIMEOUT' }; return; }
        if (errorText || (!completed && r.code !== 0)) {
          const msg = errorText || r.stderr.split('\n').filter(l => !/^WARNING|Reading additional input/.test(l)).join('\n').slice(0, 800) || `codex exited with code ${r.code}`;
          yield { type: 'error', message: msg, retryable: isRateLimit(msg), code: isRateLimit(msg) ? 'RATE_LIMIT' : 'PROVIDER' };
          return;
        }
        yield { type: 'done', text: [...messages.values()].join('\n\n'), sessionId };
        return;
      }
      if (n.value.kind !== 'json') continue;
      const e = n.value.value;
      if (e.type === 'thread.started' && e.thread_id) { sessionId = e.thread_id; yield { type: 'session', sessionId: e.thread_id }; }
      else if ((e.type === 'item.updated' || e.type === 'item.completed') && e.item) {
        const it = e.item;
        if (it.type === 'agent_message' && typeof it.text === 'string') {
          const prev = messages.get(it.id) ?? '';
          if (it.text.startsWith(prev) && it.text.length > prev.length) yield { type: 'text', delta: (messages.size && !prev ? '\n\n' : '') + it.text.slice(prev.length) };
          messages.set(it.id, it.text);
        } else if (it.type === 'reasoning' && it.text && e.type === 'item.completed') yield { type: 'thinking', delta: it.text + '\n' };
        else if (it.type === 'error' && it.message) yield { type: 'status', message: it.message };
        else if (e.type === 'item.completed' && it.type) yield { type: 'status', message: `codex item: ${it.type}` };
      } else if (e.type === 'turn.completed') {
        completed = true;
        const u = e.usage ?? {};
        yield { type: 'usage', inputTokens: u.input_tokens ?? 0, outputTokens: (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0) };
      } else if (e.type === 'turn.failed') errorText = e.error?.message ?? 'Codex turn failed';
      else if (e.type === 'error') errorText = e.message ?? 'Codex error';
    }
  }
  return {
    id: config.id, provider: 'codex', model: config.model,
    stream, execute: (t, c) => collect(stream(t, c)),
    getCapabilities: () => capabilities,
    async getStatus() {
      if (!bin) return { ok: false, detail: 'codex CLI not found' };
      const s = await loginStatus(bin);
      return { ok: /logged in/i.test(s) && !/not logged in/i.test(s), detail: s.slice(0, 300) };
    },
    async cancel(key) { killRunning(key); },
  };
}

/** `codex login status` prints to stderr; read both streams. */
async function loginStatus(bin: string) {
  const r = await runCommand(bin, ['login', 'status'], 15000);
  return `${r.stdout}${r.stderr}`.trim();
}

function cachedModels() {
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.codex/models_cache.json'), 'utf8'));
    return (d.models ?? []).filter((m: any) => m.visibility === 'list').map((m: any) => m.slug as string);
  } catch { return []; }
}

export const codexProvider: ProviderFactory = {
  id: 'codex', name: 'OpenAI Codex', kind: 'cli', capabilities,
  async detect() {
    const bin = findBinary(candidates());
    if (!bin) return { available: false, detail: 'Codex CLI not found (install `@openai/codex` or the ChatGPT VS Code extension)', models: [] };
    let detail = bin;
    try {
      const v = (await runCommand(bin, ['--version'], 10000)).stdout.trim();
      const s = await loginStatus(bin);
      detail = `${v} · ${s}`;
      if (!/logged in/i.test(s) || /not logged in/i.test(s)) return { available: false, detail: `${v} · not logged in (run \`codex login\`)`, binary: bin, models: cachedModels() };
      // Availability doesn't depend on the plan: each agent's plan decides whether a billed login may be used.
    } catch (e: any) { return { available: false, detail: `codex found at ${bin} but not usable: ${String(e.message).slice(0, 200)}`, binary: bin, models: [] }; }
    const login = codexLogin();
    return { available: true, detail: login === 'api-key' ? `${detail} · API-key login (billed per token; only agents on the Paid plan may use it)` : detail, binary: bin, models: cachedModels(), login };
  },
  create,
};
