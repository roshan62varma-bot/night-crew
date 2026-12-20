import { tool, type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import type { FixResult } from '../agents/fixer.js';
import { verifyLocal, awaitGate, tail, SETUP_TIMEOUT_MS } from '../agents/verifier.js';
import { mustExec } from '../ops/exec.js';
import {
  branchFor,
  changedFiles,
  commitAll,
  commitTag,
  findNightcrewCommit,
  prepareWorktree,
  pushBranch,
  removeWorktree,
  resetWorktree,
} from '../ops/git.js';
import { ensurePr, labelPr, mergePr } from '../ops/github.js';
import { DONE_STATUSES, RATE_LIMITED_REASON, type IssueStatus, type LedgerEntry } from '../state/ledger.js';
import { isTerminal, readContext, type IssueContext } from './context.js';
import type { CrewDeps } from './deps.js';
import type { StepName } from './steps.js';
import { join } from 'node:path';

const NEEDS_HUMAN_LABEL = 'needs-human';
const TITLE_MAX = 100;
const SUMMARY_LOG_CHARS = 300;
const TIRION_SIGNATURE = 'Fixed by Tirion (Night Crew, Omega workflow).';

type StepFn = (ctx: IssueContext) => Promise<IssueContext>;

interface StepSpec {
  description: string;
  run: StepFn;
  /** `record` runs even after the issue reached a terminal status. */
  always?: boolean;
}

function toJson(ctx: IssueContext): JsonObject {
  return JSON.parse(JSON.stringify(ctx)) as JsonObject;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireValue<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Missing ${what} in workflow context`);
  return value;
}

function settle(ctx: IssueContext, status: IssueStatus, reason?: string): IssueContext {
  return reason === undefined ? { ...ctx, status } : { ...ctx, status, reason };
}

/** Why an issue was deferred or rejected: Tirion's summary and, for failed tests, the output tail. */
function failureDetail(ctx: IssueContext, status: IssueStatus): Record<string, unknown> {
  if (status !== 'deferred' && status !== 'rejected') return {};
  const detail: Record<string, unknown> = {};
  const summary = ctx.fix?.summary.slice(0, SUMMARY_LOG_CHARS);
  if (summary) detail.tirionSummary = summary;
  const tail = ctx.verify?.testOutputTail;
  if (tail) detail.testOutputTail = tail;
  return detail;
}

function createSteps(deps: CrewDeps): Record<StepName, StepSpec> {
  const { cfg, ledger, exec, log } = deps;

  const claim: StepFn = (ctx) => {
    const { issue } = ctx;
    const entry: LedgerEntry =
      ledger.get(issue.key) ??
      ledger.upsert({
        key: issue.key,
        rule: issue.rule,
        file: issue.file,
        message: issue.message,
        status: 'queued',
        attempts: 0,
      });
    if (DONE_STATUSES.has(entry.status)) return Promise.resolve(settle(ctx, entry.status, entry.reason));
    if (entry.status !== 'in_progress') ledger.transition(issue.key, 'in_progress');
    log.handoff('triage', 'fixer', issue.key);
    return Promise.resolve(ctx);
  };

  const prepare: StepFn = async (ctx) => {
    const branch = branchFor(ctx.issue.key);
    const repoDir = cfg.target.dir;
    const remote = await mustExec(exec, 'git', ['-C', repoDir, 'ls-remote', '--heads', 'origin', branch]);
    let startPoint: string | undefined;
    if (remote.stdout.trim() !== '') {
      await mustExec(exec, 'git', [
        '-C',
        repoDir,
        'fetch',
        'origin',
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ]);
      startPoint = `origin/${branch}`;
    }
    const worktree = await prepareWorktree(exec, {
      repoDir,
      workDir: cfg.paths.work,
      key: ctx.issue.key,
      base: cfg.target.defaultBranch,
      nodeModulesFrom: join(repoDir, 'node_modules'),
      startPoint,
    });
    return runSetup({ ...ctx, worktree }, worktree);
  };

  /** The target's setup command (e.g. code generation) runs before Tirion so its own checks see a complete tree. */
  const runSetup = async (ctx: IssueContext, worktree: string): Promise<IssueContext> => {
    const { setupCommand } = cfg.target;
    if (setupCommand.trim() === '') return ctx;
    const setup = await deps.shell(setupCommand, { cwd: worktree, timeoutMs: SETUP_TIMEOUT_MS });
    if (setup.code === 0) return ctx;
    log.log({
      agent: 'fixer',
      event: 'setup_failed',
      issue: ctx.issue.key,
      detail: { outputTail: tail(setup) },
    });
    return settle(ctx, 'deferred', 'setup_failed');
  };

  const commitFix = async (ctx: IssueContext, worktree: string, fix: FixResult): Promise<IssueContext> => {
    const { issue } = ctx;
    const message =
      `fix(sonar): ${issue.rule} in ${issue.file} ${commitTag(issue.key)}\n\n${TIRION_SIGNATURE}`;
    const commit = await commitAll(exec, worktree, message);
    if (commit === undefined) return settle({ ...ctx, fix }, 'no_change');
    return { ...ctx, fix, commit };
  };

  const settleFix = (ctx: IssueContext, worktree: string, fix: FixResult): Promise<IssueContext> => {
    switch (fix.status) {
      case 'rate_limited':
        deps.onRateLimited(fix.retryAfterSec);
        return Promise.resolve(settle({ ...ctx, fix }, 'deferred', RATE_LIMITED_REASON));
      case 'no_change':
        return Promise.resolve(settle({ ...ctx, fix }, 'no_change'));
      case 'failed':
      case 'timed_out':
        // Transient Tirion failures say nothing about the issue: retry it at a later refill.
        return Promise.resolve(settle({ ...ctx, fix }, 'deferred', `tirion_${fix.status}`));
      default:
        return commitFix(ctx, worktree, fix);
    }
  };

  /** A killed Tirion run can leave half-finished edits; they must not end up in the new fix's commit. */
  const discardPartialFix = async (ctx: IssueContext, worktree: string): Promise<void> => {
    const dirty = await changedFiles(exec, worktree);
    if (dirty.length === 0) return;
    await resetWorktree(exec, worktree);
    log.log({ agent: 'fixer', event: 'partial_fix_discarded', issue: ctx.issue.key, detail: { files: dirty } });
  };

  const fix: StepFn = async (ctx) => {
    const worktree = requireValue(ctx.worktree, 'worktree');
    const { issue } = ctx;
    const existing = await findNightcrewCommit(exec, worktree, issue.key, cfg.target.defaultBranch);
    let next: IssueContext;
    if (existing) {
      log.log({ agent: 'fixer', event: 'fix_reused_commit', issue: issue.key, detail: { commit: existing } });
      next = { ...ctx, commit: existing };
    } else {
      await discardPartialFix(ctx, worktree);
      next = await settleFix(ctx, worktree, await deps.fixer({ issue, worktree }));
    }
    if (!isTerminal(next)) log.handoff('fixer', 'verifier', issue.key);
    return next;
  };

  const verify: StepFn = async (ctx) => {
    const worktree = requireValue(ctx.worktree, 'worktree');
    const result = await verifyLocal({ exec, shell: deps.shell, worktree, issue: ctx.issue, cfg, log });
    const next = { ...ctx, verify: result };
    return result.ok ? next : settle(next, 'rejected', result.reason ?? 'verify_failed');
  };

  const prBody = (ctx: IssueContext): string => {
    const { issue } = ctx;
    const where = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
    const stats = ctx.verify?.stats;
    const flaky = ctx.verify?.flaky
      ? ['', 'The tests failed once and passed when run again, so this PR needs a human look before it merges.']
      : [];
    return [
      `**Issue:** ${issue.key}`,
      `**Rule:** ${issue.rule}`,
      `**Location:** ${where}`,
      `**Intent:** ${issue.intent}`,
      `**Tirion summary:** ${ctx.fix?.summary || 'n/a'}`,
      `**Diff:** ${stats ? `${stats.files.join(', ')} (${stats.changedLines} changed lines)` : 'n/a'}`,
      ...flaky,
      '',
      'Opened by Night Crew. The fix was written by Tirion; this PR merges only if tests and the SonarQube quality gate pass.',
    ].join('\n');
  };

  const pushPr: StepFn = async (ctx) => {
    const { issue } = ctx;
    const worktree = requireValue(ctx.worktree, 'worktree');
    const branch = branchFor(issue.key);
    await pushBranch(exec, worktree, branch);
    const ref = await ensurePr(exec, {
      repo: cfg.target.repo,
      branch,
      base: cfg.target.defaultBranch,
      title: `fix(sonar): ${issue.message} (${issue.rule})`.slice(0, TITLE_MAX),
      body: prBody(ctx),
    });
    const entry = ledger.get(issue.key);
    if (entry) ledger.upsert({ ...entry, prUrl: ref.url, prNumber: ref.number });
    return { ...ctx, pr: { number: ref.number, url: ref.url } };
  };

  const gate: StepFn = async (ctx) => {
    const pr = requireValue(ctx.pr, 'pr');
    const status = await awaitGate({
      gate: (n) => deps.sonar.prGate(n),
      pr: pr.number,
      timeoutMs: cfg.limits.gateTimeoutMin * 60_000,
      pollMs: deps.gatePollMs ?? 30_000,
      sleep: deps.sleep,
    });
    log.handoff('verifier', 'manager', ctx.issue.key, { gate: status });
    return { ...ctx, gate: status };
  };

  const needsHuman = async (ctx: IssueContext, reason: string): Promise<IssueContext> => {
    const pr = requireValue(ctx.pr, 'pr');
    try {
      await labelPr(exec, cfg.target.repo, pr.number, NEEDS_HUMAN_LABEL);
    } catch (err) {
      log.log({ agent: 'manager', event: 'label_failed', issue: ctx.issue.key, detail: { error: errorMessage(err) } });
    }
    return settle(ctx, 'needs_you', reason);
  };

  const merge = async (ctx: IssueContext): Promise<IssueContext> => {
    const pr = requireValue(ctx.pr, 'pr');
    const result = await mergePr(exec, cfg.target.repo, pr.number);
    return result === 'conflict' ? needsHuman(ctx, 'merge_conflict') : settle(ctx, 'merged');
  };

  const decide: StepFn = (ctx) => {
    if (ctx.gate === 'ERROR') return needsHuman(ctx, 'quality_gate_failed');
    if (ctx.gate !== 'OK') return needsHuman(ctx, 'gate_timeout');
    if (ctx.verify?.flaky) return needsHuman(ctx, 'tests_flaky');
    return ctx.issue.autoMergeEligible ? merge(ctx) : needsHuman(ctx, 'rule_needs_review');
  };

  const record: StepFn = async (ctx) => {
    const { issue } = ctx;
    const status = ctx.status ?? 'rejected';
    if (!ledger.get(issue.key)) {
      ledger.upsert({
        key: issue.key,
        rule: issue.rule,
        file: issue.file,
        message: issue.message,
        status: 'queued',
        attempts: 0,
      });
    }
    const prPatch = ctx.pr ? { prUrl: ctx.pr.url, prNumber: ctx.pr.number } : {};
    const entry =
      status === 'deferred'
        ? ledger.defer(issue.key, ctx.reason ?? 'deferred', prPatch)
        : ledger.transition(issue.key, status, {
            ...(ctx.reason === undefined ? {} : { reason: ctx.reason }),
            ...prPatch,
          });
    if (ctx.worktree) await removeWorktree(exec, cfg.target.dir, ctx.worktree);
    log.log({
      agent: 'manager',
      event: 'issue_done',
      issue: issue.key,
      detail: { status: entry.status, reason: entry.reason, pr: ctx.pr?.url, ...failureDetail(ctx, entry.status) },
    });
    return settle(ctx, entry.status, entry.reason);
  };

  return {
    claim: { description: 'Claim the issue in the ledger.', run: claim },
    prepare_worktree: { description: 'Create the git worktree for the issue.', run: prepare },
    fix: { description: 'Let Tirion fix the issue and commit the change.', run: fix },
    verify_local: { description: 'Run the local guards and tests.', run: verify },
    push_pr: { description: 'Push the branch and open the pull request.', run: pushPr },
    await_gate: { description: 'Wait for the SonarQube quality gate.', run: gate },
    decide: { description: 'Merge or flag the pull request for a human.', run: decide },
    record: { description: 'Record the outcome and clean up.', run: record, always: true },
  };
}

function buildTool(name: StepName, spec: StepSpec, deps: CrewDeps): ToolDefinition {
  return tool({
    name,
    description: spec.description,
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { idempotent: true },
    execute: async (input: JsonObject) => {
      const ctx = readContext(input);
      if (!spec.always && isTerminal(ctx)) return toJson(ctx);
      const issue = ctx.issue.key;
      deps.log.log({ agent: 'manager', event: 'step_started', issue, step: name });
      try {
        return toJson(await spec.run(ctx));
      } catch (err) {
        const message = errorMessage(err);
        deps.log.log({ agent: 'manager', event: 'step_error', issue, step: name, detail: { error: message } });
        return toJson(settle(ctx, 'deferred', `error:${message}`));
      }
    },
  }) as ToolDefinition;
}

export function createIssueTools(deps: CrewDeps): Record<StepName, ToolDefinition> {
  const steps = createSteps(deps);
  const entries = (Object.keys(steps) as StepName[]).map((name) => [name, buildTool(name, steps[name], deps)]);
  return Object.fromEntries(entries) as Record<StepName, ToolDefinition>;
}
