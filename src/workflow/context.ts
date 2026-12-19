import type { FixResult } from '../agents/fixer.js';
import type { TriagedIssue } from '../agents/triage.js';
import type { VerifyResult } from '../agents/verifier.js';
import type { IssueStatus } from '../state/ledger.js';
import type { GateStatus } from '../sonar/client.js';

export interface IssueContext {
  issue: TriagedIssue;
  worktree?: string;
  commit?: string;
  fix?: FixResult;
  verify?: VerifyResult;
  pr?: { number: number; url: string };
  gate?: GateStatus;
  status?: IssueStatus;
  reason?: string;
}

const TERMINAL: ReadonlySet<IssueStatus> = new Set<IssueStatus>([
  'no_change',
  'rejected',
  'deferred',
  'needs_you',
  'merged',
]);

/** True once a step has settled the issue; later steps (except `record`) then pass the context through. */
export function isTerminal(ctx: IssueContext): boolean {
  return ctx.status !== undefined && TERMINAL.has(ctx.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Unwraps a tool result envelope (`{ content }`) and returns the context; throws without an `issue`. */
export function readContext(input: unknown): IssueContext {
  let value = parseMaybeJson(input);
  if (isRecord(value) && !('issue' in value) && 'content' in value) {
    value = parseMaybeJson(value.content);
  }
  if (!isRecord(value) || !isRecord(value.issue)) {
    throw new Error('Workflow step input has no issue');
  }
  return value as unknown as IssueContext;
}
