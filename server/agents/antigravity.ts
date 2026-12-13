// Google Antigravity CLI adapter (Gemini models): `agy -p … --output-format stream-json`.
// Sessions continue via --conversation <id>. Runs with --sandbox in an empty workspace.
import type { AgentConfig } from '../../shared/types.ts';
import { collect, type AgentEvent, type AgentTurn, type AgentTurnContext, type ProviderFactory, type ResearchAgent } from './types.ts';
import { agentWorkspace, findBinary, isRateLimit, killRunning, runCommand, runProcess } from './process.ts';
import { providerKeyEnv, providerKeyValues } from './quota.ts';

const CANDIDATES = [process.env.AXIOM_AGY_BIN ?? '', '~/.gemini/bin/agy', 'agy'].filter(Boolean);

const capabilities = {
  streaming: 'steps' as const, sessions: true, structuredOutput: true, cancellation: true, usageReporting: 'tokens' as const, images: false,
  notes: ['Runs `agy -p --output-format stream-json --sandbox` in an empty workspace.', 'Antigravity exposes its own agent tools; AXIOM instructs it not to use them and the sandbox restricts terminal use.', 'Quota errors (HTTP 429 RESOURCE_EXHAUSTED) are surfaced as rate limits.'],
};

function create(config: AgentConfig): ResearchAgent {
  const bin = findBinary(CANDIDATES);
  async function* stream(turn: AgentTurn, ctx: AgentTurnContext): AsyncGenerator<AgentEvent> {
    if (!bin) { yield { type: 'error', message: 'agy CLI not found', retryable: false, code: 'UNAVAILABLE' }; return; }
    const prompt = turn.sessionId ? turn.prompt : `<instructions>\n${turn.system}\n</instructions>\n\n${turn.prompt}`;
    const args = ['-p', prompt, '--output-format', 'stream-json', '--sandbox', '--disable-slash-commands', '--print-timeout', `${Math.ceil(ctx.timeoutMs / 1000)}s`];
    if (config.model) args.push('--model', config.model);
    if (config.effort) args.push('--effort', config.effort);
    if (turn.sessionId) args.push('--conversation', turn.sessionId);
    const gen = runProcess({ bin, args, cwd: agentWorkspace(config.id), signal: ctx.signal, timeoutMs: ctx.timeoutMs + 15000, key: turn.taskId, envAllow: providerKeyEnv(config), envExtra: providerKeyValues(config) });
    let sessionId: string | null = turn.sessionId ?? null, text = '', errorText = '', resultSeen = false;
    while (true) {
      const n = await gen.next();
      if (n.done) {
        const r = n.value;
        if (r.aborted) { yield { type: 'error', message: 'cancelled', retryable: false, code: 'CANCELLED' }; return; }
        if (r.timedOut) { yield { type: 'error', message: 'Antigravity timed out', retryable: true, code: 'TIMEOUT' }; return; }
        if (errorText || (!resultSeen && r.code !== 0)) {
          const msg = errorText || r.stderr.slice(0, 800) || `agy exited with code ${r.code}`;
          yield { type: 'error', message: msg, retryable: isRateLimit(msg), code: isRateLimit(msg) ? 'RATE_LIMIT' : 'PROVIDER' };
          return;
        }
        yield { type: 'done', text, sessionId };
        return;
      }
      const line = n.value;
      if (line.kind === 'text') { if (/^error:/i.test(line.value)) errorText = line.value.replace(/^error:\s*/i, ''); continue; }
      const e = line.value;
      if (e.event === 'init' && e.conversation_id) { sessionId = e.conversation_id; yield { type: 'session', sessionId: e.conversation_id }; }
      else if (e.event === 'step_update' && e.step_update) yield { type: 'status', message: `${e.step_update.step_type ?? 'step'} ${e.step_update.state ?? ''}`.trim() };
      else if (e.event === 'text_delta' || e.event === 'response_delta') { const d = e.delta ?? e.text ?? e[e.event]?.text ?? ''; if (d) { text += d; yield { type: 'text', delta: d }; } }
      else if (e.event === 'result' && e.result) {
        resultSeen = true;
        const r = e.result;
        const u = r.usage ?? {};
        yield { type: 'usage', inputTokens: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0), outputTokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0) };
        if (r.status === 'ERROR' || r.error) errorText = r.error || 'Antigravity reported an error';
        else if (typeof r.response === 'string') { if (r.response.length > text.length) yield { type: 'text', delta: r.response.slice(text.length) }; text = r.response; }
      }
    }
  }
  return {
    id: config.id, provider: 'antigravity', model: config.model,
    stream, execute: (t, c) => collect(stream(t, c)),
    getCapabilities: () => capabilities,
    async getStatus() { return bin ? { ok: true, detail: `agy at ${bin}` } : { ok: false, detail: 'agy not found' }; },
    async cancel(key) { killRunning(key); },
  };
}

export const antigravityProvider: ProviderFactory = {
  id: 'antigravity', name: 'Google Antigravity (Gemini)', kind: 'cli', capabilities,
  async detect() {
    const bin = findBinary(CANDIDATES);
    if (!bin) return { available: false, detail: 'Antigravity CLI (agy) not found; install Antigravity and run its CLI installer', models: [] };
    const r = await runCommand(bin, ['models'], 20000);
    if (!r.ok) return { available: false, detail: `agy found but \`agy models\` failed (not signed in?): ${String(r.error ?? r.stderr).slice(0, 160)}`, binary: bin, models: [] };
    const models = r.stdout.split('\n').map(l => l.split('\t')[0].trim()).filter(l => /^[a-z0-9][\w.-]+$/.test(l));
    return { available: models.length > 0, detail: `${bin} · ${models.length} models`, binary: bin, models };
  },
  create,
};
