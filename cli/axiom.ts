// `axiom`: command-line client for a running AXIOM server (same HTTP API the web UI uses).
// `axiom start` and `axiom doctor` run in-process; everything else talks to the server.
import '../server/env.ts';
import { writeFileSync } from 'node:fs';

const BASE = (process.env.AXIOM_URL ?? `http://127.0.0.1:${process.env.AXIOM_PORT ?? 4317}`).replace(/\/$/, '');
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string | number) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36), magenta = c(35);

class CliError extends Error {}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method, headers: { 'content-type': 'application/json', 'x-axiom': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new CliError(`Cannot reach the AXIOM server at ${BASE}. Start it with \`axiom start\` (or \`npm start\`).`);
  }
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) throw new CliError(typeof data === 'object' && data?.error ? data.error : `HTTP ${res.status}: ${String(text).slice(0, 300)}`);
  return data as T;
}

function flags(args: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) opt[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith('-')) opt[k] = args[++i];
      else opt[k] = true;
    } else if (a === '-o' && args[i + 1]) opt.out = args[++i];
    else pos.push(a);
  }
  return { pos, opt };
}

const need = (v: string | undefined, what: string) => { if (!v) throw new CliError(`Missing ${what}. See \`axiom help\`.`); return v; };
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length));
const statusColor = (s: string) => (['completed', 'done', 'approved'].includes(s) ? green : ['failed'].includes(s) ? red : ['running', 'planning'].includes(s) ? cyan : ['paused', 'awaiting_approval', 'cancelled'].includes(s) ? yellow : dim)(s);
const time = (iso: string) => new Date(iso).toLocaleTimeString();

/** Resolves an investigation id; a unique prefix (e.g. "I-4ef8") is enough. */
async function invId(prefix: string | undefined) {
  const p = need(prefix, 'investigation id');
  const dash = await api('GET', '/api/dashboard');
  const hits = dash.investigations.filter((i: any) => i.id === p || i.id.startsWith(p));
  if (hits.length === 1) return hits[0].id as string;
  if (!hits.length) throw new CliError(`No investigation matches ${p}`);
  throw new CliError(`${p} is ambiguous: ${hits.map((i: any) => i.id).join(', ')}`);
}

function out(opt: Record<string, string | true>, content: string, fallbackName: string) {
  if (typeof opt.out === 'string') { writeFileSync(opt.out, content); console.log(green(`Wrote ${opt.out}`)); }
  else if (opt.out === true) { writeFileSync(fallbackName, content); console.log(green(`Wrote ${fallbackName}`)); }
  else process.stdout.write(content.endsWith('\n') ? content : content + '\n');
}

// ---------------- commands ----------------

const HELP: [string, string][] = [
  ['start', 'Run the AXIOM server in the foreground (UI + API on 127.0.0.1:4317)'],
  ['doctor [provider…]', 'Detect provider CLIs and run a real round-trip + session resume through each'],
  ['status', 'Server, agents, running investigations and usage at a glance'],
  ['agents', 'Registered agents with provider availability (alias: peers)'],
  ['run "prompt" [--agents a,b|all] [--race] [--paid] [--system s] [--json]', 'Ask several agents at once, in parallel; answers stream in as they arrive (--race: first answer wins; --paid: use .env API keys, billed)'],
  ['projects', 'List projects'],
  ['list [projectId]', 'List investigations'],
  ['new "<question>" [--project id | --project-title "…"] [--agents a,b] [--director id] [--synthesizer id] [--strategy id] [--no-plan]', 'Start an investigation (the director drafts a plan)'],
  ['show <inv>', 'Stage, tasks, findings, critiques and guardrails of an investigation'],
  ['plan <inv>', 'Print the research plan'],
  ['approve <inv>', 'Approve the plan and start the investigation'],
  ['stop <inv> | resume <inv>', 'Stop (cancel running agents) or resume an investigation'],
  ['send <inv> <agent|all> <message…>', 'Message agents as the research lead; delivered at their next turn'],
  ['messages <inv>', 'Message log with delivery status'],
  ['knowledge <inv> [add <category> "<title>" "<content>"] | knowledge rm <id>', 'Shared lab knowledge (decision, method, discovery, blocker, context)'],
  ['guardrails <inv> [key=value …]', 'Show or change limits (maxRestartsPerAgent, maxAgentTurns, maxDurationMin, maxCostUsd, maxMessagesPerAgent)'],
  ['watch <inv> [--stream]', 'Follow live activity (and with --stream, agents\' output tokens)'],
  ['dossier <inv> [-o file]', 'Print or save the latest dossier as Markdown'],
  ['export <inv> [-o file]', 'Full JSON transcript: plan, every agent turn, findings, critiques, messages, traces'],
  ['strategies', 'List research strategies'],
];

function help() {
  console.log(`${bold('axiom')} — multi-AI research lab ${dim(`(server: ${BASE})`)}\n`);
  for (const [cmd, desc] of HELP) console.log(`  ${cyan('axiom ' + cmd)}\n      ${desc}`);
  console.log(`\nInvestigation ids may be abbreviated to a unique prefix, e.g. ${cyan('axiom show I-4ef8')}.`);
}

async function status() {
  const [health, dash, providers] = await Promise.all([api('GET', '/api/health'), api('GET', '/api/dashboard'), api('GET', '/api/providers')]);
  console.log(`${green('●')} AXIOM ${health.version} at ${BASE}\n`);
  printAgents(dash.agents, providers);
  const active = dash.investigations.filter((i: any) => ['running', 'planning', 'awaiting_approval', 'paused'].includes(i.status));
  console.log(`\n${bold('Investigations')} ${dim(`(${dash.investigations.length} total, ${active.length} open)`)}`);
  for (const i of active.slice(0, 10)) console.log(`  ${pad(i.id, 14)} ${pad(statusColor(i.status) + '', tty ? 28 : 18)} ${pad(i.stage, 14)} ${i.question.slice(0, 70)}`);
  if (dash.activeTasks.length) {
    console.log(`\n${bold('Running tasks')}`);
    for (const t of dash.activeTasks) console.log(`  ${magenta(pad(t.agentId, 14))} ${pad(t.stage, 13)} step ${t.step}  ${t.title.slice(0, 60)}`);
  }
  const tokens = dash.usage.reduce((s: number, u: any) => s + u.inputTokens + u.outputTokens, 0);
  const cost = dash.usage.reduce((s: number, u: any) => s + u.costUsd, 0);
  console.log(`\n${dim(`Usage: ${tokens.toLocaleString()} tokens${cost ? ` · $${cost.toFixed(2)} reported` : ''}`)}`);
}

/** `axiom run`: the developer API from the shell. Streams NDJSON from POST /api/run. */
async function runParallel(pos: string[], opt: Record<string, string | true>) {
  const prompt = need(pos.join(' ').trim() || undefined, 'prompt');
  const agents = typeof opt.agents === 'string' && opt.agents !== 'all' ? opt.agents.split(',').map(s => s.trim()).filter(Boolean) : 'all';
  const req = { prompt, agents, system: typeof opt.system === 'string' ? opt.system : undefined, mode: opt.race ? 'race' : 'all', fallback: !opt['no-fallback'], ...(opt.paid ? { plan: 'paid' } : {}) };
  if (opt.paid) console.log(yellow('Paid plan for this run: agents may use the API keys in your .env and are billed per use by their provider.'));
  if (opt.json) return console.log(JSON.stringify(await api('POST', '/api/run', req), null, 2));
  let res: Response;
  try { res = await fetch(BASE + '/api/run', { method: 'POST', headers: { 'content-type': 'application/json', 'x-axiom': '1' }, body: JSON.stringify({ ...req, stream: true }) }); }
  catch { throw new CliError(`Cannot reach the AXIOM server at ${BASE}. Start it with \`axiom start\`.`); }
  if (!res.ok) { const t = await res.text(); let m = t; try { m = JSON.parse(t).error; } catch { /* text */ } throw new CliError(m); }
  const dec = new TextDecoder();
  let buf = '';
  const started = Date.now();
  for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.type === 'start') console.log(dim(`→ ${e.agent} working…`));
      else if (e.type === 'handoff') console.log(yellow(`↪ ${e.from} cannot run it (${e.reason}); handed to ${e.to}`));
      else if (e.type === 'result') {
        const r = e.result;
        const head = `${r.ok ? green('●') : red('●')} ${bold(r.agent)} ${dim(`${(r.ms / 1000).toFixed(1)}s · ${(r.usage.inputTokens + r.usage.outputTokens).toLocaleString()} tok`)}`;
        if (r.ok) console.log(`\n${head}\n${r.text.trim()}\n`);
        else console.log(`\n${head} ${red(r.code ?? 'error')}\n${dim(r.error ?? '')}\n`);
      } else if (e.type === 'race') console.log(e.winner ? green(`Winner: ${e.winner}`) : red('No agent answered'));
    }
  }
  console.log(dim(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`));
}

function printAgents(agents: any[], providers: any[]) {
  console.log(bold('Agents'));
  for (const a of agents) {
    const p = providers.find((x: any) => x.id === a.provider);
    const avail = !a.enabled ? dim('disabled') : p?.available ? green('available') : red(p ? (p.reason ?? 'unavailable') : 'unknown provider');
    console.log(`  ${pad(a.id, 14)} ${pad(a.provider, 13)} ${pad(a.model ?? 'default', 22)} ${pad(a.defaultRole ?? '-', 12)} ${avail}`);
  }
}

async function newInvestigation(pos: string[], opt: Record<string, string | true>) {
  const question = need(pos.join(' ').trim() || undefined, 'question');
  let projectId = typeof opt.project === 'string' ? opt.project : undefined;
  if (!projectId) {
    const title = typeof opt['project-title'] === 'string' ? opt['project-title'] : question.slice(0, 80);
    projectId = (await api('POST', '/api/projects', { title, description: '' })).id;
    console.log(dim(`Created project ${projectId}`));
  }
  const agents = (await api('GET', '/api/agents')).filter((a: any) => a.enabled);
  const agentIds = typeof opt.agents === 'string' ? opt.agents.split(',').map(s => s.trim()).filter(Boolean) : agents.map((a: any) => a.id);
  if (!agentIds.length) throw new CliError('No enabled agents. Configure them in the UI (Agents & Roles) or run `axiom doctor`.');
  const director = typeof opt.director === 'string' ? opt.director : (agents.find((a: any) => a.defaultRole === 'director' && agentIds.includes(a.id))?.id ?? agentIds[0]);
  const synthesizer = typeof opt.synthesizer === 'string' ? opt.synthesizer : director;
  const inv = await api('POST', `/api/projects/${projectId}/investigations`, {
    question, strategy: typeof opt.strategy === 'string' ? opt.strategy : 'independent', agentIds,
    directorAgentId: director, synthesizerAgentId: synthesizer, autoPlan: !opt['no-plan'],
  });
  console.log(`${green('Created')} ${bold(inv.id)} — agents ${agentIds.join(', ')}, director ${director}, synthesizer ${synthesizer}`);
  console.log(dim(`Next: axiom watch ${inv.id}   then   axiom plan ${inv.id}  /  axiom approve ${inv.id}`));
}

async function show(id: string) {
  const d = await api('GET', `/api/investigations/${id}`);
  const i = d.investigation;
  console.log(`${bold(i.id)}  ${statusColor(i.status)} · stage ${i.stage} · strategy ${i.strategy}${d.active ? cyan(' · active') : ''}`);
  console.log(`${i.question}\n`);
  if (i.error) console.log(`${yellow('!')} ${i.error}\n`);
  console.log(bold('Tasks'));
  for (const t of d.tasks) console.log(`  ${pad(t.id, 14)} ${pad(t.stage + (t.round > 1 ? ` r${t.round}` : ''), 15)} ${magenta(pad(t.agentId, 13))} ${pad(statusColor(t.status) + '', tty ? 20 : 11)} ${t.title.slice(0, 56)}${t.error ? red(`  ${t.error.slice(0, 80)}`) : ''}`);
  const active = d.findings.filter((f: any) => f.status === 'active');
  console.log(`\n${bold('Findings')} ${dim(`(${active.length} active, ${d.findings.length} versions)`)}`);
  for (const f of active) console.log(`  ${pad(f.id, 14)} ${magenta(pad(f.agentId, 13))} ${pad(f.classification, 12)} ${f.confidence.toFixed(2)}  ${f.claim.slice(0, 80)}`);
  console.log(`\n${bold('Debate')} ${d.critiques.length} critiques · ${d.messages.length} messages · ${d.knowledge.filter((k: any) => k.investigationId === i.id).length} knowledge entries · ${d.sources.length} sources`);
  printGuardrails(d.guardrails);
  if (d.dossiers.length) console.log(`\n${green('Dossier')} v${d.dossiers[0].version} ready — axiom dossier ${i.id} -o dossier.md`);
}

function printGuardrails(g: any) {
  const row = (name: string, used: string, limit: number, unit = '') => console.log(`  ${pad(name, 22)} ${pad(used, 10)} ${limit ? `/ ${limit}${unit}` : dim('no limit')}`);
  console.log(`\n${bold('Guardrails')}${g.tripped ? red(`  TRIPPED: ${g.tripped}`) : ''}`);
  row('agent turns', String(g.usage.agentTurns), g.limits.maxAgentTurns);
  row('running time', `${g.usage.durationMin.toFixed(1)} min`, g.limits.maxDurationMin, ' min');
  row('reported cost', `$${g.usage.costUsd.toFixed(2)}`, g.limits.maxCostUsd, ' $');
  const r = Object.entries(g.usage.restarts as Record<string, number>);
  row('restarts per agent', r.length ? r.map(([a, n]) => `${a}:${n}`).join(' ') : '0', g.limits.maxRestartsPerAgent);
  const m = Object.entries(g.usage.messages as Record<string, number>).filter(([a]) => a !== 'lead');
  row('messages per agent', m.length ? m.map(([a, n]) => `${a}:${n}`).join(' ') : '0', g.limits.maxMessagesPerAgent);
}

async function plan(id: string) {
  const { investigation: i } = await api('GET', `/api/investigations/${id}`);
  if (!i.plan) throw new CliError(`No plan yet (status ${i.status}). Watch with: axiom watch ${id}`);
  const p = i.plan;
  console.log(`${bold('Plan')} for ${i.id} ${dim(`(${i.status})`)}\n\n${p.summary}\n`);
  if (p.subproblems?.length) console.log(`${bold('Subproblems')}\n${p.subproblems.map((s: string) => `  • ${s}`).join('\n')}\n`);
  console.log(bold('Tasks'));
  for (const t of p.tasks) console.log(`  ${magenta(pad(t.agentId, 13))} ${pad(t.roleId, 12)} ${bold(t.title)}\n      ${dim(t.instructions.slice(0, 300).replace(/\s+/g, ' '))}`);
  console.log(`\nSynthesizer: ${p.synthesizerAgentId}${i.status === 'awaiting_approval' ? `\n\n${cyan(`axiom approve ${i.id}`)} to start · edit in the UI to change tasks` : ''}`);
}

async function messages(id: string) {
  const list = await api('GET', `/api/investigations/${id}/messages`);
  if (!list.length) return console.log(dim('No messages yet.'));
  for (const m of list) {
    const delivered = m.deliveredTo.length ? green(`✓ ${m.deliveredTo.map((d: any) => d.agentId).join(', ')}`) : yellow('queued');
    console.log(`${dim(time(m.createdAt))} ${bold(m.from)} → ${m.to}  ${delivered}\n  ${m.body}`);
  }
}

async function knowledge(pos: string[]) {
  if (pos[0] === 'rm') { await api('DELETE', `/api/knowledge/${need(pos[1], 'knowledge id')}`); return console.log(green('Removed')); }
  const id = await invId(pos[0]);
  if (pos[1] === 'add') {
    const k = await api('POST', `/api/investigations/${id}/knowledge`, { category: need(pos[2], 'category'), title: need(pos[3], 'title'), content: need(pos.slice(4).join(' ') || undefined, 'content') });
    return console.log(`${green('Stored')} ${k.id}`);
  }
  const list = await api('GET', `/api/investigations/${id}/knowledge`);
  if (!list.length) return console.log(dim('The knowledge store is empty.'));
  for (const k of list) console.log(`${pad(k.id, 13)} ${cyan(pad(k.category, 10))} ${magenta(pad(k.author, 12))} ${bold(k.title)}${k.investigationId !== id ? dim('  (earlier investigation)') : ''}\n  ${k.content.slice(0, 400)}`);
}

async function guardrails(id: string, kv: string[]) {
  if (kv.length) {
    const patch = Object.fromEntries(kv.map(s => { const [k, v] = s.split('='); if (v === undefined || !Number.isFinite(Number(v))) throw new CliError(`Expected key=number, got ${s}`); return [k, Number(v)]; }));
    printGuardrails(await api('PUT', `/api/investigations/${id}/guardrails`, patch));
  } else printGuardrails(await api('GET', `/api/investigations/${id}/guardrails`));
}

async function watch(id: string, stream: boolean) {
  const res = await fetch(`${BASE}/api/events?investigationId=${encodeURIComponent(id)}`).catch(() => { throw new CliError(`Cannot reach ${BASE}`); });
  if (!res.ok || !res.body) throw new CliError(`HTTP ${res.status}`);
  console.log(dim(`Watching ${id} — Ctrl-C to stop${stream ? '' : ' (add --stream for agent output)'}`));
  const past = await api('GET', `/api/investigations/${id}/events`);
  for (const e of past.slice(0, 8).reverse()) console.log(`${dim(time(e.createdAt))} ${dim(e.message)}`);
  const decoder = new TextDecoder();
  let buf = '', lastDelta = '';
  for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
      const line = frame.split('\n').find(l => l.startsWith('data: '));
      if (!line) continue;
      const e = JSON.parse(line.slice(6));
      if (e.type === 'activity') {
        if (lastDelta) { process.stdout.write('\n'); lastDelta = ''; }
        const t = e.event.type as string;
        const color = t.includes('fail') ? red : t.startsWith('milestone') || t.endsWith('completed') ? green : t.startsWith('message') ? magenta : t.includes('restart') || t.includes('paused') || t.includes('warning') ? yellow : (s: string) => s;
        console.log(`${dim(time(e.event.createdAt))} ${color(e.event.message)}`);
        if (t === 'investigation.paused' || t === 'investigation.failed' || (t === 'milestone' && /Investigation complete|plan ready/.test(e.event.message))) {
          if (!stream) { console.log(dim('(stopping watch)')); return; }
        }
      } else if (stream && e.type === 'agent.delta' && e.channel === 'text') {
        if (lastDelta !== e.agentId) { process.stdout.write(`\n${magenta(`[${e.agentId}]`)} `); lastDelta = e.agentId; }
        process.stdout.write(e.text);
      }
    }
  }
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const { pos, opt } = flags(rest);
  switch (cmd) {
    case 'help': case '--help': case '-h': return help();
    case 'version': case '--version': return console.log('axiom 0.1.0');
    case 'start': process.env.NODE_ENV ??= 'production'; await import('../server/index.ts'); return;
    case 'doctor': process.argv.splice(2, 1); await import('../server/doctor.ts'); return;
    case 'status': return status();
    case 'agents': case 'peers': { const [a, p] = await Promise.all([api('GET', '/api/agents'), api('GET', '/api/providers')]); return printAgents(a, p); }
    case 'projects': { for (const p of await api('GET', '/api/projects')) console.log(`${pad(p.id, 14)} ${pad(String(p.investigationCount ?? 0) + ' inv', 8)} ${p.title}`); return; }
    case 'list': {
      const dash = await api('GET', '/api/dashboard');
      for (const i of dash.investigations.filter((i: any) => !pos[0] || i.projectId === pos[0])) console.log(`${pad(i.id, 14)} ${pad(statusColor(i.status) + '', tty ? 28 : 18)} ${pad(i.stage, 14)} ${pad(i.strategy, 14)} ${i.question.slice(0, 60)}`);
      return;
    }
    case 'strategies': { for (const s of await api('GET', '/api/strategies')) console.log(`${cyan(pad(s.id, 16))} ${s.name} — ${s.description}`); return; }
    case 'run': return runParallel(pos, opt);
    case 'new': return newInvestigation(pos, opt);
    case 'show': return show(await invId(pos[0]));
    case 'plan': return plan(await invId(pos[0]));
    case 'approve': { const id = await invId(pos[0]); await api('POST', `/api/investigations/${id}/approve`, {}); return console.log(`${green('Approved')} — independent investigation started. ${dim(`axiom watch ${id}`)}`); }
    case 'stop': { const id = await invId(pos[0]); const r = await api('POST', `/api/investigations/${id}/stop`); return console.log(r.ok ? yellow('Stopping — running agents are being cancelled') : dim('Not running')); }
    case 'resume': { const id = await invId(pos[0]); await api('POST', `/api/investigations/${id}/resume`); return console.log(green('Resumed')); }
    case 'send': {
      const id = await invId(pos[0]);
      const m = await api('POST', `/api/investigations/${id}/messages`, { to: need(pos[1], 'recipient (agent id or "all")'), body: need(pos.slice(2).join(' ') || undefined, 'message') });
      return console.log(`${green('Queued')} ${m.id} → ${m.to} ${dim('(delivered at the start of the recipient\'s next turn)')}`);
    }
    case 'messages': return messages(await invId(pos[0]));
    case 'knowledge': return knowledge(pos);
    case 'guardrails': return guardrails(await invId(pos[0]), pos.slice(1));
    case 'watch': return watch(await invId(pos[0]), !!opt.stream);
    case 'dossier': {
      const id = await invId(pos[0]);
      const md = await api<string>('GET', `/api/investigations/${id}/dossier.md`);
      return out(opt, md, `axiom-dossier-${id}.md`);
    }
    case 'export': {
      const id = await invId(pos[0]);
      const data = await api('GET', `/api/investigations/${id}/export`);
      return out(opt, JSON.stringify(data, null, 2), `axiom-${id}.json`);
    }
    default: throw new CliError(`Unknown command "${cmd}". See \`axiom help\`.`);
  }
}

main().catch(e => {
  console.error(red(e instanceof CliError ? e.message : String(e?.stack ?? e)));
  process.exit(1);
});
