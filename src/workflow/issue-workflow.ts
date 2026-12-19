import path from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type JsonObject,
} from '@future-agi/omega-core';
import type { TriagedIssue } from '../agents/triage.js';
import type { IssueStatus } from '../state/ledger.js';
import { checkpointSaver, describeResume, type SavedCheckpoint } from './checkpoints.js';
import { readContext } from './context.js';
import type { CrewDeps } from './deps.js';
import { ISSUE_STEPS, type StepName } from './steps.js';
import { createIssueTools } from './tools.js';

export { ISSUE_STEPS, type StepName };

export interface IssueOutcome {
  key: string;
  status: IssueStatus;
  reason?: string;
  prUrl?: string;
  resumedFrom?: string;
}

export interface WorkflowHooks {
  /** Runs after each checkpoint was saved; a throw aborts the run (tests use it to simulate a crash). */
  afterCheckpoint?: (ck: AgentWorkflowCheckpoint) => void;
}

/** Builds the workflow for one issue. `issue` is needed so every checkpoint file records it for resume. */
export function buildIssueWorkflow(
  deps: CrewDeps,
  issue: TriagedIssue,
  hooks: WorkflowHooks = {},
): { workflow: AgentWorkflow; runner: AgentWorkflowRunner; checkpointDir: string } {
  const checkpointDir = path.join(deps.cfg.paths.state, 'checkpoints');
  const issueTools = createIssueTools(deps);
  const def = defineWorkflow({
    name: 'night-crew-issue',
    steps: ISSUE_STEPS.map((s) => toolStep(s, issueTools[s])),
  });
  const tools = new ToolRegistry({ validateInput: true });
  def.tools.forEach((t) => tools.register(t));
  const save = checkpointSaver(checkpointDir, issue, deps.log);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    onCheckpoint: (ck) => {
      save(ck);
      hooks.afterCheckpoint?.(ck);
    },
  });
  return { workflow: def.workflow, runner, checkpointDir };
}

function outcomeOf(issue: TriagedIssue, run: AgentWorkflowRunOutput, resumedFrom?: string): IssueOutcome {
  let outcome: IssueOutcome;
  try {
    const ctx = readContext(run.output);
    outcome = { key: issue.key, status: ctx.status ?? 'rejected' };
    if (ctx.reason !== undefined) outcome.reason = ctx.reason;
    if (ctx.pr) outcome.prUrl = ctx.pr.url;
  } catch {
    outcome = { key: issue.key, status: 'deferred', reason: `workflow_${run.status}` };
  }
  if (resumedFrom !== undefined) outcome.resumedFrom = resumedFrom;
  return outcome;
}

const runInput = (issue: TriagedIssue): { input: JsonObject } => ({
  input: { issue } as unknown as JsonObject,
});

export async function runIssue(
  deps: CrewDeps,
  issue: TriagedIssue,
  hooks?: WorkflowHooks,
): Promise<IssueOutcome> {
  const { workflow, runner } = buildIssueWorkflow(deps, issue, hooks);
  return outcomeOf(issue, await runner.run(workflow, runInput(issue)));
}

export async function resumeIssue(
  deps: CrewDeps,
  saved: SavedCheckpoint,
  hooks?: WorkflowHooks,
): Promise<IssueOutcome> {
  const { issue, checkpoint } = saved;
  const { nextStep, stepIndex, total } = describeResume(checkpoint);
  deps.log.log({
    agent: 'manager',
    event: 'resumed_from',
    issue: issue.key,
    step: nextStep,
    detail: { stepIndex, total },
  });
  const { workflow, runner } = buildIssueWorkflow(deps, issue, hooks);
  const run = await runner.resume(workflow, runInput(issue), { checkpoint });
  return outcomeOf(issue, run, nextStep);
}
