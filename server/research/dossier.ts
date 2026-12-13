// Renders the research dossier to Markdown. The reference list is built by AXIOM from the
// source ids actually cited — the synthesizer cannot add references that were not retrieved.
import type { Classification, Investigation } from '../../shared/types.ts';
import * as store from '../store.ts';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../db.ts';

export const DOSSIER_SECTIONS = [
  { key: 'executiveSummary', title: '1. Executive summary' },
  { key: 'researchQuestion', title: '2. Research question' },
  { key: 'methodology', title: '3. Investigation methodology' },
  { key: 'establishedFacts', title: '4. Established scientific facts' },
  { key: 'supportingEvidence', title: '5. Supporting evidence' },
  { key: 'contradictoryEvidence', title: '6. Contradictory evidence' },
  { key: 'competingHypotheses', title: '7. Competing hypotheses' },
  { key: 'mechanisticExplanations', title: '8. Mechanistic explanations' },
  { key: 'criticalAssumptions', title: '9. Critical assumptions' },
  { key: 'unresolvedQuestions', title: '10. Unresolved questions' },
  { key: 'confidenceAssessment', title: '11. Confidence assessment' },
  { key: 'suggestedExperiments', title: '12. Suggested experiments' },
  { key: 'futureDirections', title: '13. Future research directions' },
] as const;

const ORDER: Classification[] = ['established', 'supported', 'plausible', 'speculative'];
const BADGE: Record<Classification, string> = { established: '🟢', supported: '🔵', plausible: '🟡', speculative: '🟣' };
const PLURAL: Record<Classification, string> = { established: 'Established scientific findings', supported: 'Strongly supported interpretations', plausible: 'Plausible hypotheses', speculative: 'Speculative ideas' };

const ID_RE = /\b([SFHC]-[0-9a-f]{10})\b/g;

export function renderDossier(inv: Investigation, s: Record<string, any>, authorAgentId: string) {
  const unknown = new Set<string>();
  const citedSources = new Set<string>();
  const check = (text: string) => text.replace(/\[?\b([SFHC]-[0-9a-f]{10})\b\]?/g, (m, id: string) => {
    const exists = id.startsWith('S-') ? store.getSource(id) : id.startsWith('F-') ? store.getFinding(id) : id.startsWith('H-') ? store.getHypothesis(id) : store.getCritique(id);
    if (!exists) { unknown.add(id); return `[${id} ⚠ unknown id]`; }
    if (id.startsWith('S-')) citedSources.add(id);
    return `[${id}]`;
  });

  const lines: string[] = [];
  lines.push(`# Research Dossier`, '');
  lines.push(`> **Question:** ${inv.question}`, '');
  lines.push(`*Strategy:* ${inv.strategy} · *Synthesized by:* ${authorAgentId} · *Generated:* ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, '');
  // Written by AXIOM, not the model: readers must know when no agent checked another's work.
  if (!store.listCritiques(inv.id).length) {
    lines.push('> ⚠️ **Not peer-reviewed.** No cross-review took place in this investigation (for example, no second agent had free quota left), so no finding below was checked by another agent. Treat every conclusion as provisional.', '');
  }

  lines.push('## Conclusions by evidential status', '');
  for (const cls of ORDER) {
    const items = (s.conclusions as any[]).filter(c => c.classification === cls);
    if (!items.length) continue;
    lines.push(`### ${BADGE[cls]} ${PLURAL[cls]}`, '');
    for (const c of items) {
      for (const sid of c.sourceIds ?? []) check(sid);
      const refs = [...(c.findingIds ?? []), ...(c.sourceIds ?? [])].map((id: string) => `[${id}]`).join(' ');
      lines.push(`- ${check(c.statement)}${refs ? ` — ${check(refs)}` : ''}`);
    }
    lines.push('');
  }

  for (const sec of DOSSIER_SECTIONS) {
    const body = (s[sec.key] ?? '').trim();
    lines.push(`## ${sec.title}`, '', body ? check(body) : '_Not addressed by the synthesizer._', '');
  }

  if (s.disagreements?.length) {
    lines.push('## Unresolved disagreements between agents', '');
    for (const d of s.disagreements) lines.push(`- **${check(d.topic)}** — ${check(d.positions)}`);
    lines.push('');
  }

  // Sources cited by the findings the dossier references are also references.
  for (const c of s.conclusions as any[]) for (const fid of c.findingIds ?? []) store.getFinding(fid)?.evidence.forEach(e => citedSources.add(e.sourceId));

  lines.push('## 14. References', '');
  const refs = [...citedSources].map(id => store.getSource(id)!).filter(Boolean).sort((a, b) => (a.authors[0] ?? a.title).localeCompare(b.authors[0] ?? b.title));
  if (!refs.length) lines.push('_No retrieved sources were cited._');
  for (const r of refs) {
    const authors = r.authors.length > 3 ? `${r.authors.slice(0, 3).join(', ')}, et al.` : r.authors.join(', ');
    const link = r.doi ? `https://doi.org/${r.doi}` : r.url;
    const status = r.verified ? `verified — ${r.verificationNote}` : `**UNVERIFIED** — ${r.verificationNote}`;
    lines.push(`- **[${r.id}]** ${authors || 'Unknown authors'} (${r.year ?? 'n.d.'}). *${r.title}*. ${r.venue ?? ''}${link ? ` ${link}` : ''} — ${status}; retrieved ${r.retrievedAt.slice(0, 10)}.`);
  }
  lines.push('');
  lines.push('---', '', '_Legend: 🟢 established finding · 🔵 strongly supported interpretation · 🟡 plausible hypothesis · 🟣 speculative idea. Classifications "established" and "supported" are only accepted by AXIOM when backed by verified, retrieved sources._');

  const markdown = lines.join('\n');
  try {
    const dir = join(DATA_DIR, 'dossiers');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${inv.id}.md`), markdown);
  } catch { /* file copy is a convenience; DB is the source of truth */ }
  return { markdown, unknownIds: [...unknown] };
}

export { ID_RE };
