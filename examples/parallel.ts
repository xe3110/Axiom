// Ask every logged-in agent the same question at once, then have one agent merge the answers.
// Run from the AXIOM checkout:  npx tsx examples/parallel.ts "your question"
import { createAxiom } from '../sdk/index.ts';

const question = process.argv.slice(2).join(' ') || 'What are the trade-offs between CRDTs and operational transforms?';
const ax = await createAxiom(); // Free plan: subscriptions, free tiers and local models only

console.log(`Asking ${ax.agents.map(a => a.name).join(', ')} in parallel…`);
const answers = (await ax.fanOut(question)).filter(r => r.ok);
for (const r of answers) console.log(`\n## ${r.agent} (${(r.ms / 1000).toFixed(1)}s)${r.handedOffFrom.length ? ` (took over from ${r.handedOffFrom.join(', ')})` : ''}\n${r.text}`);
if (!answers.length) process.exit(1);

const merged = await ax.agent(answers[0].agent).ask(
  `Merge these answers into one. Keep points they agree on, flag disagreements.\n\n` +
  answers.map(r => `### ${r.agent}\n${r.text}`).join('\n\n'),
);
console.log(`\n## Merged\n${merged.text}`);
