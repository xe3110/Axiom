// Plain JavaScript against a running server (`axiom start`): live tokens from several agents at once.
// node examples/stream.mjs
import { AxiomClient } from '../sdk/client.mjs';

const ax = new AxiomClient(); // http://127.0.0.1:4317
for await (const e of ax.stream({ prompt: 'Give one surprising fact about octopuses.', agents: 'all' })) {
  if (e.type === 'text') process.stdout.write(`[${e.agent}] ${e.delta}`);
  else if (e.type === 'handoff') console.log(`\n${e.from} is out of quota; ${e.to} takes over`);
  else if (e.type === 'result') console.log(`\n${e.result.agent} done: ${e.result.ok ? 'ok' : e.result.error}`);
}
