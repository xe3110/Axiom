// Full research workflow over HTTP: plan, approve, research, peer review, cited dossier.
// node examples/investigate.mjs "Does intermittent fasting improve insulin sensitivity?"
import { AxiomClient } from '../sdk/client.mjs';

const ax = new AxiomClient();
const question = process.argv.slice(2).join(' ') || 'Does intermittent fasting improve insulin sensitivity in adults?';
const project = await ax.createProject('SDK example');
const inv = await ax.investigate({ projectId: project.id, question });
const log = s => console.log(`status: ${s}`);

let d = await ax.waitFor(inv.id, { onStatus: log });            // stops at awaiting_approval
if (d.investigation.status === 'awaiting_approval') {
  console.log('Plan:', JSON.stringify(d.investigation.plan, null, 2).slice(0, 1500));
  await ax.approve(inv.id);                                       // research starts only after approval
  d = await ax.waitFor(inv.id, { until: ['completed', 'failed', 'cancelled', 'paused'], onStatus: log });
}
if (d.investigation.status === 'completed') console.log(await ax.dossier(inv.id));
