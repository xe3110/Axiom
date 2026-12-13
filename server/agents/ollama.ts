// Ollama adapter (local models) via its documented HTTP API (/api/chat, streaming NDJSON).
// Ollama is stateless, so AXIOM stores the session's message history in SQLite.
import type { AgentConfig } from '../../shared/types.ts';
import { collect, type AgentEvent, type AgentTurn, type AgentTurnContext, type ProviderFactory, type ResearchAgent } from './types.ts';
import { get, j, newId, now, pj, run } from '../db.ts';

const BASE = process.env.OLLAMA_HOST ? (process.env.OLLAMA_HOST.startsWith('http') ? process.env.OLLAMA_HOST : `http://${process.env.OLLAMA_HOST}`) : 'http://127.0.0.1:11434';
const controllers = new Map<string, AbortController>();

const capabilities = {
  streaming: 'tokens' as const, sessions: true, structuredOutput: true, cancellation: true, usageReporting: 'tokens' as const, images: false,
  notes: ['Local model through the Ollama HTTP API; no data leaves the machine.', 'Session history is kept by AXIOM (Ollama is stateless).', 'Context window set to 32k tokens (num_ctx).'],
};

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

function create(config: AgentConfig): ResearchAgent {
  async function* stream(turn: AgentTurn, ctx: AgentTurnContext): AsyncGenerator<AgentEvent> {
    const model = config.model || 'llama3.1:8b';
    let sessionId = turn.sessionId ?? null;
    let messages: Msg[] = [];
    if (sessionId) messages = pj(get('SELECT messages_json FROM agent_sessions WHERE id = ?', sessionId)?.messages_json, []);
    if (!sessionId || !messages.length) {
      sessionId = newId('OS');
      messages = [{ role: 'system', content: turn.system }];
      run('INSERT INTO agent_sessions (id, agent_id, provider, messages_json, created_at, updated_at) VALUES (?,?,?,?,?,?)', sessionId, config.id, 'ollama', '[]', now(), now());
    }
    yield { type: 'session', sessionId };
    messages.push({ role: 'user', content: turn.prompt });

    const ac = new AbortController();
    controllers.set(turn.taskId, ac);
    const onAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(new Error('timeout')), ctx.timeoutMs);
    let text = '';
    try {
      const res = await fetch(`${BASE}/api/chat`, {
        method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true, options: { num_ctx: 32768, temperature: 0.4 } }),
      });
      if (!res.ok || !res.body) { yield { type: 'error', message: `Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, retryable: res.status >= 500, code: 'PROVIDER' }; return; }
      let buf = '';
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        buf += Buffer.from(chunk).toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          const e = JSON.parse(line);
          if (e.error) { yield { type: 'error', message: e.error, retryable: false, code: 'PROVIDER' }; return; }
          const d = e.message?.content ?? '';
          if (d) { text += d; yield { type: 'text', delta: d }; }
          if (e.done) yield { type: 'usage', inputTokens: e.prompt_eval_count ?? 0, outputTokens: e.eval_count ?? 0, costUsd: 0 };
        }
      }
      messages.push({ role: 'assistant', content: text });
      run('UPDATE agent_sessions SET messages_json = ?, updated_at = ? WHERE id = ?', j(messages), now(), sessionId);
      yield { type: 'done', text, sessionId };
    } catch (e: any) {
      if (ctx.signal.aborted) yield { type: 'error', message: 'cancelled', retryable: false, code: 'CANCELLED' };
      else if (ac.signal.aborted) yield { type: 'error', message: `Ollama timed out after ${ctx.timeoutMs / 1000}s`, retryable: true, code: 'TIMEOUT' };
      else yield { type: 'error', message: `Ollama unreachable at ${BASE}: ${e.message}`, retryable: true, code: 'PROVIDER' };
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      controllers.delete(turn.taskId);
    }
  }
  return {
    id: config.id, provider: 'ollama', model: config.model,
    stream, execute: (t, c) => collect(stream(t, c)),
    getCapabilities: () => capabilities,
    async getStatus() {
      try { const r = await fetch(`${BASE}/api/version`, { signal: AbortSignal.timeout(3000) }); return { ok: r.ok, detail: `Ollama ${(await r.json()).version}` }; }
      catch { return { ok: false, detail: `Ollama not reachable at ${BASE}` }; }
    },
    async cancel(key) { controllers.get(key)?.abort(); },
  };
}

export const ollamaProvider: ProviderFactory = {
  id: 'ollama', name: 'Ollama (local)', kind: 'http', capabilities,
  async detect() {
    try {
      const r = await fetch(`${BASE}/api/tags`, { signal: AbortSignal.timeout(3000) });
      const models = ((await r.json()).models ?? []).map((m: any) => m.name as string);
      return { available: models.length > 0, detail: models.length ? `${BASE} · ${models.length} local model(s)` : `${BASE} reachable but no models pulled`, models };
    } catch { return { available: false, detail: `Ollama not reachable at ${BASE}`, models: [] }; }
  },
  create,
};
