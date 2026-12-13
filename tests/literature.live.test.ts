// Live tests against public scholarly registries (needs network). Run: npm run test:live
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchLiterature, resolveDoi, verifyReference } from '../server/literature/index.ts';

test('each registry returns real records', async t => {
  for (const p of ['openalex', 'crossref', 'europepmc', 'pubmed', 'arxiv'] as const) {
    const r = await searchLiterature('circadian clock metabolism', [p], { limit: 2 });
    if (r.errors.some(e => e.provider === p && /rate limited/.test(e.error))) { t.diagnostic(`${p}: rate limited right now (external); fallback returned ${r.records.length} records`); continue; }
    assert.equal(r.errors.length, 0, `${p}: ${JSON.stringify(r.errors)}`);
    assert.ok(r.records.length > 0, `${p} returned nothing`);
    assert.ok(r.records[0].title.length > 5);
  }
});

test('DOI resolution distinguishes real and fabricated DOIs', async () => {
  const real = await resolveDoi('10.1038/nature14539'); // LeCun, Bengio & Hinton (2015) "Deep learning"
  assert.ok(real);
  assert.match(real!.title, /deep learning/i);
  assert.equal(await resolveDoi('10.9999/axiom.fabricated.2099.12345'), null);
});

test('verifyReference rejects a fabricated paper and accepts a real one', async () => {
  const fake = await verifyReference({ title: 'Quantum entanglement of mitochondrial cristae regulates circadian memory in zebrafish', year: 2021 });
  assert.equal(fake.verified, false);
  const real = await verifyReference({ title: 'Deep learning', doi: '10.1038/nature14539' });
  assert.equal(real.verified, true);
});
