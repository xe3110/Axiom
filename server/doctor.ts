// `npm run doctor`: detects providers and runs a real round-trip (including session continuation)
// through each AXIOM adapter. Nothing is mocked; failures are reported as they occur.
import './env.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AXIOM_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'axiom-doctor-'));
const { detectProviders, PROVIDERS } = await import('./agents/registry.ts');
const { collect } = await import('./agents/types.ts');

const only = process.argv.slice(2);
const info = await detectProviders(true);
console.log('\nAXIOM provider doctor\n');
for (const p of info) {
  if (only.length && !only.includes(p.id)) continue;
  console.log(`● ${p.name} [${p.id}] — ${p.available ? 'detected' : 'NOT AVAILABLE'}: ${p.detail}`);
  if (!p.available) continue;
  const model = process.env[`AXIOM_DOCTOR_MODEL_${p.id.replace(/-/g, '_').toUpperCase()}`] ?? (p.id === 'claude-code' ? 'haiku' : p.id === 'ollama' ? p.models[0] : null);
  const agent = PROVIDERS[p.id].create({ id: `doctor-${p.id}`, name: p.id, provider: p.id, model, defaultRole: null, enabled: true, timeoutSec: 180, maxSteps: 2, maxConcurrent: 1, effort: null, color: '#000000', createdAt: '' });
  const t0 = Date.now();
  try {
    const events: string[] = [];
    const r1 = await collect((async function* () {
      for await (const e of agent.stream({ taskId: `doc1-${p.id}`, system: 'You are a test agent. Follow instructions exactly.', prompt: 'Remember the codeword PERIDOT. Reply with exactly: READY' }, { signal: AbortSignal.timeout(200000), timeoutMs: 180000 })) {
        events.push(e.type);
        yield e;
      }
    })());
    console.log(`   turn 1: ${JSON.stringify(r1.text.trim().slice(0, 80))} · session=${r1.sessionId} · ${Date.now() - t0}ms · events=${[...new Set(events)].join(',')} · usage=${JSON.stringify(r1.usage)}`);
    const t1 = Date.now();
    const r2 = await agent.execute({ taskId: `doc2-${p.id}`, system: 'You are a test agent. Follow instructions exactly.', prompt: 'What was the codeword? Reply with the codeword only.', sessionId: r1.sessionId }, { signal: AbortSignal.timeout(200000), timeoutMs: 180000 });
    const ok = /peridot/i.test(r2.text);
    console.log(`   turn 2 (resume): ${JSON.stringify(r2.text.trim().slice(0, 80))} · ${ok ? 'SESSION CONTINUATION OK' : 'session continuation FAILED'} · ${Date.now() - t1}ms`);
  } catch (e: any) {
    console.log(`   ✗ FAILED after ${Date.now() - t0}ms: [${e.code ?? 'error'}] ${String(e.message).slice(0, 300)}`);
  }
}
console.log('');
