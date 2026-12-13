// Developer SDK tests: parallel runs, race, round-robin map, streaming, concurrency limits and the
// free-loop handoff. Agents here are the SDK's own function agents (`{ id, run }`), which is a real
// SDK feature; no AI provider is called. Throwaway data directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'axiom-swarm-test-'));
const { createAxiom } = await import('../sdk/index.ts');
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }, { once: true });
});

const echo = (id: string, ms: number, maxConcurrent = 4) => ({ id, maxConcurrent, run: async ({ prompt, signal }: { prompt: string; signal: AbortSignal }) => { await sleep(ms, signal); return `${id}:${prompt}`; } });

test('fanOut runs agents in parallel and keeps order', async () => {
  const ax = await createAxiom({ dataDir, agents: [echo('a', 300), echo('b', 300), echo('c', 300)] });
  const t = Date.now();
  const r = await ax.fanOut('hi');
  const ms = Date.now() - t;
  assert.deepEqual(r.map(x => x.text), ['a:hi', 'b:hi', 'c:hi']);
  assert.ok(r.every(x => x.ok));
  assert.ok(ms < 800, `expected parallel (~300ms), took ${ms}ms`);
  assert.equal(ax.usage().a.calls, 1);
});

test('race returns the fastest answer and cancels the rest', async () => {
  const ax = await createAxiom({ dataDir, agents: [echo('slow', 2000), echo('fast', 50)] });
  const t = Date.now();
  const { winner, results } = await ax.race([{ agent: 'slow', prompt: 'x' }, { agent: 'fast', prompt: 'x' }]);
  assert.equal(winner?.agent, 'fast');
  assert.ok(Date.now() - t < 1000, 'slow agent was cancelled');
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'CANCELLED');
});

test('map spreads items round-robin and respects per-agent concurrency', async () => {
  let active = 0, peak = 0;
  const counted = { id: 'solo', maxConcurrent: 1, run: async ({ prompt }: { prompt: string }) => { active++; peak = Math.max(peak, active); await sleep(40); active--; return prompt.toUpperCase(); } };
  const ax = await createAxiom({ dataDir, agents: [counted, echo('pair', 40)] });
  const r = await ax.map(['a', 'b', 'c', 'd'], s => s);
  assert.deepEqual(r.map(x => x.agent), ['solo', 'pair', 'solo', 'pair']);
  assert.deepEqual(r.map(x => x.text), ['A', 'pair:b', 'C', 'pair:d']);
  assert.equal(peak, 1, 'solo never ran two calls at once');
});

test('stream yields text deltas and results', async () => {
  const ax = await createAxiom({ dataDir, agents: [{ id: 'streamer', run: async function* () { yield 'hel'; yield 'lo'; } }] });
  const types: string[] = []; let text = '';
  for await (const e of ax.stream([{ agent: 'streamer', prompt: 'p' }])) {
    types.push(e.type);
    if (e.type === 'text') text += e.delta;
  }
  assert.equal(text, 'hello');
  assert.deepEqual([types[0], types.at(-1)], ['start', 'result']);
});

test('quota used up: agent rests and the task is handed to another agent', async () => {
  let calls = 0;
  const broke = { id: 'broke', run: async () => { calls++; throw new Error('You have hit your usage limit. Resets in 5h'); } };
  const ax = await createAxiom({ dataDir, agents: [broke, echo('spare', 10)] });
  const [r] = await ax.all([{ agent: 'broke', prompt: 'q' }]);
  assert.equal(r.ok, true);
  assert.equal(r.agent, 'spare');
  assert.deepEqual(r.handedOffFrom, ['broke']);
  assert.ok(ax.resting().some(x => x.provider === 'custom:broke'));
  // Resting: not called again, handed off straight away.
  const [r2] = await ax.all([{ agent: 'broke', prompt: 'q' }]);
  assert.equal(r2.agent, 'spare');
  assert.equal(calls, 1);
  // fallback: false reports the quota instead.
  const [r3] = await ax.all([{ agent: 'broke', prompt: 'q' }], { fallback: false });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'QUOTA');
});

test('failures are results, not exceptions', async () => {
  const ax = await createAxiom({ dataDir, agents: [{ id: 'bad', run: async () => { throw new Error('boom'); } }] });
  const [a, b] = await ax.all([{ agent: 'bad', prompt: 'x' }, { agent: 'nobody', prompt: 'x' }]);
  assert.equal(a.ok, false); assert.match(a.error!, /boom/);
  assert.equal(b.code, 'UNKNOWN_AGENT');
  assert.throws(() => ax.add({ id: 'bad', run: async () => '' }), /already in the pool/);
  assert.throws(() => ax.add({ provider: 'nope' as any }), /Unknown provider/);
});

test('provider agents default to the Free plan', async () => {
  const ax = await createAxiom({ dataDir, agents: [] });
  const claude = ax.add({ provider: 'claude-code', id: 'c1' });
  assert.equal(claude.provider, 'claude-code');
  const { planFor } = await import('../server/agents/quota.ts');
  assert.equal(planFor({ plan: 'free' }), 'free');
  const paid = await createAxiom({ dataDir, agents: [{ provider: 'codex', id: 'x1' }], plan: 'paid' });
  assert.equal(paid.agent('x1').provider, 'codex');
});

// ---------------- paid plan with API keys passed in code ----------------
// Dummy key strings only; no provider is called. `/usr/bin/env` stands in for a provider CLI to show
// exactly which variables a spawned agent process receives.
const FAKE = { anthropic: 'sk-ant-test' + 'x'.repeat(30), openai: 'sk-test' + 'y'.repeat(30), gemini: 'AIza' + 'z'.repeat(35) };

async function spawnedEnv(config: any) {
  const { runProcess } = await import('../server/agents/process.ts');
  const { providerKeyEnv, providerKeyValues } = await import('../server/agents/quota.ts');
  let out = '';
  for await (const l of runProcess({ bin: '/usr/bin/env', args: [], cwd: dataDir, signal: new AbortController().signal, timeoutMs: 5000, key: 'env-' + Math.random(), envAllow: providerKeyEnv(config), envExtra: providerKeyValues(config) })) out += (l as any).value + '\n';
  return out;
}

test('keys need the Paid plan and are checked up front', async () => {
  await assert.rejects(createAxiom({ dataDir, agents: ['claude-code'], keys: { anthropic: FAKE.anthropic } }), /plan is Free/);
  await assert.rejects(createAxiom({ dataDir, agents: [{ provider: 'claude-code', apiKey: FAKE.anthropic }] }), /needs the Paid plan/);
  await assert.rejects(createAxiom({ dataDir, plan: 'paid', agents: ['claude-code'], keys: { anthropic: 'nope' } }), /looks wrong/);
  await assert.rejects(createAxiom({ dataDir, plan: 'paid', agents: ['claude-code'], keys: { anthropic: FAKE.openai } }), /Anthropic key/);
  await assert.rejects(createAxiom({ dataDir, plan: 'paid', agents: ['claude-code'], keys: { mistral: FAKE.openai } as any }), /Unknown key/);
  await assert.rejects(createAxiom({ dataDir, plan: 'paid', agents: [{ provider: 'ollama', model: 'x', apiKey: FAKE.openai }] }), /does not use an API key/);
});

test('a paid agent gets its own key in its CLI environment; free agents and other providers do not', async () => {
  const ax = await createAxiom({ dataDir, plan: 'paid', keys: FAKE, agents: ['claude-code', 'codex', { provider: 'codex', id: 'codex-free', plan: 'free' }] });
  assert.equal(ax.agent('claude').credentials, 'key');
  assert.equal(ax.agent('claude').plan, 'paid');
  assert.equal(ax.agent('codex-free').credentials, 'login');
  // Per-agent apiKey on an otherwise free pool.
  const solo = await createAxiom({ dataDir, agents: [{ provider: 'claude-code', id: 'c-paid', plan: 'paid', apiKey: FAKE.anthropic }, { provider: 'claude-code', id: 'c-free' }] });
  assert.equal(solo.agent('c-paid').credentials, 'key');
  assert.equal(solo.agent('c-free').credentials, 'login');
  assert.equal(solo.agent('c-free').plan, 'free');
});

test('key reaches the spawned process only on Paid, and is redacted everywhere', async () => {
  const { setAgentKey } = await import('../server/agents/keys.ts');
  const { redact } = await import('../server/security.ts');
  const paid = { id: 'p', provider: 'claude-code', plan: 'paid' } as any;
  const free = { id: 'f', provider: 'claude-code', plan: 'free' } as any;
  setAgentKey(paid, FAKE.anthropic);
  setAgentKey(free, FAKE.anthropic);
  assert.match(await spawnedEnv(paid), new RegExp(`ANTHROPIC_API_KEY=${FAKE.anthropic}`));
  assert.doesNotMatch(await spawnedEnv(free), /ANTHROPIC_API_KEY/);
  const codex = { id: 'c', provider: 'codex', plan: 'paid' } as any;
  setAgentKey(codex, FAKE.openai);
  const env = await spawnedEnv(codex);
  assert.match(env, /CODEX_API_KEY=sk-test/);
  assert.doesNotMatch(env, /ANTHROPIC_API_KEY/, 'one agent never sees another provider\'s key');
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined, 'keys are never put in process.env');
  assert.ok(!redact(`oops ${FAKE.anthropic} leaked`).includes(FAKE.anthropic));
});

test('a custom agent that echoes a key gets it redacted from results', async () => {
  const ax = await createAxiom({ dataDir, plan: 'paid', keys: { gemini: FAKE.gemini }, agents: [{ provider: 'antigravity', model: 'm' }, { id: 'leaky', run: async () => `key is ${FAKE.gemini}` }] });
  const r = await ax.agent('leaky').ask('x');
  assert.ok(r.ok && !r.text.includes(FAKE.gemini));
});
