<p align="center"><img src="web/public/logo.svg" width="88" alt="AXIOM logo"></p>

# AXIOM

![node](https://img.shields.io/badge/node-%E2%89%A522.13-3c873a) ![orchestration](https://img.shields.io/badge/orchestration-Code%20Mode%20(no%20MCP)-7c8cff) ![local-first](https://img.shields.io/badge/local--first-127.0.0.1-555)

A multi-AI research lab for **Claude Code, Codex CLI, Antigravity (Gemini) and local Ollama models**. You ask a scientific question. Several AI agents investigate it independently, publish findings with real citations, critique each other's work, revise, and hand off to a synthesizer that writes a research dossier. Every conclusion is labelled established, supported, plausible or speculative.

The team ideas come from [zetbrush/multiagents](https://github.com/zetbrush/multiagents): one orchestrator, many agent CLIs, messaging, a shared knowledge store, guardrails, supervision, a dashboard and a CLI. The architecture is different. AXIOM is **not built on MCP**. Agents get no tool catalogue. They act only by writing short programs against a typed `axiom.*` TypeScript API, and AXIOM runs those programs in a sandbox with restricted permissions ("Code Mode"). See [Acknowledgements](#acknowledgements) for the details.

## What It Does

```
┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  ┌──────────────┐
│ Claude Code  │  │  Codex CLI   │  │ Antigravity (agy)│  │ Ollama model │   provider CLIs / HTTP,
│  claude -p   │  │  codex exec  │  │  agy -p          │  │  /api/chat   │   own tools disabled
└──────┬───────┘  └──────┬───────┘  └────────┬─────────┘  └──────┬───────┘
       │ program text    │                   │                   │
       └─────────────────┴─────────┬─────────┴───────────────────┘
                                   ▼
              ┌─────────────────────────────────────────┐
              │ Code Mode sandbox  (node --permission)   │  no fs / net / child_process / eval
              │   axiom.searchLiterature(...)            │  only `axiom` + `console`
              └────────────────────┬────────────────────┘
                                   ▼  IPC
              ┌─────────────────────────────────────────┐
              │ Runtime dispatcher                       │  permission (role × stage) → zod → handler → trace
              └────────────────────┬────────────────────┘
                                   ▼
┌──────────────────────────────────────────────────────────────────────────┐
│ Orchestrator (server/research/workflow.ts): plan → investigate → review → │
│ revise → synthesize, with supervisor, guardrails, messages, knowledge    │
│ SQLite research state · FTS5 memory · SSE live events · HTTP API          │
└───────────────┬───────────────────────────────────────┬──────────────────┘
                ▼                                       ▼
       Web dashboard (127.0.0.1)                `axiom` CLI
                │
Literature: OpenAlex · Crossref · Europe PMC · PubMed · arXiv · Semantic Scholar
```

- **Independent investigation:** agents work in parallel and cannot see each other's findings, knowledge entries or memory hits until cross-review. The permission layer enforces this, not the prompt.
- **Structured debate:** each finding is critiqued by another agent. Each critique records a verdict, the strongest and weakest points, unsupported claims, missing evidence and alternative explanations. Authors then revise, maintain or withdraw the finding, and the lineage is kept.
- **Real literature only:** sources come from scholarly registry APIs. Agents can cite only ids that AXIOM stored, and a claim cannot be labelled "established" without two verified supporting sources.
- **Lead ↔ agent messaging:** you message one agent or all of them mid-run. Agents reply to you, or to their peers once cross-review starts.
- **Shared lab knowledge:** decisions, methods, discoveries, blockers and context persist across investigations in a project.
- **Guardrails:** limits on agent turns, running time, cost, restarts and messages. Reaching an investigation-level limit pauses the run.
- **Supervision:** a crashed or timed-out agent is restarted in the same provider session. Restarts stop at the restart budget or when the supervisor detects a crash loop.
- **Stop, resume and restart:** every stage is idempotent over persisted tasks. After a server crash the investigation is marked paused and continues from where it stopped.
- **Eight research strategies:** independent, adversarial, consensus, minority hypothesis, falsification, mechanistic, interdisciplinary and open research. Each changes the workflow itself (review rounds, reviewer fan-out, briefs).
- **A 14-section dossier:** the reference list is built by AXIOM from the cited ids, never written by the model.
- **Web dashboard and CLI:** both show live streaming, a research graph, a runtime trace and a full JSON export.

## Quick Start

```bash
git clone https://github.com/xe3110/Axiom.git axiom && cd axiom
npm install
cp .env.example .env     # optional: contact email / API keys for the literature registries
npm run doctor           # detects provider CLIs and runs a real round-trip + session resume through each
npm run build
npm start                # UI + API on http://127.0.0.1:4317
```

To use the CLI from anywhere, run `npm link` once. After that, `axiom status`, `axiom new "…"` and the other commands work in any directory. Without linking, use `npm run axiom -- <command>`.

### From the web UI

Open http://127.0.0.1:4317 and create a project. Then click **New investigation**: type the question, choose the participating agents, the director, the synthesizer and a strategy. The director drafts a plan. Edit it if you like, then **Approve**. Agents appear in the left panel with live progress. The **Messages**, **Knowledge** and **Guardrails** panels let you steer the run while it is in progress.

### From the CLI

```bash
axiom new "Does regular sauna bathing reduce cardiovascular mortality, and through which mechanisms?" \
      --agents claude,codex,local-llama --director claude --synthesizer claude
axiom watch I-a5eff            # live activity; stops when the plan is ready
axiom plan I-a5eff             # read the plan
axiom approve I-a5eff
axiom send I-a5eff all "Prioritise randomized trials over observational studies."
axiom watch I-a5eff --stream   # include the agents' output as it is generated
axiom dossier I-a5eff -o sauna.md
```

Investigation ids can be shortened to any unique prefix.

## Agent Support

| Agent | How AXIOM drives it | Streaming | Session resume | Status |
|---|---|---|---|---|
| **Claude Code** | `claude -p --output-format stream-json` with tools, MCP and user settings disabled | tokens + cost | `--resume <session>` | ✅ verified end-to-end |
| **Codex CLI** | `codex exec --json`, read-only, `approval_policy=never`, shell, apps, browser and plugins disabled | per item | `codex exec resume <thread>` | ✅ verified end-to-end |
| **Antigravity (Gemini)** | `agy -p --output-format stream-json --sandbox` | per step | `--conversation <id>` | ⚠️ not yet verified (see below) |
| **Ollama** | HTTP `/api/chat`, `num_ctx` 32k | tokens | history kept by AXIOM | ✅ verified end-to-end |

On first launch AXIOM registers one agent per provider it finds. Add, remove or reconfigure agents under **Agents & Roles**: model, effort, timeout, programs per task and concurrency. Each agent has a **Health check** button that sends a real prompt. AXIOM never stores provider credentials. Each CLI uses its own login, and a subscription does not necessarily include CLI or API access.

### Claude Code

Each turn runs `claude -p` with `--tools ""`, `--strict-mcp-config` and `--setting-sources ""`. The model therefore has no built-in tools, no MCP servers and none of the user's settings. The system prompt carries the Code Mode protocol and the role- and stage-filtered `axiom` API declaration. The prompt goes in on stdin. AXIOM parses `stream_event` deltas for live tokens and reads usage and cost from the result event.

### Codex CLI

Codex runs as `codex exec --json --ignore-user-config --ignore-rules -c sandbox_mode="read-only" -c approval_policy="never"`, with `shell_tool`, `unified_exec`, apps, plugins, the browser, computer use, image tools and `multi_agent` disabled. The working directory is an empty per-agent folder. The binary is found on `PATH` or inside the ChatGPT VS Code or Cursor extension. Codex keeps a few internal tools that no flag can disable. AXIOM tells it not to use them, and any output those tools produce has no access to the research state.

### Antigravity (Gemini)

The adapter runs `agy -p … --output-format stream-json --sandbox --disable-slash-commands` and follows the CLI's documented stream events. During development every call on the test account returned `429 RESOURCE_EXHAUSTED: Individual quota reached`, so **a successful Gemini turn has not been observed yet**. Run `npm run doctor antigravity` to check it on your account.

### Ollama

Ollama is stateless, so AXIOM stores each agent's conversation and replays it. Small local models (8B) follow the protocol but produce noticeably weaker science. Use them as extra perspectives rather than as director or synthesizer.

## Research Workflow

```
            ┌──────── edit / regenerate ────────┐
            ▼                                   │
 planning ──► awaiting_approval ──approve──► investigation ──► review ⇄ revision ──► synthesis ──► done
 (director)        (you)                    (independent,      (cross-     (each      (dossier)
                                              parallel)         critique)   author)
                    any running stage ── stop / guardrail / crash ──► paused ── resume ──► same stage
```

1. **Planning.** The director breaks the question into subproblems, decides what evidence is needed and assigns one task (with a role) to each agent. You review and edit the plan before approving it.
2. **Independent investigation.** Agents search the literature and publish findings: a claim, explanation, classification, confidence, evidence (source + stance + quoted excerpt), assumptions, limitations and contradictions.
3. **Cross-review.** Each agent's findings go to a different agent, rotating each round. With the adversarial strategy, every other agent reviews them.
4. **Revision.** Each author revises, maintains or withdraws every critiqued finding, with a rationale. Confidence changes are recorded.
5. **Synthesis.** The synthesizer writes the 14-section dossier, grouped by evidential status, and keeps unresolved disagreements explicit.

A task completes only when `completeResearchTask` confirms the stage's required output exists.

## Runtime Functions (Available to Agents)

Agents call these from their programs. Each function has a zod contract and a TypeScript signature (generated into the prompt), and an access rule by role and stage. Every call is traced.

| Function | Who / when | Purpose |
|---|---|---|
| `readResearchContext`, `getResearchStatus` | any | the task, plan and context AXIOM selected for this task |
| `searchLiterature`, `retrieveEvidence`, `verifyCitation` | any | registry search, full records and DOIs, checking a remembered reference |
| `searchMemory` | any | FTS5 search over earlier research, with independence filtering |
| `publishFinding`, `proposeHypothesis` | investigation | publish claims with evidence; classification rules enforced |
| `getFinding`, `listFindings`, `listHypotheses` | any (filtered by visibility) | read the shared research state |
| `submitCritique`, `challengeHypothesis` | review | structured critique; agents cannot critique their own work |
| `reviseFinding` | revision, own findings only | revise, maintain or withdraw, keeping the lineage |
| `sendMessage` | any. During planning and investigation, only to the lead | message the lead, one agent, or all agents |
| `storeKnowledge`, `queryKnowledge`, `removeKnowledge` | any; entries stay private until review | shared lab knowledge |
| `recordNote` | any | add to the project notebook |
| `askAgent` | director (planning), synthesizer (synthesis), at most 2 per task | one plain-text consultation with another agent |
| `submitResearchPlan` | director, planning | the plan |
| `updateResearchDossier` | synthesizer, synthesis | the dossier sections |
| `completeResearchTask` | any | finishes the task once the required output exists |

## Orchestrator Functions

The workflow is plain TypeScript that coordinates agents **through the same dispatcher**, using the `system` principal. Coordination steps therefore appear in the same trace as agent actions.

| Function | Purpose |
|---|---|
| `createResearchTask` | create a task for an agent, role and stage |
| `delegateTask` | run a task through the Code Mode loop and wait until it completes or fails |
| `requestPeerReview` | create a review task for one author's findings, assigned to a different reviewer |
| `completeStage` | advance the investigation to its next stage |

## Messaging

```bash
axiom send <inv> all "Focus on human data; animal studies only as mechanistic support."
axiom send <inv> codex "Please check the 2017 reanalysis before you finish."
axiom messages <inv>          # shows delivery per recipient: ✓ delivered or … queued
```

- A message waits in a queue until the recipient's next turn. It is then placed at the top of that agent's prompt under **MESSAGES FOR YOU**.
- **A message counts as delivered only when the provider has replied to the prompt that carried it.** If the turn fails, the message stays queued for the retry or the next task.
- A broadcast (`all`) is tracked per agent. An agent never receives its own messages.
- Agents reply with `axiom.sendMessage({ to, body })`. During planning and independent investigation they can message only the lead; peer-to-peer messages open at cross-review. Lead instructions never override the scientific-integrity rules.

## Shared Knowledge Store

```js
await axiom.storeKnowledge({ category: "method", title: "MeSH beats free text",
  content: "PubMed queries with MeSH 'Caloric Restriction' return far fewer off-topic hits." });
await axiom.queryKnowledge({ query: "PubMed search", category: "method" });
```

Categories are `decision`, `method`, `discovery`, `blocker` and `context`. Entries persist in the project and are indexed for full-text search. A new investigation's task context includes the most recent visible entries. Entries you add as lead are visible to every agent at once. **An agent's own entries stay hidden from its peers until cross-review**, so the knowledge store cannot leak findings during independent investigation. Scientific claims still belong in findings, not in knowledge.

## Guardrails

| Guardrail | Default | When reached |
|---|---|---|
| Agent turns | 200 | pauses the investigation |
| Running time | 180 min | pauses the investigation |
| Reported cost | no limit | pauses the investigation (only providers that report cost count) |
| Restarts per agent | 5 | the supervisor stops restarting that agent; its task fails and the stage continues if other tasks succeeded |
| Messages per agent | 10 | further `sendMessage` calls are rejected |

Edit the limits in the investigation sidebar, or with `axiom guardrails <inv> maxAgentTurns=300 maxCostUsd=5`. A paused investigation shows which limit tripped, and **Resume** is refused until you raise that limit. Setting a limit to `0` removes it.

## Supervision and Recovery

- **Supervisor.** A retryable provider failure (timeout, process crash, brief rate limit) restarts that agent turn after a backoff: 4 s × attempt, or 30 s for rate limits. The restart uses **the same provider session**, so the agent keeps its conversation. Restarts are recorded as `agent.restart` events.
- **Crash-loop detection.** After 3 restarts of one agent within 5 minutes, or once its restart budget is spent, the supervisor gives up on that agent. Its task fails with the reason.
- **Used-up quotas are not retried.** The provider rests until its reset and the task is handed to another agent (see [Plans](#plans-free-and-paid)).
- **Graceful stop.** **Stop** aborts every running agent and kills each CLI's whole process group, so no orphan processes remain. The investigation is marked paused.
- **Resume and handoff.** **Resume** reruns only unfinished tasks. An interrupted task continues its previous provider session (`--resume`, `exec resume`, `--conversation`, or stored history), and the agent is told which of its outputs already exist.
- **Server crash.** On boot, investigations that were running are marked *paused* ("Interrupted by a server restart") and can be resumed. Published findings are never lost.

## Plans: Free and Paid

Under **Agents & Roles** you choose a lab-wide plan, and each agent can follow it or override it.

| Plan | What AXIOM may use | Billing |
|---|---|---|
| **Free** (default) | Logins you already have: Claude and ChatGPT subscriptions, Gemini's free tier, local Ollama models | Nothing beyond what you already pay for. Billed API-key logins are refused before any request. |
| **Paid** | The above, plus provider API keys from your `.env`, or passed in code through the [Developer SDK](#paid-plan-with-api-keys) | Each request is billed by the provider to your API account. |

- **Per agent.** Every agent has *Lab default*, *Free* or *Paid*. For example, keep the lab on Free and put only the synthesizer on Paid. Local Ollama agents are always free. `PUT /api/plan` sets the lab plan; an agent's `plan` field (`inherit`, `free`, `paid`) sets its override. `AXIOM_ALLOW_PAID=1` only changes the starting default before you pick a plan in the UI.
- **API keys stay with paid agents.** AXIOM passes a provider's key (`ANTHROPIC_API_KEY`; `CODEX_API_KEY` / `OPENAI_API_KEY`; `GEMINI_API_KEY` / `GOOGLE_API_KEY`) to that provider's CLI only for agents on the Paid plan. Agent programs never see them, and their values are redacted from logs and transcripts.
- **Billed logins on the Free plan.** Claude Code is refused if its init event reports an API-key login (`apiKeySource` other than `none`); the check runs before any model request. Codex is refused if it is logged in with an OpenAI API key rather than ChatGPT, and the agent registry warns you. Switch that agent to Paid, or log in with your subscription.
- **Cost limits.** When an investigation includes a paid agent and has no cost limit, its Guardrails panel asks you to set one.

### Quota rest and handoff (both plans)

- **Quota rest.** When a provider says its allowance is used up (for example Gemini's *"Individual quota reached … Resets in 161h"*), AXIOM reads the reset time, marks that provider as resting until then (an hour if no time is given), and calls it no more. Brief limits such as per-minute rate limits are still retried with backoff. Rest periods survive restarts.
- **Handoff.** A resting agent's task goes to another agent with allowance left: cloud agents from the same investigation first, then other cloud agents, **local Ollama models last**. A reviewer is never given its own findings. Revisions stay with their author; if the author is resting, its original findings stand.
- **No reviewer left.** If no second agent with allowance remains, cross-review is skipped instead of failing, and AXIOM itself writes a *"Not peer-reviewed"* warning at the top of the dossier.
- **In the UI.** The Usage card shows the lab plan and which providers are resting until when. Under Agents & Roles a resting provider has **Use again now**, for when you upgrade or the quota resets early. New investigations leave resting agents unselected.

The cost shown for Claude is the list-price figure Claude Code reports. On a subscription login (Free plan) you are not charged it.

## Developer SDK

AXIOM can also be used from your own code to run several agents **in parallel**, without MCP. Agents are the provider CLIs you are already logged in to (Claude Code, Codex, Antigravity), local Ollama models, and any function you register yourself. Results come back as plain values; nothing is exposed as a tool catalogue.

There are three ways in:

| | Use it when | Needs the server |
|---|---|---|
| `axiom/sdk` (in-process) | Node / TypeScript code that runs agents directly | No |
| `axiom/client` (HTTP) | Any Node 18+ project, using the agents registered in your lab | Yes (`axiom start`) |
| `POST /api/run` (raw HTTP) | Any language | Yes |

### In-process SDK

```ts
import { createAxiom } from 'axiom/sdk';           // from the checkout: '../sdk/index.ts' (run with tsx)

const ax = await createAxiom();                     // every installed, logged-in provider; Free plan

const answers = await ax.fanOut('Explain CRDTs in 3 bullets');        // same prompt, all agents, in parallel
const { winner } = await ax.race([                                    // first good answer wins, others cancelled
  { agent: 'claude', prompt: 'Name a sorting algorithm' },
  { agent: 'local-llama', prompt: 'Name a sorting algorithm' },
]);
const defs = await ax.map(['entropy', 'monads'], w => `Define ${w}`);  // items spread round-robin across agents
const one = await ax.agent('codex').ask('Review this diff: …');       // a single agent
for await (const e of ax.stream([{ agent: 'claude', prompt: '…' }])) { /* start | text | handoff | result */ }
```

Choose the pool yourself, and add your own agents:

```ts
const ax = await createAxiom({
  agents: [
    'claude-code',                                        // id "claude"
    { provider: 'codex', effort: 'high', maxConcurrent: 2 },
    { provider: 'ollama', model: 'llama3.1:8b' },         // id "local-llama"
    { id: 'my-model', run: async ({ prompt, signal }) => callMyApi(prompt, signal) },   // or yield chunks to stream
  ],
  plan: 'free',          // default; see "Paid plan with API keys" below
  concurrency: 4,        // calls at once across all agents
  fallback: true,        // hand a task to another agent when its quota is used up
  dataDir: '~/.axiom',   // quota rest state, Ollama sessions, agent workspaces
});
```

Every result is `{ id, ok, agent, provider, text, sessionId, usage, ms, error?, code?, handedOffFrom }`. A failed call is a result with `ok: false`, not an exception. Pass `sessionId` back in a task to continue that conversation. `ax.usage()` totals tokens per agent, and `ax.resting()` lists providers whose quota is used up.

The free loop applies here as well. When a provider says its allowance is used up, it rests until the reset time it gave and is not called again until then. The task moves to another agent, with local Ollama models tried last. On the Free plan, a CLI that is logged in with a billed API key is refused (`code: 'BILLING'`). Each agent runs in its own empty working directory and gets only a minimal environment, just as in the lab.

### Paid plan with API keys

With `plan: 'paid'`, agents can use provider API keys. They are billed per token by the provider. Pass the keys in code, or leave them in the environment (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` / `OPENAI_API_KEY`, `GEMINI_API_KEY`):

```ts
const ax = await createAxiom({
  plan: 'paid',
  keys: { anthropic: process.env.MY_ANTHROPIC_KEY, openai: process.env.MY_OPENAI_KEY, gemini: process.env.MY_GEMINI_KEY },
});

// Or per agent, mixing paid and free in one pool:
const mixed = await createAxiom({
  agents: [
    { provider: 'claude-code', plan: 'paid', apiKey: process.env.MY_ANTHROPIC_KEY },  // billed
    { provider: 'codex' },                                                             // Free: ChatGPT login
    { provider: 'ollama', model: 'llama3.1:8b' },                                      // always free
  ],
});
mixed.agent('claude').credentials;   // 'key' | 'environment' | 'login'
```

| Key | Used by | Passed to the CLI as |
|---|---|---|
| `anthropic` | `claude-code` | `ANTHROPIC_API_KEY` |
| `openai` | `codex` | `CODEX_API_KEY`, `OPENAI_API_KEY` |
| `gemini` | `antigravity` | `GEMINI_API_KEY` |

Rules:
- A key is used only by an agent on the Paid plan. A key given while the plan is Free is an error, not a silent switch.
- Key shapes are checked when `createAxiom()` runs, so a typo fails there and not on the first call.
- Keys stay in memory. They are never written to disk or the database, never copied into `process.env`, and reach only the CLI process of the agent they belong to.
- Keys are redacted from results, errors and logs.
- With the auto pool and Paid, a CLI that is installed but not logged in still joins when you passed its key.

Plain JavaScript can import `axiom/sdk` too: `sdk/index.mjs` registers the TypeScript loader first.

### HTTP client and `POST /api/run`

With the server running, `axiom/client` drives the agents registered in your lab. It covers parallel runs as well as the full research workflow.

```js
import { AxiomClient } from 'axiom/client';
const ax = new AxiomClient();                                          // AXIOM_URL or http://127.0.0.1:4317

const { results } = await ax.run({ prompt: 'Summarise RAFT', agents: ['claude', 'codex'] });
for await (const e of ax.stream({ prompt: '…', agents: 'all' })) { /* live tokens per agent */ }

const p = await ax.createProject('My study');
const inv = await ax.investigate({ projectId: p.id, question: 'Does X cause Y?' });
await ax.waitFor(inv.id);                          // the director proposes a plan
await ax.approve(inv.id);                          // research starts only after approval
await ax.waitFor(inv.id, { until: ['completed', 'failed'] });
console.log(await ax.dossier(inv.id));
```

From any language, send JSON to the local API. It accepts only `127.0.0.1` / `localhost` and needs the `X-Axiom: 1` header:

```bash
curl -s http://127.0.0.1:4317/api/run -H 'content-type: application/json' -H 'x-axiom: 1' \
  -d '{"prompt":"Reply with one word: ready","agents":["claude","local-llama"]}'
# {"results":[{"id":"claude","ok":true,"agent":"claude","text":"ready",...}, ...]}
```

For this request only, add `"plan": "paid"`, and optionally `"keys": { "anthropic": "…", "openai": "…", "gemini": "…" }`. Keys require `plan: "paid"`. They are held in memory for that request, are never stored, and are redacted from results. With `AxiomClient`, `new AxiomClient({ plan: 'paid', keys })` sends them with every run. `axiom run --paid` uses the keys in your `.env`; there is deliberately no way to pass a key on the command line, where it would end up in shell history.

The body takes `tasks: [{ id?, agent, prompt, system?, sessionId? }]`, or `prompt` with `agents` (`"all"` or a list of ids). It also accepts `mode: "all" | "race"`, `fallback` (default true) and `stream`. With `stream: true` the reply is NDJSON, one event per line. Usage is recorded on the dashboard like any other agent call.

Runnable examples are in [examples/](examples/): `parallel.ts` (fan out, then merge), `custom-agent.ts` (your own function in the pool), `stream.mjs` (live tokens over HTTP) and `investigate.mjs` (the full workflow).

## Web Dashboard

Run `npm start` and open http://127.0.0.1:4317. In development, `npm run dev` serves the UI on :5173 with hot reload. Dark and light themes are available.

- **Dashboard:** running tasks, recent dossiers, open hypotheses, lab activity and token and cost usage per agent.
- **Project:** investigations, research notebook, hypotheses, source library with registry search, memory search and attachments (PDF and text are indexed).
- **Investigation:** a stage stepper and agent cards with live progress. The left sidebar holds a guardrails panel. Tabs: **Plan** (editable before approval), **Live agents** (streaming output, every prompt, program and execution report), **Findings**, **Debate**, **Evidence**, **Hypotheses**, **Graph**, **Dossier**, **Messages**, **Knowledge**, **Runtime trace** and **Activity**. Buttons: Stop, Resume, Re-synthesize, Dossier .md and Export (JSON).
- **Agents & Roles:** the agent registry with health checks, provider detection, and editable roles.

## CLI Commands

```
axiom start                          run the server in the foreground
axiom doctor [provider…]             real round-trip + session resume per provider
axiom status                         server, agents, open investigations, usage
axiom agents | peers                 agents and provider availability
axiom run "<prompt>" [--agents a,b|all] [--race] [--paid] [--system s] [--json] [--no-fallback]
                                     ask several agents at once; answers stream in as they arrive
axiom projects | list [projectId]    projects / investigations
axiom strategies                     research strategies
axiom new "<question>" [--project id | --project-title "…"] [--agents a,b] [--director id] [--synthesizer id] [--strategy id] [--no-plan]
axiom show <inv>                     stage, tasks, findings, debate counts, guardrails
axiom plan <inv> | approve <inv>     read / approve the plan
axiom stop <inv> | resume <inv>
axiom send <inv> <agent|all> <msg>   message agents as the lead
axiom messages <inv>                 message log with delivery status
axiom knowledge <inv> [add <category> "<title>" "<content>"] | knowledge rm <id>
axiom guardrails <inv> [key=value …]
axiom watch <inv> [--stream]         follow live activity (and agent output)
axiom dossier <inv> [-o file]        dossier as Markdown
axiom export <inv> [-o file]         full JSON transcript (every turn, state, messages, traces)
```

The CLI talks to the running server over the same local HTTP API as the UI (`AXIOM_URL`, default `http://127.0.0.1:$AXIOM_PORT`).

## Scientific Integrity

- Literature records come only from registry APIs. Agents can cite only `S-…` ids that AXIOM stored.
- `verifyCitation` checks a reference recalled from memory against Crossref and OpenAlex (DOI resolution plus title matching). References that fail stay labelled **UNVERIFIED**.
- "established" requires at least 2, and "supported" at least 1, **verified** supporting source. The runtime rejects stronger labels that lack this.
- Quoted excerpts are checked against the stored abstract (✓ *found in abstract*). Findings with no evidence are shown as *model reasoning only*.
- The dossier's reference list is built by AXIOM from the cited ids. Unknown ids are flagged inline.

## Safety Controls

- Provider CLIs run with their own tools disabled wherever the CLI allows it, each in an empty per-agent working directory. No CLI runs in a permission-bypass mode. Codex stays in its read-only sandbox with `approval_policy=never`, so a blocked action is refused rather than escalated, and Antigravity runs with `--sandbox`.
- Agent programs run in a child process started with `node --permission`. It has no filesystem access beyond its own host file, no network, no child processes and no workers, and a `vm` context with code generation from strings disabled. Limits per program: 120 s wall clock, 5 s synchronous CPU, 30 `axiom` calls and 128 MB heap.
- Child processes get an allowlisted environment. Secrets, and the exact values of your `.env` personal settings, are redacted from logs, traces and transcripts.
- The HTTP API binds to `127.0.0.1` only, rejects foreign `Host` headers, and requires an `X-Axiom` header on mutating requests (CSRF protection).
- Timeouts, retries with backoff, per-agent and global concurrency limits (`AXIOM_MAX_CONCURRENCY`) and guardrails.

## Architecture

```
bin/axiom.mjs                 CLI launcher (registers the TypeScript loader)
cli/axiom.ts                  CLI: status, run, new, approve, send, watch, guardrails, export …
sdk/
  index.ts index.mjs          in-process developer SDK: createAxiom(), fanOut / race / map / stream
  client.mjs client.d.ts      HTTP client for a running server (no dependencies)
examples/                     runnable SDK examples
server/
  index.ts                    HTTP API + SSE + static UI (127.0.0.1 only)
  env.ts                      .env loading, personal settings
  db.ts store.ts bus.ts       SQLite schema, repository layer, live events
  security.ts                 redaction, provider environment allowlist
  attachments.ts              upload, PDF/text extraction, chunk indexing
  doctor.ts                   live provider verification
  swarm.ts                    parallel runner behind the SDK and POST /api/run (limits, race, handoff)
  runtime/
    functions.ts              every axiom.* function: zod contract, signature, access rule, handler
    runtime.ts                dispatcher: permission → validation → handler → trace; API declarations
    sandbox.ts                runs agent programs in the sandbox child (limits, TS stripping)
    sandbox-host.cjs          the sandboxed child: vm context + IPC proxy for `axiom`
  agents/
    types.ts                  ResearchAgent interface (execute/stream/cancel/status/capabilities)
    process.ts                process runner: process groups, NDJSON, cancellation
    claude.ts codex.ts antigravity.ts ollama.ts   provider adapters
    registry.ts               detection, instantiation, concurrency semaphores, default agents
  research/
    workflow.ts               the orchestrator: stages, stop/resume, crash recovery
    agentLoop.ts              Code Mode loop: prompt → program → execute → report; messages; supervisor
    guardrails.ts             limits, usage, restart budget, crash-loop detection
    context.ts                per-task context selection; independence rules
    prompts.ts                system prompt, execution reports
    roles.ts strategies.ts    built-in roles and the 8 strategies
    dossier.ts graph.ts       dossier rendering, research graph
  literature/index.ts         OpenAlex, Crossref, Europe PMC, PubMed, arXiv, Semantic Scholar
web/src/                      React + Vite UI (pages: Dashboard, Project, Investigation, Lab, Settings)
shared/types.ts               types shared by server, UI and CLI
tests/                        runtime, lab, quota and SDK tests (offline), live literature tests
```

## Configuration

All settings are optional and read from environment variables. AXIOM loads `.env` from the current directory, or else from the checkout, at startup. Values already exported in your shell take precedence. `.env` is gitignored; only the template [`.env.example`](.env.example) is committed.

| Variable | Default | Purpose |
|---|---|---|
| `AXIOM_CONTACT_EMAIL` | *(unset)* | **Personal.** Sent to OpenAlex, Crossref (polite pool) and NCBI so they can contact you about heavy use. Faster and more reliable when set. Leave it blank to stay anonymous. |
| `NCBI_API_KEY` | *(unset)* | **Secret.** Raises PubMed's rate limit (from your NCBI account settings). |
| `SEMANTIC_SCHOLAR_API_KEY` | *(unset)* | **Secret.** Dedicated Semantic Scholar rate limit. |
| `AXIOM_PORT` / `AXIOM_WEB_PORT` | `4317` / `5173` | API port and dev UI port. Both bind to `127.0.0.1` only. |
| `AXIOM_URL` | `http://127.0.0.1:$AXIOM_PORT` | Server the CLI talks to. |
| `AXIOM_DATA_DIR`, `AXIOM_DB` | `./data`, `./data/axiom.db` | Where research data is stored. |
| `AXIOM_MAX_CONCURRENCY` | `4` | Agent turns running at once, across all providers. |
| `AXIOM_ALLOW_PAID` | `0` | Starting lab plan before one is chosen in the UI: `0` Free, `1` Paid. See [Plans](#plans-free-and-paid). |
| `ANTHROPIC_API_KEY`, `CODEX_API_KEY` / `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY` | unset | Provider API keys, passed only to agents on the Paid plan. |
| `AXIOM_CLAUDE_BIN`, `AXIOM_CODEX_BIN`, `AXIOM_AGY_BIN`, `OLLAMA_HOST` | auto-detected | Provider binary locations and the Ollama URL. |
| `AXIOM_ENV_FILE` | `.env` | Load a different env file. |

The personal values are used only for the registry requests above. They are never passed to agent CLIs and are redacted from everything AXIOM logs.

### What stays out of git

| Path | Contains | Why it is ignored |
|---|---|---|
| `.env`, `.env.*` (except `.env.example`) | your email and API keys | personal / secret |
| `data/` | database, uploads, dossiers, agent transcripts, provider session ids | your research and conversations |
| `dist/`, `node_modules/` | build output, dependencies | generated |

Before publishing a fork, run `git status --ignored` and confirm that `.env` and `data/` are listed as ignored. A commit's author name and email are public on GitHub. Set `git config user.email` to a no-reply address if you prefer.

## Development

```bash
npm run dev          # API (tsx watch) + Vite UI with hot reload
npm test             # offline: sandbox isolation, permissions, integrity rules, lineage, messaging, knowledge, guardrails
npm run test:live    # real registry queries; real vs fabricated DOI/paper detection
npm run doctor       # real provider round-trips (uses your provider quota)
npm run typecheck
```

Tests use a throwaway database and never call an AI provider. Provider behaviour is checked only by `doctor` and by real investigations. There are no mocked provider responses.

## Landing Page

`site/` holds a static, public landing page for the project (logo, screenshots and the README highlights). It has no scripts from other sites, no fonts loaded from elsewhere and no tracking. `wrangler.jsonc` deploys only that folder to Cloudflare as static assets. The AXIOM app itself is local-first and is **not** deployed: it starts AI agents on your machine and must not be exposed to the internet.

1. The repository URL is set once, in the `<meta name="axiom-repo">` tag at the top of `site/index.html` (currently `https://github.com/xe3110/Axiom`). Every GitHub link on the page uses it; change it there if the repo moves.
2. Preview locally: `npx wrangler dev` (or any static file server pointed at `site/`).
3. Publish: `npx wrangler deploy`, or `npx wrangler preview` for a separate preview URL. Wrangler asks you to log in to Cloudflare the first time.

The screenshots in `site/assets/` come from a real run. If you retake them, use a copy of your database without personal projects; your own research questions appear in the sidebar, the dashboard and the hypotheses list.

## Requirements

- macOS or Linux, Node.js ≥ 22.13 (developed on Node 26; uses `node:sqlite` and `--permission`)
- At least one of: Claude Code, Codex CLI, Antigravity CLI (`agy`), or Ollama with a pulled model
- Network access to the scholarly registries for literature search

## Known Limitations

- **Gemini/Antigravity** has not been verified end-to-end yet (see Agent Support).
- **Codex** keeps a few built-in tools that its CLI flags cannot disable (see above).
- There is no general web search. Agents read registry abstracts, not full texts.
- Memory retrieval is lexical (BM25). There is no vector index yet.
- Images can be attached and stored, but they are not passed to models.
- Messages reach an agent at its next turn, not in the middle of a turn. Providers are driven one turn at a time.

## Acknowledgements

Inspired by [zetbrush/multiagents](https://github.com/zetbrush/multiagents) (MIT), a multi-agent orchestration platform for coding teams of Claude Code, Codex and Antigravity agents. AXIOM borrows its team ideas: an orchestrator over several agent CLIs, lead and agent messaging with delivery acknowledgement, a shared knowledge store, guardrails, supervised restarts with session handoff, a dashboard and CLI, and this README's layout. AXIOM shares no code with it, and the design differs on purpose:

| | multiagents | AXIOM |
|---|---|---|
| Purpose | agents building software together | agents doing scientific research together |
| Agent ↔ platform interface | MCP servers loaded into each CLI | Code Mode: agents write programs against a typed API in a sandbox; MCP is disabled in every CLI |
| Agent capabilities | the CLI's own tools (files, shell) plus team tools | no CLI tools; only the `axiom` functions their role and stage allow |
| Coordination | broker daemon + MCP tools | an orchestrator that is itself TypeScript calling the same typed runtime |
| Independence | collaborative from the start | independent investigation enforced by permissions, then structured debate |

## License

No license has been chosen yet. Until a `LICENSE` file is added, all rights are reserved.
