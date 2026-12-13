// Free-loop tests: quota detection and reset parsing, provider rest periods, refusal of billed
// logins, and handing a task to another agent. Throwaway database; no AI provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AXIOM_DATA_DIR = mkdtempSync(join(tmpdir(), 'axiom-quota-test-'));
delete process.env.AXIOM_ALLOW_PAID;
delete process.env.ANTHROPIC_API_KEY;
const store = await import('../server/store.ts');
const { seedRoles } = await import('../server/research/roles.ts');
const { call } = await import('../server/runtime/runtime.ts');
const { newScratch } = await import('../server/runtime/types.ts');
const { classifyLimit, parseReset, markExhausted, restFor, restingProviders, clearRest, claudeBillingProblem, labPlan, setLabPlan, planFor, providerKeyEnv } = await import('../server/agents/quota.ts');
const { handOff, pickSubstitute } = await import('../server/research/handoff.ts');

const FROM = Date.parse('2026-12-13T10:00:00Z');
const H = 3_600_000;

test('used-up quotas are told apart from brief rate limits, with the stated reset time', () => {
  const gemini = classifyLimit('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 161h21m59s.', FROM);
  assert.ok(gemini.exhausted && gemini.until === FROM + 161 * H + 21 * 60_000 + 59_000);
  const codex = classifyLimit("You've hit your usage limit. Try again in 2 days 3 hours.", FROM);
  assert.ok(codex.exhausted && codex.until === FROM + 51 * H);
  const claude = classifyLimit('Claude AI usage limit reached|1797200000', FROM);
  assert.ok(claude.exhausted && claude.until === 1797200000 * 1000);
  // No reset stated: rest for an hour rather than hammering the provider.
  const vague = classifyLimit('429 RESOURCE_EXHAUSTED', FROM);
  assert.ok(vague.exhausted && vague.until === FROM + H);
  // Brief limits are retried, not rested.
  for (const m of ['429 Too Many Requests: rate limit, retry after 20 seconds', 'Quota exceeded for quota metric requests per minute', 'Overloaded']) {
    assert.equal(classifyLimit(m, FROM).exhausted, false, m);
  }
  assert.equal(parseReset('no time here', FROM), null);
});

test('a resting provider is remembered until its reset, then released', () => {
  markExhausted('antigravity', FROM + 2 * H, 'quota');
  assert.ok(restFor('antigravity', FROM + H));
  assert.equal(restFor('antigravity', FROM + 3 * H), null);
  assert.equal(restingProviders(FROM + H).length, 1);
  assert.equal(restingProviders(FROM + 3 * H).length, 0, 'expired rests are cleared');
  markExhausted('codex', Date.now() + H, 'quota');
  clearRest('codex');
  assert.equal(restFor('codex'), null);
});

test('lab plan defaults to free, can be switched, and each agent can override it', () => {
  assert.equal(labPlan(), 'free');
  assert.equal(planFor({ plan: 'inherit' }), 'free');
  assert.equal(planFor({ plan: 'paid' }), 'paid', 'per-agent override');
  setLabPlan('paid');
  assert.equal(planFor({ plan: 'inherit' }), 'paid');
  assert.equal(planFor({ plan: 'free' }), 'free', 'an agent can stay free on a paid lab');
  setLabPlan('free');
});

test('billed logins are refused on the Free plan and allowed on the Paid plan', () => {
  assert.equal(claudeBillingProblem('none', 'free'), null, 'subscription login');
  assert.equal(claudeBillingProblem(undefined, 'free'), null);
  assert.match(claudeBillingProblem('ANTHROPIC_API_KEY', 'free', 'Claude')!, /bills per token.*Claude is on the Free plan/);
  assert.equal(claudeBillingProblem('ANTHROPIC_API_KEY', 'paid'), null);
});

test('provider API keys reach a CLI only for agents on the Paid plan, and are redacted', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-0123456789abcdef';
  const { providerEnv, redact } = await import('../server/security.ts');
  assert.deepEqual(providerKeyEnv({ plan: 'inherit', provider: 'claude-code' }), [], 'free lab: no keys');
  assert.equal(providerEnv(providerKeyEnv({ plan: 'free', provider: 'claude-code' })).ANTHROPIC_API_KEY, undefined);
  assert.equal(providerEnv(providerKeyEnv({ plan: 'paid', provider: 'claude-code' })).ANTHROPIC_API_KEY, process.env.ANTHROPIC_API_KEY);
  assert.deepEqual(providerKeyEnv({ plan: 'paid', provider: 'ollama' }), []);
  assert.ok(!redact(`key is ${process.env.ANTHROPIC_API_KEY}`).includes('0123456789abcdef'));
  delete process.env.ANTHROPIC_API_KEY;
});

test('a task is handed to an agent with room left, local models last, never to a finding\'s own author', async () => {
  seedRoles();
  const agent = (id: string, provider: any) => store.upsertAgent({ id, name: id, provider, model: null, defaultRole: null, enabled: true, timeoutSec: 60, maxSteps: 4, maxConcurrent: 1, effort: null, color: '#123456' });
  agent('cl', 'claude-code'); agent('cx', 'codex'); agent('gm', 'antigravity'); agent('ll', 'ollama');
  const all = new Set(['claude-code', 'codex', 'antigravity', 'ollama'] as const);
  const project = store.createProject('Quota test');
  const inv = store.createInvestigation({ projectId: project.id, question: 'Does A cause B?', kind: 'question', strategy: 'independent', config: { agentIds: ['gm', 'cl', 'll'], directorAgentId: 'cl', synthesizerAgentId: 'cl', reviewRounds: 1 } });
  markExhausted('antigravity', Date.now() + 100 * H, 'Individual quota reached');

  // Investigation task of the resting Gemini agent goes to a cloud agent from this investigation first.
  const t1 = store.createTask({ investigationId: inv.id, stage: 'investigation', roleId: 'evidence', agentId: 'gm', title: 'Gemini task', instructions: 'i' });
  const sub1 = await handOff(inv, t1, 'quota used up', new Set(all));
  assert.equal(sub1?.id, 'cl');
  const moved = store.getTask(t1.id)!;
  assert.equal(moved.agentId, 'cl'); assert.equal(moved.status, 'pending'); assert.equal(moved.attempt, 0);

  // Claude runs out too: the same task moves on, never back to Gemini; Codex (cloud) before Local Llama.
  markExhausted('claude-code', Date.now() + 5 * H, '5-hour limit reached');
  const sub2 = await handOff(inv, store.getTask(t1.id)!, 'quota used up', new Set(all));
  assert.equal(sub2?.id, 'cx');

  // A review of Codex's findings can't go to Codex: it falls to the local model.
  const scratch = newScratch();
  const pub = await call('publishFinding', { claim: 'A raises B in mice', explanation: 'Model reasoning only.', classification: 'speculative', confidence: 0.3 },
    { principal: { kind: 'agent', agentId: 'cx', roleId: 'evidence', taskId: t1.id, investigationId: inv.id, projectId: project.id, stage: 'investigation' }, scratch, signal: new AbortController().signal });
  assert.ok(pub.ok, JSON.stringify(pub.error));
  const fid = (pub.value as any).findingId;
  const review = store.createTask({ investigationId: inv.id, stage: 'review', roleId: 'critic', agentId: 'gm', title: 'Review', instructions: 'i', targetFindingIds: [fid] });
  assert.equal((await pickSubstitute(inv, review, new Set(['gm']), new Set(all)))?.id, 'll');

  // Revisions belong to the author: no handoff, original findings stand.
  const rev = store.createTask({ investigationId: inv.id, stage: 'revision', roleId: 'evidence', agentId: 'gm', title: 'Revise', instructions: 'i' });
  assert.equal(await handOff(inv, rev, 'quota used up', new Set(all)), null);
  assert.match(store.getTask(rev.id)!.error!, /original findings stand/);

  // Nobody left with room: the task fails with a clear reason instead of calling a resting provider.
  markExhausted('codex', Date.now() + H, 'usage limit'); markExhausted('ollama', Date.now() + H, 'quota');
  const t3 = store.createTask({ investigationId: inv.id, stage: 'synthesis', roleId: 'synthesizer', agentId: 'cl', title: 'Synthesize', instructions: 'i' });
  assert.equal(await handOff(inv, t3, 'quota used up', new Set(all)), null);
  assert.match(store.getTask(t3.id)!.error!, /no other agent is free/);
});
