// Lab-coordination tests: messaging rules and delivery, shared knowledge visibility,
// guardrails and supervisor decisions. Throwaway database; no AI provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AXIOM_DATA_DIR = mkdtempSync(join(tmpdir(), 'axiom-lab-test-'));
const store = await import('../server/store.ts');
const { seedRoles } = await import('../server/research/roles.ts');
const { call } = await import('../server/runtime/runtime.ts');
const { newScratch } = await import('../server/runtime/types.ts');
const { taskContext } = await import('../server/research/context.ts');
const { guardrailStatus, restartDecision, recordRestart, updateGuardrails, FLAP_MAX } = await import('../server/research/guardrails.ts');
const { activity } = await import('../server/bus.ts');

seedRoles();
for (const id of ['a1', 'a2', 'a3']) store.upsertAgent({ id, name: id, provider: 'ollama', model: 'x', defaultRole: null, enabled: true, timeoutSec: 60, maxSteps: 4, maxConcurrent: 1, effort: null, color: '#123456' });
const project = store.createProject('Lab test project');
const mkInv = () => store.createInvestigation({ projectId: project.id, question: 'Does A modulate B in model organisms?', kind: 'question', strategy: 'independent', config: { agentIds: ['a1', 'a2', 'a3'], directorAgentId: 'a1', synthesizerAgentId: 'a1', reviewRounds: 1 } });
const inv = mkInv();

const ac = new AbortController();
function agentCtx(agentId: string, stage: any, invId = inv.id) {
  const t = store.createTask({ investigationId: invId, stage, roleId: 'evidence', agentId, title: 't', instructions: 'i' }).id;
  return { principal: { kind: 'agent' as const, agentId, roleId: 'evidence', taskId: t, investigationId: invId, projectId: project.id, stage }, scratch: newScratch(), signal: ac.signal };
}

test('agents may only message the lead during independent stages; peers from review on', async () => {
  const inv1 = agentCtx('a1', 'investigation');
  assert.equal((await call('sendMessage', { to: 'a2', body: 'psst, my finding is…' }, inv1)).error?.code, 'PERMISSION');
  assert.equal((await call('sendMessage', { to: 'all', body: 'hello all' }, inv1)).error?.code, 'PERMISSION');
  assert.ok((await call('sendMessage', { to: 'lead', body: 'Blocked: PubMed is rate limiting' }, inv1)).ok);
  const rev = agentCtx('a1', 'review');
  assert.ok((await call('sendMessage', { to: 'a2', body: 'Which cohort was F-1 based on?' }, rev)).ok);
  assert.equal((await call('sendMessage', { to: 'nobody', body: 'x' }, rev)).error?.code, 'NOT_FOUND');
  assert.equal((await call('sendMessage', { to: 'a1', body: 'x' }, rev)).error?.code, 'VALIDATION');
});

test('messages queue per recipient and are acknowledged once delivered', () => {
  const m1 = store.insertMessage({ investigationId: inv.id, from: 'lead', to: 'all', body: 'Focus on primate data' });
  const m2 = store.insertMessage({ investigationId: inv.id, from: 'lead', to: 'a3', body: 'Check the 2017 reanalysis' });
  const forA3 = store.pendingMessagesFor(inv.id, 'a3').map(m => m.id);
  assert.ok(forA3.includes(m1.id) && forA3.includes(m2.id));
  assert.ok(!store.pendingMessagesFor(inv.id, 'a2').some(m => m.id === m2.id), 'direct messages go only to their recipient');
  store.markDelivered([m1.id, m2.id], 'a3', null, inv.id);
  assert.equal(store.pendingMessagesFor(inv.id, 'a3').filter(m => m.from === 'lead').length, 0);
  assert.ok(store.pendingMessagesFor(inv.id, 'a2').some(m => m.id === m1.id), 'a broadcast stays queued for agents that have not received it');
  const listed = store.listMessages(inv.id).find(m => m.id === m1.id)!;
  assert.deepEqual(listed.deliveredTo.map(d => d.agentId), ['a3']);
  assert.ok(!store.pendingMessagesFor(inv.id, 'a1').some(m => m.from === 'a1'), 'agents never receive their own messages');
});

test('per-agent message limit is enforced', async () => {
  const inv2 = mkInv();
  updateGuardrails(inv2.id, { maxMessagesPerAgent: 2 });
  const ctx = agentCtx('a2', 'review', inv2.id);
  assert.ok((await call('sendMessage', { to: 'lead', body: '1' }, ctx)).ok);
  assert.ok((await call('sendMessage', { to: 'lead', body: '2' }, ctx)).ok);
  assert.equal((await call('sendMessage', { to: 'lead', body: '3' }, ctx)).error?.code, 'LIMIT');
});

test('knowledge store respects independence and ownership', async () => {
  const c1 = agentCtx('a1', 'investigation');
  const k1 = await call<any>('storeKnowledge', { category: 'method', title: 'MeSH terms work better', content: 'Searching PubMed with MeSH "Caloric Restriction" beats free text.' }, c1);
  assert.ok(k1.ok, JSON.stringify(k1.error));
  store.insertKnowledge({ projectId: project.id, investigationId: inv.id, author: 'lead', category: 'context', title: 'Lead note', content: 'Prefer randomized trials.' });

  const c2 = agentCtx('a2', 'investigation');
  const seen = await call<any[]>('queryKnowledge', {}, c2);
  assert.ok(!seen.value!.some(k => k.knowledgeId === k1.value.knowledgeId), 'peer entries hidden during investigation');
  assert.ok(seen.value!.some(k => k.author === 'lead'), 'lead entries visible to everyone');
  const ctxText = JSON.stringify(taskContext(c2.principal.taskId));
  assert.ok(!ctxText.includes('MeSH terms work better') && ctxText.includes('Lead note'));
  const mem = await call<any[]>('searchMemory', { query: 'MeSH caloric restriction PubMed' }, c2);
  assert.ok(!mem.value!.some(h => h.refId === k1.value.knowledgeId), 'searchMemory applies the same rule');

  const r2 = agentCtx('a2', 'review');
  const found = await call<any[]>('queryKnowledge', { query: 'MeSH PubMed' }, r2);
  assert.ok(found.value!.some(k => k.knowledgeId === k1.value.knowledgeId), 'visible from review on');
  assert.equal((await call('removeKnowledge', { knowledgeId: k1.value.knowledgeId }, r2)).error?.code, 'PERMISSION');
  assert.ok((await call('removeKnowledge', { knowledgeId: k1.value.knowledgeId }, c1)).ok);
  assert.equal(store.getKnowledge(k1.value.knowledgeId), undefined);
});

test('supervisor: restart budget and crash-loop detection', () => {
  const inv3 = mkInv();
  updateGuardrails(inv3.id, { maxRestartsPerAgent: 10 });
  const i = store.getInvestigation(inv3.id)!;
  for (let n = 0; n < FLAP_MAX; n++) {
    assert.equal(restartDecision(inv3.id, 'a1').allowed, true);
    recordRestart(i, 'a1', 'T-x', 'timeout', 4);
  }
  const d = restartDecision(inv3.id, 'a1');
  assert.equal(d.allowed, false);
  assert.match((d as any).reason, /crash loop/);
  assert.equal(restartDecision(inv3.id, 'a2').allowed, true, 'other agents unaffected');

  const inv4 = mkInv();
  updateGuardrails(inv4.id, { maxRestartsPerAgent: 1 });
  recordRestart(store.getInvestigation(inv4.id)!, 'a2', 'T-y', 'provider error', 4);
  assert.match((restartDecision(inv4.id, 'a2') as any).reason, /restart limit/);
});

test('guardrails trip on turn limits and can be raised', () => {
  const inv5 = mkInv();
  const t = store.createTask({ investigationId: inv5.id, stage: 'investigation', roleId: 'evidence', agentId: 'a1', title: 't', instructions: 'i' });
  for (let s = 1; s <= 3; s++) store.addTurn(t.id, 'a1', inv5.id, s, 'response', 'reply');
  assert.equal(guardrailStatus(inv5.id).usage.agentTurns, 3);
  updateGuardrails(inv5.id, { maxAgentTurns: 3 });
  assert.match(guardrailStatus(inv5.id).tripped ?? '', /agent-turn limit/);
  updateGuardrails(inv5.id, { maxAgentTurns: 10 });
  assert.equal(guardrailStatus(inv5.id).tripped, null);
  // unknown keys and negative values are ignored
  const g = updateGuardrails(inv5.id, { maxAgentTurns: -1, bogus: 5 } as any);
  assert.equal(g.limits.maxAgentTurns, 10);
  void activity;
});
