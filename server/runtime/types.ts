import type { z } from 'zod';
import type { Stage } from '../../shared/types.ts';

export type PrincipalKind = 'agent' | 'system' | 'user';

export interface Principal {
  kind: PrincipalKind;
  agentId?: string;
  roleId?: string;
  taskId?: string;
  investigationId?: string;
  projectId?: string;
  stage?: Stage;
}

/** Per-task mutable state shared by all calls made within one agent task. */
export interface TaskScratch {
  completed: boolean;
  summary?: string;
  published: string[];
  critiques: string[];
  revisions: string[];
  dossier?: string;
  plan?: boolean;
  askAgentCalls: number;
}

export interface CallContext {
  principal: Principal;
  scratch: TaskScratch;
  signal: AbortSignal;
}

export interface Access {
  /** Principals allowed. Default: agent + system. */
  principals?: PrincipalKind[];
  /** Stages in which agents may call this. Omit = any stage. System/user principals bypass stage checks. */
  stages?: Stage[];
  /** Roles allowed (agents only). Omit = any role. */
  roles?: string[];
}

export interface RuntimeFunction<I = any, O = any> {
  name: string;
  description: string;
  /** TypeScript signature shown to agents. */
  signature: string;
  input: z.ZodType<I>;
  access: Access;
  handler: (ctx: CallContext, input: I) => Promise<O> | O;
}

export class RuntimeError extends Error {
  constructor(public code: 'VALIDATION' | 'PERMISSION' | 'NOT_FOUND' | 'LIMIT' | 'CANCELLED' | 'PRECONDITION' | 'UPSTREAM', message: string) {
    super(message);
  }
}

export const newScratch = (): TaskScratch => ({ completed: false, published: [], critiques: [], revisions: [], askAgentCalls: 0 });
