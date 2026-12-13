import type { GraphEdge, GraphNode } from '../../shared/types.ts';
import * as store from '../store.ts';

const clip = (s: string, n = 90) => (s.length > n ? s.slice(0, n) + '…' : s);

export function buildGraph(investigationId: string) {
  const inv = store.getInvestigation(investigationId);
  if (!inv) throw new Error('Not found');
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const add = (n: GraphNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); };

  add({ id: inv.id, type: 'question', label: clip(inv.question, 120), detail: inv.question });

  const findings = store.listFindings(inv.id).filter(f => f.status !== 'superseded');
  for (const f of findings) {
    add({ id: f.id, type: 'finding', label: clip(f.claim), detail: f.claim, classification: f.classification, agentId: f.agentId });
    edges.push({ source: f.id, target: inv.id, relation: 'addresses' });
    for (const e of f.evidence) {
      const s = store.getSource(e.sourceId);
      if (!s) continue;
      add({ id: s.id, type: 'source', label: clip(`${s.authors[0]?.split(' ').pop() ?? ''} ${s.year ?? ''} · ${s.title}`, 80), detail: `${s.title}${s.verified ? '' : ' (UNVERIFIED)'}` });
      edges.push({ source: f.id, target: s.id, relation: e.stance === 'contradicts' ? 'contradicts' : e.stance === 'supports' ? 'supports' : 'context' });
    }
    f.contradictions.forEach((c, i) => {
      const id = `${f.id}#c${i}`;
      add({ id, type: 'contradiction', label: clip(c, 70), detail: c });
      edges.push({ source: id, target: f.id, relation: 'conflicts' });
    });
  }
  const findingIds = new Set(findings.map(f => f.id));
  const rootToActive = new Map(findings.map(f => [f.rootId, f.id]));

  for (const c of store.listCritiques(inv.id)) {
    if (c.verdict === 'agree') continue;
    const target = findingIds.has(c.findingId) ? c.findingId : rootToActive.get(store.getFinding(c.findingId)?.rootId ?? '');
    if (!target) continue;
    add({ id: c.id, type: 'critique', label: clip(`${c.agentId}: ${c.weakest}`, 80), detail: c.weakest, agentId: c.agentId });
    edges.push({ source: c.id, target, relation: 'critiques' });
  }

  for (const h of store.listHypotheses(inv.projectId, inv.id)) {
    add({ id: h.id, type: 'hypothesis', label: clip(h.statement), detail: `${h.statement}\n\nStatus: ${h.status}`, classification: h.classification, agentId: h.proposedBy });
    edges.push({ source: h.id, target: inv.id, relation: 'proposes' });
  }
  for (const l of store.listHypothesisLinks(inv.id)) {
    if (l.ref_type === 'finding') {
      const t = findingIds.has(l.ref_id) ? l.ref_id : rootToActive.get(store.getFinding(l.ref_id)?.rootId ?? '');
      if (t) edges.push({ source: l.hypothesis_id, target: t, relation: 'supports' });
    } else if (l.ref_type === 'source') {
      const s = store.getSource(l.ref_id);
      if (!s) continue;
      add({ id: s.id, type: 'source', label: clip(`${s.authors[0]?.split(' ').pop() ?? ''} ${s.year ?? ''} · ${s.title}`, 80), detail: s.title });
      edges.push({ source: s.id, target: l.hypothesis_id, relation: 'challenges' });
    }
  }
  return { nodes: [...nodes.values()], edges: edges.filter(e => nodes.has(e.source) && nodes.has(e.target)) };
}
