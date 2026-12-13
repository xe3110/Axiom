// Claude Code CLI adapter: `claude -p --output-format stream-json`.
// Built-in tools and MCP are disabled; Claude acts purely as a reasoning engine and reaches the
// research environment only through AXIOM Code Mode programs.
import type { AgentConfig } from '../../shared/types.ts';
import { collect, type AgentEvent, type AgentTurn, type AgentTurnContext, type ProviderFactory, type ResearchAgent } from './types.ts';
import { agentWorkspace, findBinary, isRateLimit, killRunning, runCommand, runProcess } from './process.ts';
import { claudeBillingProblem, planFor, providerKeyEnv, providerKeyValues } from './quota.ts';

const CANDIDATES = [process.env.AXIOM_CLAUDE_BIN ?? '', '~/.local/bin/claude', 'claude', '/opt/homebrew/bin/claude'].filter(Boolean);

const capabilities = {
  streaming: 'tokens' as const, sessions: true, structuredOutput: true, cancellation: true, usageReporting: 'tokens+cost' as const, images: false,
  notes: ['Runs with --tools "" and --strict-mcp-config: no built-in tools, no MCP servers.', 'User settings, hooks and CLAUDE.md are not loaded (--setting-sources "").', 'Sessions continue via --resume <session_id>.', 'Cost is reported by the CLI at list price; on a subscription it is informational.'],
};

function create(config: AgentConfig): ResearchAgent {
  const bin = findBinary(CANDIDATES);
  async function* stream(turn: AgentTurn, ctx: AgentTurnContext): AsyncGenerator<AgentEvent> {
    if (!bin) { yield { type: 'error', message: 'claude CLI not found', retryable: false, code: 'UNAVAILABLE' }; return; }
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--system-prompt', turn.system, '--max-turns', '1'];
    if (config.model) args.push('--model', config.model);
    if (config.effort) args.push('--effort', config.effort);
    if (turn.sessionId) args.push('--resume', turn.sessionId);
    const gen = runProcess({ bin, args, cwd: agentWorkspace(config.id), stdin: turn.prompt, signal: ctx.signal, timeoutMs: ctx.timeoutMs, key: turn.taskId, envAllow: providerKeyEnv(config), envExtra: providerKeyValues(config) });
    let text = '', sessionId: string | null = turn.sessionId ?? null, resultSeen = false, errorText = '';
    while (true) {
      const n = await gen.next();
      if (n.done) {
        const r = n.value;
        if (r.aborted) { yield { type: 'error', message: 'cancelled', retryable: false, code: 'CANCELLED' }; return; }
        if (r.timedOut) { yield { type: 'error', message: `Claude timed out after ${ctx.timeoutMs / 1000}s`, retryable: true, code: 'TIMEOUT' }; return; }
        if (errorText || (!resultSeen && r.code !== 0)) {
          const msg = errorText || r.stderr.slice(0, 800) || `claude exited with code ${r.code}`;
          yield { type: 'error', message: msg, retryable: isRateLimit(msg) || /overloaded|5\d\d/.test(msg), code: isRateLimit(msg) ? 'RATE_LIMIT' : 'PROVIDER' };
          return;
        }
        yield { type: 'done', text, sessionId };
        return;
      }
      const line = n.value;
      if (line.kind !== 'json') continue;
      const e = line.value;
      if (e.type === 'system' && e.subtype === 'init') {
        // The init event arrives before any model request: refuse billed (API-key) logins here, before anything is spent.
        const billing = claudeBillingProblem(e.apiKeySource, planFor(config), config.name);
        if (billing) { killRunning(turn.taskId); yield { type: 'error', message: billing, retryable: false, code: 'BILLING' }; return; }
        if (e.session_id) { sessionId = e.session_id; yield { type: 'session', sessionId: e.session_id }; }
      }
      else if (e.type === 'stream_event' && e.event?.type === 'content_block_delta') {
        const d = e.event.delta;
        if (d?.type === 'text_delta' && d.text) { text += d.text; yield { type: 'text', delta: d.text }; }
        else if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'thinking', delta: d.thinking };
      } else if (e.type === 'result') {
        resultSeen = true;
        if (e.session_id) sessionId = e.session_id;
        const u = e.usage ?? {};
        yield { type: 'usage', inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0, costUsd: e.total_cost_usd ?? 0 };
        if (e.is_error || (e.subtype && e.subtype !== 'success')) errorText = String(e.result ?? e.subtype ?? 'Claude reported an error');
        else if (typeof e.result === 'string' && e.result.length >= text.length) text = e.result;
      }
    }
  }
  return {
    id: config.id, provider: 'claude-code', model: config.model,
    stream, execute: (t, c) => collect(stream(t, c)),
    getCapabilities: () => capabilities,
    async getStatus() { return bin ? { ok: true, detail: `claude at ${bin}` } : { ok: false, detail: 'claude CLI not found' }; },
    async cancel(key) { killRunning(key); },
  };
}

export const claudeProvider: ProviderFactory = {
  id: 'claude-code', name: 'Claude Code', kind: 'cli', capabilities,
  async detect() {
    const bin = findBinary(CANDIDATES);
    if (!bin) return { available: false, detail: 'Claude Code CLI not installed (npm i -g @anthropic-ai/claude-code)', models: [] };
    const version = (await runCommand(bin, ['--version'], 10000)).stdout.trim();
    return { available: true, detail: version || bin, binary: bin, models: ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'] };
  },
  create,
};
