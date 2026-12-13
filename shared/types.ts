// Types shared by the AXIOM server and the web UI.

export type Stage = 'planning' | 'investigation' | 'review' | 'revision' | 'synthesis' | 'done';
export const STAGES: Stage[] = ['planning', 'investigation', 'review', 'revision', 'synthesis', 'done'];

export type InvestigationStatus =
  | 'draft'
  | 'planning'
  | 'awaiting_approval'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed';

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export type Classification = 'established' | 'supported' | 'plausible' | 'speculative';
export const CLASSIFICATIONS: Classification[] = ['established', 'supported', 'plausible', 'speculative'];
export const CLASSIFICATION_LABEL: Record<Classification, string> = {
  established: 'Established scientific finding',
  supported: 'Strongly supported interpretation',
  plausible: 'Plausible hypothesis',
  speculative: 'Speculative idea',
};

export type StrategyId =
  | 'independent'
  | 'adversarial'
  | 'consensus'
  | 'minority'
  | 'falsification'
  | 'mechanistic'
  | 'interdisciplinary'
  | 'open';

export interface StrategyInfo {
  id: StrategyId;
  name: string;
  description: string;
}

export type ProviderId = 'claude-code' | 'codex' | 'antigravity' | 'ollama';

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  kind: 'cli' | 'http';
  available: boolean;
  detail: string;
  binary?: string;
  capabilities: AgentCapabilities;
  models: string[];
  /** How the provider CLI is logged in, when AXIOM can tell without a model call. */
  login?: 'subscription' | 'api-key' | null;
  /** Free loop: set while the provider's quota is used up; AXIOM does not call it until `until`. */
  resting?: { until: string; reason: string } | null;
}

export interface AgentCapabilities {
  streaming: 'tokens' | 'steps' | 'none';
  sessions: boolean;
  structuredOutput: boolean;
  cancellation: boolean;
  usageReporting: 'tokens' | 'tokens+cost' | 'none';
  images: boolean;
  notes: string[];
}

/** Free: only logins you already have (subscriptions, free tiers, local models); billed API-key logins are refused. Paid: API keys allowed, billed per use. */
export type Plan = 'free' | 'paid';
/** Per agent: follow the lab-wide plan, or override it. */
export type AgentPlan = 'inherit' | Plan;

export interface AgentConfig {
  id: string;
  name: string;
  provider: ProviderId;
  model?: string | null;
  defaultRole?: string | null;
  enabled: boolean;
  timeoutSec: number;
  maxSteps: number;
  maxConcurrent: number;
  effort?: string | null;
  color: string;
  /** Plan override for this agent; 'inherit' (default) follows the lab-wide plan. */
  plan?: AgentPlan;
  createdAt: string;
}

export interface RoleConfig {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  builtin: boolean;
}

export interface Project {
  id: string;
  title: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  investigationCount?: number;
  findingCount?: number;
  openHypotheses?: number;
}

export interface PlanTask {
  title: string;
  instructions: string;
  roleId: string;
  agentId: string;
  subproblem?: string;
}

export interface ResearchPlan {
  summary: string;
  domains: string[];
  subproblems: string[];
  requiredEvidence: string[];
  expectedOutputs: string[];
  tasks: PlanTask[];
  reviewPairs?: { reviewerAgentId: string; targetAgentId: string }[];
  synthesizerAgentId: string;
}

export interface Investigation {
  id: string;
  projectId: string;
  question: string;
  kind: string;
  strategy: StrategyId;
  status: InvestigationStatus;
  stage: Stage;
  plan: ResearchPlan | null;
  config: { agentIds: string[]; directorAgentId: string; synthesizerAgentId: string; reviewRounds: number; guardrails?: Partial<Guardrails> };
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchTask {
  id: string;
  investigationId: string;
  stage: Stage;
  roleId: string;
  agentId: string;
  title: string;
  instructions: string;
  status: TaskStatus;
  attempt: number;
  targetFindingIds: string[];
  round: number;
  summary: string | null;
  error: string | null;
  step: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface EvidenceLink {
  sourceId: string;
  stance: 'supports' | 'contradicts' | 'context';
  excerpt: string;
  excerptVerified: boolean;
}

export interface Finding {
  id: string;
  investigationId: string;
  agentId: string;
  taskId: string | null;
  rootId: string;
  parentId: string | null;
  version: number;
  question: string;
  claim: string;
  explanation: string;
  classification: Classification;
  confidence: number;
  assumptions: string[];
  limitations: string[];
  contradictions: string[];
  evidence: EvidenceLink[];
  revisionRationale: string | null;
  changeType: 'original' | 'revised' | 'maintained' | 'withdrawn';
  addressedCritiqueIds: string[];
  status: 'active' | 'superseded' | 'withdrawn';
  createdAt: string;
}

export interface Critique {
  id: string;
  investigationId: string;
  findingId: string;
  agentId: string;
  taskId: string | null;
  round: number;
  verdict: 'agree' | 'partially_agree' | 'disagree';
  strongest: string;
  weakest: string;
  unsupportedClaims: string[];
  missingEvidence: string[];
  alternativeExplanations: string[];
  logicalIssues: string[];
  suggestions: string[];
  createdAt: string;
}

export interface Hypothesis {
  id: string;
  projectId: string;
  investigationId: string | null;
  statement: string;
  mechanism: string;
  classification: Classification;
  status: 'proposed' | 'supported' | 'challenged' | 'refuted' | 'open';
  proposedBy: string;
  tests: string[];
  challenges: { agentId: string; argument: string; sourceIds: string[]; proposedStatus: string; at: string }[];
  createdAt: string;
  updatedAt: string;
}

export interface Source {
  id: string;
  projectId: string;
  kind: 'paper' | 'preprint' | 'dataset' | 'attachment' | 'other';
  title: string;
  authors: string[];
  year: number | null;
  doi: string | null;
  url: string | null;
  venue: string | null;
  abstract: string | null;
  provider: string;
  externalId: string | null;
  verified: boolean;
  verificationNote: string;
  retrievedAt: string;
}

export interface NotebookEntry {
  id: string;
  projectId: string;
  investigationId: string | null;
  kind: 'idea' | 'observation' | 'hypothesis' | 'paper' | 'annotation' | 'finding' | 'question' | 'experiment';
  title: string;
  body: string;
  links: { type: 'finding' | 'source' | 'hypothesis' | 'investigation'; id: string }[];
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface Attachment {
  id: string;
  projectId: string;
  investigationId: string | null;
  filename: string;
  mime: string;
  size: number;
  hasText: boolean;
  createdAt: string;
}

export interface Dossier {
  id: string;
  investigationId: string;
  version: number;
  agentId: string;
  markdown: string;
  createdAt: string;
}

export interface TraceEntry {
  id: string;
  investigationId: string | null;
  taskId: string | null;
  agentId: string | null;
  principal: string;
  fn: string;
  input: unknown;
  output: unknown;
  error: string | null;
  durationMs: number;
  createdAt: string;
}

export interface AgentTurnRecord {
  id: string;
  taskId: string;
  agentId: string;
  step: number;
  kind: 'prompt' | 'response' | 'execution' | 'error';
  content: string;
  createdAt: string;
}

export interface ActivityEvent {
  id: number;
  investigationId: string | null;
  projectId: string | null;
  type: string;
  message: string;
  data: unknown;
  createdAt: string;
}

// ---------- lab coordination: messages, knowledge, guardrails ----------

/** A message between the research lead (the human, id "lead") and agents, or between agents. */
export interface LabMessage {
  id: string;
  investigationId: string;
  from: string;          // "lead" or an agent id
  to: string;            // "all", "lead" or an agent id
  body: string;
  createdAt: string;
  deliveredTo: { agentId: string; taskId: string | null; deliveredAt: string }[];
}

export const KNOWLEDGE_CATEGORIES = ['decision', 'method', 'discovery', 'blocker', 'context'] as const;
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];

/** Shared lab knowledge: decisions, methods, discoveries, blockers and context recorded during research. */
export interface KnowledgeEntry {
  id: string;
  projectId: string;
  investigationId: string | null;
  author: string;        // "lead" or an agent id
  category: KnowledgeCategory;
  title: string;
  content: string;
  createdAt: string;
}

/** Limits that pause an investigation (or stop retrying an agent) when reached. 0 = no limit. */
export interface Guardrails {
  maxRestartsPerAgent: number;   // provider-error restarts of one agent within this investigation
  maxAgentTurns: number;         // total agent turns across the investigation
  maxDurationMin: number;        // wall-clock minutes of running time (sum of task durations)
  maxCostUsd: number;            // reported provider cost (only providers that report cost count)
  maxMessagesPerAgent: number;   // messages one agent may send
}
export const DEFAULT_GUARDRAILS: Guardrails = { maxRestartsPerAgent: 5, maxAgentTurns: 200, maxDurationMin: 180, maxCostUsd: 0, maxMessagesPerAgent: 10 };

export interface GuardrailStatus {
  limits: Guardrails;
  usage: { agentTurns: number; durationMin: number; costUsd: number; restarts: Record<string, number>; messages: Record<string, number> };
  tripped: string | null;
}

/** Real-time events pushed to the UI over SSE. */
export type LiveEvent =
  | { type: 'activity'; event: ActivityEvent }
  | { type: 'agent.delta'; investigationId: string; taskId: string; agentId: string; step: number; text: string; channel: 'text' | 'thinking' }
  | { type: 'agent.step'; investigationId: string; taskId: string; agentId: string; step: number; kind: AgentTurnRecord['kind']; content: string }
  | { type: 'task'; investigationId: string; task: ResearchTask }
  | { type: 'investigation'; investigation: Investigation }
  | { type: 'state'; investigationId: string; entity: 'finding' | 'critique' | 'hypothesis' | 'source' | 'dossier' | 'notebook' | 'trace' | 'message' | 'knowledge' };

export interface UsageSummary {
  agentId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  turns: number;
}

export interface GraphNode {
  id: string;
  type: 'question' | 'hypothesis' | 'finding' | 'source' | 'critique' | 'contradiction';
  label: string;
  detail?: string;
  classification?: Classification;
  agentId?: string;
}
export interface GraphEdge {
  source: string;
  target: string;
  relation: 'addresses' | 'supports' | 'contradicts' | 'context' | 'critiques' | 'revises' | 'proposes' | 'tests' | 'challenges' | 'conflicts';
}
