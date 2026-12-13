// AXIOM HTTP client: drive a running AXIOM server (`axiom start`) from any Node 18+ project.
// No dependencies, no MCP: plain JSON over the local HTTP API. Types: client.d.ts.
//
//   import { AxiomClient } from 'axiom/client';
//   const ax = new AxiomClient();                        // http://127.0.0.1:4317
//   const { results } = await ax.run({ prompt: 'Summarise RAFT', agents: ['claude', 'codex'] });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DONE = new Set(['completed', 'failed', 'cancelled']);

export class AxiomError extends Error {
  constructor(message, status) { super(message); this.name = 'AxiomError'; this.status = status; }
}

export class AxiomClient {
  constructor(opts = {}) {
    this.url = String(opts.url ?? process.env.AXIOM_URL ?? `http://127.0.0.1:${process.env.AXIOM_PORT ?? 4317}`).replace(/\/$/, '');
    this.fetch = opts.fetch ?? globalThis.fetch;
    // Client-wide plan and keys for parallel runs. Keys stay in this object (not enumerable) and are sent only to the local server.
    Object.defineProperty(this, 'runDefaults', { value: { ...(opts.plan && { plan: opts.plan }), ...(opts.keys && { keys: opts.keys }) }, enumerable: false });
  }

  async request(method, path, body, signal) {
    let res;
    try {
      res = await this.fetch(this.url + path, {
        method, signal,
        headers: { 'content-type': 'application/json', 'x-axiom': '1' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new AxiomError(`Cannot reach AXIOM at ${this.url}. Start it with \`axiom start\` (or \`npm start\`).`, 0);
    }
    const text = await res.text();
    const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
    if (!res.ok) throw new AxiomError(data?.error ?? `HTTP ${res.status}`, res.status);
    return data;
  }

  // ---------- agents ----------
  health() { return this.request('GET', '/api/health'); }
  agents() { return this.request('GET', '/api/agents'); }
  providers() { return this.request('GET', '/api/providers'); }
  quota() { return this.request('GET', '/api/quota'); }

  // ---------- parallel runs ----------
  /** Runs tasks (or one prompt on several agents) in parallel. Returns { results }, or { winner, results } with mode: 'race'. */
  run(req, { signal } = {}) { return this.request('POST', '/api/run', { ...this.runDefaults, ...req, stream: false }, signal); }
  /** Same prompt to several agents (default: all enabled). */
  async fanOut(prompt, agents = 'all', opts = {}) { return (await this.run({ prompt, agents, ...opts })).results; }
  /** First successful answer wins; the others are cancelled. */
  race(tasks, opts = {}) { return this.run({ tasks, ...opts, mode: 'race' }); }
  /** Live events (start, text, status, handoff, result) while the tasks run. */
  async *stream(req, { signal } = {}) {
    let res;
    try {
      res = await this.fetch(this.url + '/api/run', { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-axiom': '1' }, body: JSON.stringify({ ...this.runDefaults, ...req, stream: true }) });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new AxiomError(`Cannot reach AXIOM at ${this.url}. Start it with \`axiom start\`.`, 0);
    }
    if (!res.ok) { const t = await res.text(); let m = t; try { m = JSON.parse(t).error; } catch {} throw new AxiomError(m || `HTTP ${res.status}`, res.status); }
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) yield JSON.parse(line); }
    }
    if (buf.trim()) yield JSON.parse(buf);
  }

  // ---------- full research investigations (plan → approve → research → peer review → dossier) ----------
  projects() { return this.request('GET', '/api/projects'); }
  createProject(title, description = '') { return this.request('POST', '/api/projects', { title, description }); }
  /** Starts an investigation. agents default to every enabled agent; director and synthesizer default to the first. */
  async investigate({ projectId, question, agents, director, synthesizer, strategy, kind, reviewRounds }) {
    const ids = agents ?? (await this.agents()).filter(a => a.enabled).map(a => a.id);
    if (!ids.length) throw new AxiomError('No enabled agents', 400);
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/investigations`, {
      question, agentIds: ids, directorAgentId: director ?? ids[0], synthesizerAgentId: synthesizer ?? ids[0], strategy, kind, reviewRounds, autoPlan: true,
    });
  }
  investigation(id) { return this.request('GET', `/api/investigations/${encodeURIComponent(id)}`); }
  /** Approves the plan the director proposed (optionally edited). Research starts only after this. */
  approve(id, plan) { return this.request('POST', `/api/investigations/${encodeURIComponent(id)}/approve`, plan ? { plan } : {}); }
  stop(id) { return this.request('POST', `/api/investigations/${encodeURIComponent(id)}/stop`); }
  resume(id) { return this.request('POST', `/api/investigations/${encodeURIComponent(id)}/resume`); }
  dossier(id) { return this.request('GET', `/api/investigations/${encodeURIComponent(id)}/dossier.md`); }
  /** Polls until the investigation reaches one of `until` (default: awaiting_approval, paused or a final state). */
  async waitFor(id, { until = ['awaiting_approval', 'paused', ...DONE], intervalMs = 3000, timeoutMs = 3_600_000, signal, onStatus } = {}) {
    const end = Date.now() + timeoutMs;
    let last = '';
    while (true) {
      const d = await this.investigation(id);
      const s = d.investigation.status;
      if (s !== last) { last = s; onStatus?.(s, d); }
      if (until.includes(s)) return d;
      if (Date.now() > end) throw new AxiomError(`Timed out waiting for ${id} (status ${s})`, 408);
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      await sleep(intervalMs);
    }
  }
}
