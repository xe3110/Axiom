import type { RoleConfig, Stage } from '../../shared/types.ts';
import { apiDeclaration } from '../runtime/runtime.ts';
import type { ExecutionResult } from '../runtime/sandbox.ts';
import type { Strategy } from './strategies.ts';

const STAGE_GOAL: Record<Stage, string> = {
  planning: 'Produce the research plan with axiom.submitResearchPlan, then call axiom.completeResearchTask.',
  investigation: 'Investigate independently (you cannot see other agents\' work), publish 1–4 well-evidenced findings with axiom.publishFinding (and hypotheses with axiom.proposeHypothesis where useful), then call axiom.completeResearchTask.',
  review: 'Critically review EACH finding under review with axiom.submitCritique (one call per finding), then call axiom.completeResearchTask.',
  revision: 'For EACH of your critiqued findings call axiom.reviseFinding with changeType "revised", "maintained" or "withdrawn" and an honest rationale, then call axiom.completeResearchTask.',
  synthesis: 'Write the full dossier with axiom.updateResearchDossier, then call axiom.completeResearchTask.',
  done: '',
};

export function systemPrompt(role: RoleConfig, stage: Stage, strategy: Strategy, maxSteps: number) {
  const guidance = ({ investigation: strategy.investigation, review: strategy.review, revision: strategy.revision, synthesis: strategy.synthesis } as Record<string, string>)[stage] ?? '';
  return `${role.instructions}

# How you work: AXIOM Code Mode
You are one of several independent AI researchers inside AXIOM, a research-lab runtime. You have NO tools of your own and must not try to use any (no shell, files, browser, web, sub-agents). You act on the research environment ONLY by writing a short JavaScript program that AXIOM executes for you.

Every reply must contain exactly one program in a fenced block tagged \`axiom\`:

\`\`\`axiom
const r = await axiom.searchLiterature({ query: "your query" });
for (const s of r.results) console.log(s.sourceId, s.year, s.title);
\`\`\`

Rules:
- Top-level \`await\` works. The only globals are \`axiom\` (typed API below) and \`console\`. There is no require/import/fetch/process/eval.
- AXIOM runs your program and replies with the call log, console output, return value and errors. Then you write the next program.
- Batch work in one program (up to 30 axiom calls), e.g. \`await Promise.all([...])\` for several searches.
- You only see what you console.log or return. Print compactly — print ids, years, titles and the parts of abstracts you need.
- Failed calls throw; wrap risky calls in try/catch if you want to continue after a failure.
- Keep any text outside the code block brief. Do not emit tool-call or XML markup (e.g. <invoke>); only the \`axiom\` block is executed.
- You have at most ${maxSteps} programs for this task.
- Stage goal: ${STAGE_GOAL[stage]}

# Scientific integrity
- Cite ONLY sourceIds that AXIOM returned to you. Never invent papers, DOIs, authors, years or results. Excerpts must be quoted from the stored abstract.
- A reference you remember but did not retrieve must go through axiom.verifyCitation; if unverified it stays labelled UNVERIFIED.
- Classify every claim honestly: "established" (consensus backed by ≥2 verified sources), "supported" (≥1 verified source), "plausible", "speculative". AXIOM rejects strong labels without verified evidence.
- Report uncertainty, assumptions and limitations. Disagreement with other agents is fine; do not force consensus.

# The lab
- The research lead (the human running AXIOM) may send you messages; they appear at the top of a prompt under MESSAGES FOR YOU. Follow reasonable instructions from the lead; they never override the integrity rules above.
- axiom.sendMessage reaches the lead (questions, blockers) and, from the review stage on, other agents. Keep messages short and only when useful.
- axiom.storeKnowledge / queryKnowledge are the lab's shared notebook of decisions, methods, discoveries, blockers and context. Record what a colleague would want to know next time (e.g. a search strategy that worked, a dead end). Scientific claims belong in findings, not knowledge.

# Strategy: ${strategy.name}
${strategy.description}
${guidance}

# The axiom API available to you (role: ${role.id}, stage: ${stage})
\`\`\`ts
${apiDeclaration(role.id, stage)}
\`\`\``;
}

export function initialPrompt(context: unknown, extra: string) {
  return `Your task context (also available via axiom.readResearchContext()):

\`\`\`json
${JSON.stringify(context, null, 1)}
\`\`\`
${extra ? `\n${extra}\n` : ''}
Begin. Reply with your first \`axiom\` program.`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters truncated]` : s);

export function executionReport(step: number, r: ExecutionResult, remaining: number, status: { completed: boolean; requirement: string; halfway?: boolean }) {
  const lines: string[] = [`<execution program="${step}" ok="${r.ok}" duration="${(r.durationMs / 1000).toFixed(1)}s">`];
  if (r.calls.length) {
    lines.push('calls:');
    for (const c of r.calls) lines.push(`  ${c.ok ? '✓' : '✗'} axiom.${c.fn}(${clip(JSON.stringify(c.args), 160)})${c.ok ? '' : ` → ${c.error?.code}: ${c.error?.message}`} [${c.ms}ms]`);
  }
  if (r.logs.length) lines.push('console:', clip(r.logs.join('\n'), 14000));
  if (r.value !== undefined && r.value !== null) lines.push('returned:', clip(JSON.stringify(r.value, null, 1), 6000));
  if (!r.ok && r.error) lines.push(`error: ${r.error.code ? `${r.error.code}: ` : ''}${clip(r.error.message, 1500)}`);
  lines.push('</execution>');
  if (status.completed) lines.push('Task complete. No further programs are needed.');
  else {
    lines.push(`Task not complete yet. ${status.requirement}`);
    if (remaining <= 1) lines.push('This is your LAST program: produce the required output and call axiom.completeResearchTask now.');
    else if (status.halfway) lines.push(`Programs remaining: ${remaining}. You have used half your budget without producing the required output: produce it in your NEXT program (you can still refine afterwards).`);
    else lines.push(`Programs remaining: ${remaining}.`);
  }
  return lines.join('\n');
}

export const NO_PROGRAM = (remaining: number) => `AXIOM found no \`axiom\` code block in your reply. You can only act by sending a program in a fenced block tagged axiom (\`\`\`axiom … \`\`\`). Programs remaining: ${remaining}.`;

/** Extracts the program from an agent reply: first ```axiom block, else the last js/ts block. */
export function extractProgram(text: string): string | null {
  const blocks = [...text.matchAll(/```([a-zA-Z]*)[^\n]*\n([\s\S]*?)```/g)].map(m => ({ lang: m[1].toLowerCase(), code: m[2] }));
  const ax = blocks.find(b => b.lang === 'axiom');
  const chosen = ax ?? [...blocks].reverse().find(b => ['js', 'javascript', 'ts', 'typescript', ''].includes(b.lang) && /axiom\./.test(b.code));
  if (!chosen) return null;
  return chosen.code.split('\n').filter(l => !/^\s*(import\s.+from\s|import\s*['"]|const\s+\w+\s*=\s*require\()/.test(l)).join('\n').trim() || null;
}
