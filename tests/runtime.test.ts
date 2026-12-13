// Core runtime tests: sandbox isolation, permissions, validation, scientific-integrity rules.
// Uses a throwaway database; no AI provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AXIOM_DATA_DIR = mkdtempSync(join(tmpdir(), 'axiom-test-'));
const store = await import('../server/store.ts');
const { seedRoles } = await import('../server/research/roles.ts');
const { executeProgram } = await import('../server/runtime/sandbox.ts');
const { call, agentFunctionNames, apiDeclaration } = await import('../server/runtime/runtime.ts');
const { newScratch } = await import('../server/runtime/types.ts');
const { extractProgram } = await import('../server/research/prompts.ts');
const { redact } = await import('../server/security.ts');
const { excerptAppearsIn } = await import('../server/literature/index.ts');
const { taskContext } = await import('../server/research/context.ts');

seedRoles();
for (const id of ['a1', 'a2', 'a3']) store.upsertAgent({ id, name: id, provider: 'ollama', model: 'x', defaultRole: null, enabled: true, timeoutSec: 60, maxSteps: 4, maxConcurrent: 1, effort: null, color: '#123456' });
const project = store.createProject('Test project');
const inv = store.createInvestigation({ projectId: project.id, question: 'Why does X cause Y in test organisms?', kind: 'question', strategy: 'independent', config: { agentIds: ['a1', 'a2', 'a3'], directorAgentId: 'a1', synthesizerAgentId: 'a1', reviewRounds: 1 } });
const verified = store.saveSource(project.id, { kind: 'paper', title: 'X causes Y via Z', authors: ['A. Author'], year: 2020, doi: '10.1234/xyz', url: null, venue: 'J Test', abstract: 'We show that X causes Y through the Z pathway in mice.', provider: 'crossref', externalId: '10.1234/xyz', verified: true, verificationNote: 'test' });
const verified2 = store.saveSource(project.id, { kind: 'paper', title: 'Replication of X→Y', authors: ['B. Author'], year: 2022, doi: '10.1234/abc', url: null, venue: 'J Test', abstract: 'Replicated.', provider: 'crossref', externalId: '10.1234/abc', verified: true, verificationNote: 'test' });
const unverified = store.saveSource(project.id, { kind: 'other', title: 'Recalled paper', authors: [], year: null, doi: null, url: null, venue: null, abstract: null, provider: 'model-recalled', externalId: 'recall:x', verified: false, verificationNote: 'UNVERIFIED' });

const ac = new AbortController();
function agentCtx(agentId: string, stage: any, roleId = 'evidence', taskId?: string) {
  const t = taskId ?? store.createTask({ investigationId: inv.id, stage, roleId, agentId, title: 't', instructions: 'i' }).id;
  return { principal: { kind: 'agent' as const, agentId, roleId, taskId: t, investigationId: inv.id, projectId: project.id, stage }, scratch: newScratch(), signal: ac.signal };
}

test('sandbox blocks filesystem, network, process and eval', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const probes = [
    `return typeof require`, `return typeof process`, `return typeof fetch`,
    `try { eval('1+1'); return 'eval ran' } catch (e) { return 'blocked' }`,
    `try { return new Function('return this')() ? 'fn ran' : '' } catch (e) { return 'blocked' }`,
    `try { const p = this.constructor.constructor('return process')(); return p.mainModule ? 'escaped' : typeof p } catch (e) { return 'blocked' }`,
  ];
  const results = [];
  for (const code of probes) results.push((await executeProgram(code, [], ctx)).value);
  assert.deepEqual(results.slice(0, 3), ['undefined', 'undefined', 'undefined']);
  assert.equal(results[3], 'blocked');
  assert.equal(results[4], 'blocked');
  assert.equal(results[5], 'blocked');
});

test('sandbox enforces wall-clock and call limits; runs TypeScript', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const loop = await executeProgram('while (true) {}', [], ctx, { cpuTimeoutMs: 300 });
  assert.equal(loop.ok, false);
  const hang = await executeProgram('await new Promise(() => {})', [], ctx, { wallTimeoutMs: 500 });
  assert.equal(hang.error?.code, 'LIMIT');
  const many = await executeProgram('for (let i = 0; i < 5; i++) await axiom.getResearchStatus({}); return "x"', ['getResearchStatus'], ctx, { maxCalls: 3 });
  assert.equal(many.ok, false);
  assert.match(many.error!.message, /Execution limit/);
  const ts = await executeProgram('const n: number = 2; const s = await axiom.getResearchStatus({}); console.log("stage", s.stage); return n * 21', ['getResearchStatus'], ctx);
  assert.equal(ts.ok, true);
  assert.equal(ts.value, 42);
  assert.deepEqual(ts.logs, ['stage planning']);
});

test('functions not granted to the program are unreachable', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const r = await executeProgram('return typeof axiom.submitCritique', agentFunctionNames('evidence', 'investigation'), ctx);
  assert.equal(r.value, 'undefined');
  assert.ok(!apiDeclaration('evidence', 'investigation').includes('submitCritique('));
  assert.ok(apiDeclaration('synthesizer', 'synthesis').includes('updateResearchDossier('));
});

test('stage and role permissions are enforced by the dispatcher', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const r = await call('submitResearchPlan', {}, ctx);
  assert.equal(r.error?.code, 'PERMISSION');
  const sys = await call('createResearchTask', {}, ctx);
  assert.equal(sys.error?.code, 'PERMISSION');
});

test('validation errors are structured', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const r = await call('publishFinding', { claim: '', classification: 'certain' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'VALIDATION');
});

test('strong classifications require verified supporting sources; unknown sources rejected', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const base = { claim: 'X causes Y', explanation: 'Because Z.', confidence: 0.7 };
  assert.equal((await call('publishFinding', { ...base, classification: 'supported', evidence: [] }, ctx)).error?.code, 'PRECONDITION');
  assert.equal((await call('publishFinding', { ...base, classification: 'supported', evidence: [{ sourceId: unverified.id, stance: 'supports' }] }, ctx)).error?.code, 'PRECONDITION');
  assert.equal((await call('publishFinding', { ...base, classification: 'established', evidence: [{ sourceId: verified.id, stance: 'supports' }] }, ctx)).error?.code, 'PRECONDITION');
  assert.equal((await call('publishFinding', { ...base, classification: 'plausible', evidence: [{ sourceId: 'S-0000000000', stance: 'supports' }] }, ctx)).error?.code, 'NOT_FOUND');
  const ok = await call<any>('publishFinding', { ...base, classification: 'established', evidence: [{ sourceId: verified.id, stance: 'supports', excerpt: 'X causes Y through the Z pathway' }, { sourceId: verified2.id, stance: 'supports' }] }, ctx);
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
  assert.equal(ok.value.evidence[0].excerptVerified, true);
  assert.equal(ok.value.evidence[1].excerptVerified, false);
});

test('independence: agents cannot see each other\'s findings during investigation', async () => {
  const c2 = agentCtx('a2', 'investigation');
  const mine = await call<any>('publishFinding', { claim: 'a2 claim', explanation: 'e', classification: 'speculative', confidence: 0.3 }, c2);
  assert.ok(mine.ok);
  const c3 = agentCtx('a3', 'investigation');
  assert.equal((await call('getFinding', { findingId: mine.value.findingId }, c3)).error?.code, 'PERMISSION');
  const listed = await call<any[]>('listFindings', {}, c3);
  assert.equal(listed.value!.length, 0);
  assert.ok(!JSON.stringify(taskContext(c3.principal.taskId)).includes('a2 claim'));
  const r3 = agentCtx('a3', 'review', 'critic');
  assert.ok((await call('getFinding', { findingId: mine.value.findingId }, r3)).ok);
});

test('review → revision preserves lineage and enforces completion requirements', async () => {
  const author = agentCtx('a2', 'investigation');
  const f = await call<any>('publishFinding', { claim: 'claim to revise', explanation: 'e', classification: 'plausible', confidence: 0.6 }, author);
  const reviewTask = store.createTask({ investigationId: inv.id, stage: 'review', roleId: 'critic', agentId: 'a3', title: 'r', instructions: 'i', targetFindingIds: [f.value.findingId] });
  const rev = agentCtx('a3', 'review', 'critic', reviewTask.id);
  assert.equal((await call('completeResearchTask', { summary: 'done' }, rev)).error?.code, 'PRECONDITION');
  const own = agentCtx('a2', 'review', 'critic');
  assert.equal((await call('submitCritique', { findingId: f.value.findingId, verdict: 'agree', strongest: 's', weakest: 'w' }, own)).error?.code, 'PERMISSION');
  assert.ok((await call('submitCritique', { findingId: f.value.findingId, verdict: 'disagree', strongest: 's', weakest: 'w', alternativeExplanations: ['alt'] }, rev)).ok);
  assert.ok((await call('completeResearchTask', { summary: 'done' }, rev)).ok);

  const revisionCtx = agentCtx('a2', 'revision');
  assert.equal((await call('reviseFinding', { findingId: f.value.findingId, changeType: 'revised', rationale: 'x', classification: 'supported' }, revisionCtx)).error?.code, 'PRECONDITION');
  const other = agentCtx('a3', 'revision');
  assert.equal((await call('reviseFinding', { findingId: f.value.findingId, changeType: 'revised', rationale: 'x' }, other)).error?.code, 'PERMISSION');
  const r = await call<any>('reviseFinding', { findingId: f.value.findingId, changeType: 'revised', rationale: 'critique was right', confidence: 0.4, claim: 'narrower claim' }, revisionCtx);
  assert.ok(r.ok, JSON.stringify(r.error));
  assert.equal(r.value.version, 2);
  assert.equal(r.value.confidenceChange, -0.2);
  assert.equal(store.getFinding(f.value.findingId)!.status, 'superseded');
  const v2 = store.getFinding(r.value.findingId)!;
  assert.equal(v2.rootId, f.value.findingId);
  assert.equal(v2.parentId, f.value.findingId);
});

test('dossier references are built only from cited, stored sources', async () => {
  const synthTask = store.createTask({ investigationId: inv.id, stage: 'synthesis', roleId: 'synthesizer', agentId: 'a1', title: 's', instructions: 'i' });
  const ctx = agentCtx('a1', 'synthesis', 'synthesizer', synthTask.id);
  const r = await call<any>('updateResearchDossier', {
    executiveSummary: `X likely causes Y [${verified.id}] but see [S-ffffffffff].`,
    conclusions: [{ statement: 'X causes Y in mice', classification: 'supported', sourceIds: [verified.id] }, { statement: 'Z might generalize', classification: 'speculative' }],
  }, ctx);
  assert.ok(r.ok, JSON.stringify(r.error));
  assert.deepEqual(r.value.unknownIds, ['S-ffffffffff']);
  const md = store.listDossiers(inv.id)[0].markdown;
  assert.match(md, /14\. References/);
  assert.match(md, /X causes Y via Z/);
  assert.match(md, /unknown id/);
  assert.ok(!md.includes('Recalled paper'));
  const bad = await call('updateResearchDossier', { conclusions: [{ statement: 'Overclaim', classification: 'established', sourceIds: [] }] }, ctx);
  assert.equal(bad.error?.code, 'PRECONDITION');
});

test('every runtime call is traced', () => {
  const traces = store.listTraces(inv.id);
  assert.ok(traces.length > 10);
  assert.ok(traces.some(t => t.fn === 'publishFinding' && t.error?.startsWith('PRECONDITION')));
});

test('program extraction, redaction and excerpt matching', () => {
  assert.equal(extractProgram('thinking...\n```axiom\nawait axiom.getResearchStatus({})\n```'), 'await axiom.getResearchStatus({})');
  assert.equal(extractProgram('```js\nimport x from "y";\nconst r = await axiom.listFindings({});\n```'), 'const r = await axiom.listFindings({});');
  assert.equal(extractProgram('no code here'), null);
  assert.equal(redact('key sk-abcdefghijklmnopqrstuvwxyz123456 here'), 'key [REDACTED] here');
  assert.match(redact('Authorization: Bearer abcdefghijklmnop1234'), /\[REDACTED\]/);
  assert.equal(excerptAppearsIn('X causes Y through the Z', 'We show that X causes Y through the Z pathway.'), true);
  assert.equal(excerptAppearsIn('completely different statement about cats', 'We show that X causes Y.'), false);
});

test('null optional fields are treated as absent', async () => {
  const ctx = agentCtx('a1', 'investigation');
  const r = await call('searchMemory', { query: 'X causes Y', limit: null }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r.error));
});

test('personal .env values are redacted and never passed to provider CLIs', async () => {
  const { providerEnv } = await import('../server/security.ts');
  process.env.AXIOM_CONTACT_EMAIL = 'someone@example.org';
  process.env.NCBI_API_KEY = 'ncbi0123456789abcdef';
  try {
    assert.equal(redact('contact someone@example.org, key ncbi0123456789abcdef'), 'contact [REDACTED], key [REDACTED]');
    const env = providerEnv();
    assert.equal(env.AXIOM_CONTACT_EMAIL, undefined);
    assert.equal(env.NCBI_API_KEY, undefined);
  } finally {
    delete process.env.AXIOM_CONTACT_EMAIL; delete process.env.NCBI_API_KEY;
  }
});
