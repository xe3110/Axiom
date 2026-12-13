// Mix provider agents with your own: any function that returns text (or yields it) can join the pool.
// npx tsx examples/custom-agent.ts
import { createAxiom } from '../sdk/index.ts';

const ax = await createAxiom({
  agents: [
    { provider: 'ollama', model: 'llama3.1:8b' },
    {
      id: 'shouty', name: 'Shouty (my function)',
      // Could call any HTTP model, a rules engine, a test oracle…
      run: async ({ prompt }) => prompt.toUpperCase(),
    },
  ],
});

// One item per call, spread round-robin across the pool, all in parallel.
const words = ['entropy', 'mitochondria', 'monads', 'tectonics'];
const results = await ax.map(words, w => `Define "${w}" in one sentence.`);
for (const r of results) console.log(`${r.agent.padEnd(12)} ${r.ok ? r.text.trim() : r.error}`);
