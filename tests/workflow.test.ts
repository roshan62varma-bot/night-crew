import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { FixResult } from '../src/agents/fixer.js';
import type { TriagedIssue } from '../src/agents/triage.js';
import { loadConfig } from '../src/config.js';
import type { LogEvent, Logger } from '../src/log.js';
import { realExec, mustExec, type Exec, type ExecResult } from '../src/ops/exec.js';
import { branchFor, commitAll, commitTag } from '../src/ops/git.js';
import { Ledger } from '../src/state/ledger.js';
import type { GateStatus } from '../src/sonar/client.js';
import { describeResume, pendingCheckpoints, checkpointSaver } from '../src/workflow/checkpoints.js';
import { readContext } from '../src/workflow/context.js';
import type { CrewDeps } from '../src/workflow/deps.js';
import {
  ISSUE_STEPS,
  buildIssueWorkflow,
  resumeIssue,
  runIssue,
  type WorkflowHooks,
} from '../src/workflow/issue-workflow.js';

// Real git is slow on some Windows machines; each test here runs several git processes.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await mustExec(realExec, 'git', args, { cwd })).stdout.trim();

function probe(fn: (dir: string) => boolean | Promise<boolean>): Promise<boolean> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-probe-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .catch(() => false)
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

const gitReady = await probe(async (dir) => {
  const repo = path.join(dir, 'r');
  await mustExec(realExec, 'git', ['init', '-q', repo]);
  return (await realExec('git', ['ls-remote', repo])).code === 0;
});
const canJunction = await probe((dir) => {
  fs.symlinkSync(dir, path.join(dir, 'j'), 'junction');
  return true;
});

const issue: TriagedIssue = {
  key: 'AX1',
  rule: 'typescript:S7773',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: 'p:src/x.ts',
  file: 'src/x.ts',
  line: 1,
  message: 'Prefer Number.parseInt',
  intent: 'Use Number.parseInt',
  autoMergeEligible: true,
  rank: 1,
};

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

interface Env {
  deps: CrewDeps;
  events: LogEvent[];
  ghCalls: string[][];
  fixer: ReturnType<typeof vi.fn>;
  onRateLimited: ReturnType<typeof vi.fn>;
  ledger: Ledger;
  root: string;
  workDir: string;
  checkpointDir: string;
}

function fixedFile(worktree: string): string {
  const file = path.join(worktree, 'src', 'x.ts');
  fs.writeFileSync(file, 'const n = Number.parseInt("1", 10);\n');
  return file;
}

const changed = (worktree: string): FixResult => {
  fixedFile(worktree);
  return {
    status: 'changed',
    summary: 'Replaced parseInt',
    model: 'm',
    changedFiles: ['src/x.ts'],
    durationMs: 1,
  };
};

function fakeLogger(events: LogEvent[], dir: string): Logger {
  const push = (e: Omit<LogEvent, 'ts' | 'shift'>): void => {
    events.push({ ...e, ts: new Date().toISOString(), shift: 's' });
  };
  return {
    dir,
    log: push,
    handoff: (from, to, key, detail) => {
      push({ agent: from, event: 'handoff', issue: key, detail: { from, to, ...detail } });
    },
  };
}

/** gh answers from memory; git (and anything else) goes to the real executable. */
function fakeExec(ghCalls: string[][], mergeable: string): Exec {
  let created = false;
  return (cmd, args, opts) => {
    if (cmd !== 'gh') return realExec(cmd, args, opts);
    ghCalls.push(args);
    const [a, b] = args;
    if (a === 'pr' && b === 'list') {
      return Promise.resolve(ok(created ? '[{"number":7,"url":"https://github.com/o/r/pull/7"}]' : '[]'));
    }
    if (a === 'pr' && b === 'create') {
      created = true;
      return Promise.resolve(ok('https://github.com/o/r/pull/7\n'));
    }
    if (a === 'pr' && b === 'view') {
      return Promise.resolve(ok(`{"state":"OPEN","mergeable":"${mergeable}"}`));
    }
    return Promise.resolve(ok());
  };
}

describe.skipIf(!gitReady || !canJunction)('issue workflow', () => {
  let root: string;
  let repoDir: string;
  let fixerImpl: (o: { worktree: string }) => Promise<FixResult>;
  let gateStatus: GateStatus;
  let mergeable: string;
  let testsPass: boolean;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-wf-'));
    const origin = path.join(root, 'origin.git');
    repoDir = path.join(root, 'repo');
    const seed = path.join(root, 'seed');
    await mustExec(realExec, 'git', ['-c', 'init.defaultBranch=main', 'init', seed]);
    await git(seed, 'config', 'user.name', 'Tester');
    await git(seed, 'config', 'user.email', 'tester@example.com');
    fs.mkdirSync(path.join(seed, 'src'));
    fs.writeFileSync(path.join(seed, 'src', 'x.ts'), 'const n = parseInt("1", 10);\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-m', 'initial');
    await git(seed, 'branch', '-M', 'main');
    await mustExec(realExec, 'git', ['clone', '--bare', seed, origin]);
    await mustExec(realExec, 'git', ['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    await mustExec(realExec, 'git', ['clone', origin, repoDir]);
    fs.mkdirSync(path.join(repoDir, 'node_modules'));
    fixerImpl = ({ worktree }) => Promise.resolve(changed(worktree));
    gateStatus = 'OK';
    mergeable = 'MERGEABLE';
    testsPass = true;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeEnv(overrides: Partial<CrewDeps> = {}, eligible = true): Env & { issue: TriagedIssue } {
    const events: LogEvent[] = [];
    const ghCalls: string[][] = [];
    const cfg = loadConfig(
      {
        SONAR_TOKEN: 't',
        SONAR_ORG: 'o',
        SONAR_PROJECT_KEY: 'p',
        TARGET_REPO: 'o/r',
        TARGET_DIR: repoDir,
        TARGET_DEFAULT_BRANCH: 'main',
      },
      root,
    );
    const ledger = new Ledger(path.join(root, 'ledger.json'));
    const fixer = vi.fn((o: { issue: TriagedIssue; worktree: string }) => fixerImpl(o));
    const onRateLimited = vi.fn();
    const deps: CrewDeps = {
      cfg,
      ledger,
      sonar: { prGate: () => Promise.resolve(gateStatus) },
      exec: fakeExec(ghCalls, mergeable),
      shell: () => Promise.resolve({ code: testsPass ? 0 : 1, stdout: 'out', stderr: '', timedOut: false }),
      log: fakeLogger(events, root),
      fixer,
      onRateLimited,
      sleep: () => Promise.resolve(),
      gatePollMs: 1,
      ...overrides,
    };
    return {
      deps,
      events,
      ghCalls,
      fixer,
      onRateLimited,
      ledger,
      root,
      workDir: cfg.paths.work,
      checkpointDir: path.join(cfg.paths.state, 'checkpoints'),
      issue: { ...issue, autoMergeEligible: eligible },
    };
  }

  const stepCount = (events: LogEvent[], step: string): number =>
    events.filter((e) => e.event === 'step_started' && e.step === step).length;

  const remoteBranchExists = async (key: string): Promise<boolean> =>
    (await git(repoDir, 'ls-remote', '--heads', 'origin', branchFor(key))) !== '';

  it('happy path merges and runs every step exactly once', async () => {
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'merged', prUrl: 'https://github.com/o/r/pull/7' });
    for (const step of ISSUE_STEPS) expect(stepCount(env.events, step), step).toBe(1);
    expect(env.fixer).toHaveBeenCalledTimes(1);
    const entry = env.ledger.get('AX1');
    expect(entry).toMatchObject({ status: 'merged', prNumber: 7, attempts: 1 });
    expect(entry?.prUrl).toBe('https://github.com/o/r/pull/7');
    expect(await remoteBranchExists('AX1')).toBe(true);
    expect(env.ghCalls.some((c) => c[0] === 'pr' && c[1] === 'merge')).toBe(true);
    expect(fs.existsSync(path.join(env.workDir, 'AX1'))).toBe(false);
    const saved = JSON.parse(fs.readFileSync(path.join(env.checkpointDir, 'AX1.json'), 'utf8')) as {
      checkpoint: AgentWorkflowCheckpoint;
    };
    expect(saved.checkpoint.phase).toBe('finished');
    expect(pendingCheckpoints(env.checkpointDir)).toEqual([]);
    expect(fs.readFileSync(path.join(env.checkpointDir, 'checkpoints.jsonl'), 'utf8')).toContain('"key":"AX1"');
    const handoffs = env.events.filter((e) => e.event === 'handoff').map((e) => e.detail?.to);
    expect(handoffs).toEqual(['fixer', 'verifier', 'manager']);
    const commitMsg = await git(repoDir, 'log', '-1', '--format=%B', `origin/${branchFor('AX1')}`);
    expect(commitMsg).toContain('fix(sonar): typescript:S7773 in src/x.ts [nightcrew AX1]');
    expect(commitMsg).toContain('Fixed by Tirion (Night Crew, Omega workflow).');
    const create = env.ghCalls.find((c) => c[1] === 'create');
    expect(create?.[create.indexOf('--title') + 1]).toBe('fix(sonar): Prefer Number.parseInt (typescript:S7773)');
    const body = create?.[create.indexOf('--body') + 1] ?? '';
    expect(body).toContain('AX1');
    expect(body).toContain('src/x.ts:1');
    expect(body).toContain('Replaced parseInt');
    expect(body).toContain('Opened by Night Crew.');
  });

  it('resumes after an in-process crash without re-running finished steps', async () => {
    const env = makeEnv();
    let crashed = false;
    const hooks: WorkflowHooks = {
      afterCheckpoint: (ck) => {
        if (!crashed && ck.completedNodeIds.includes('prepare_worktree')) {
          crashed = true;
          throw new Error('simulated crash');
        }
      },
    };
    await expect(runIssue(env.deps, env.issue, hooks)).rejects.toThrow();
    const [saved, ...rest] = pendingCheckpoints(env.checkpointDir);
    expect(rest).toEqual([]);
    expect(describeResume(saved!.checkpoint)).toEqual({ nextStep: 'fix', stepIndex: 3, total: 8 });
    expect(env.fixer).not.toHaveBeenCalled();

    const outcome = await resumeIssue(env.deps, saved!);
    expect(outcome).toMatchObject({ key: 'AX1', status: 'merged', resumedFrom: 'fix' });
    expect(stepCount(env.events, 'prepare_worktree')).toBe(1);
    expect(stepCount(env.events, 'claim')).toBe(1);
    expect(env.fixer).toHaveBeenCalledTimes(1);
    expect(env.ledger.get('AX1')?.status).toBe('merged');
    expect(env.events.find((e) => e.event === 'resumed_from')).toMatchObject({
      issue: 'AX1',
      step: 'fix',
      detail: { stepIndex: 3, total: 8 },
    });
    expect(pendingCheckpoints(env.checkpointDir)).toEqual([]);
  });

  it('reuses an existing nightcrew commit on resume with zero fixer calls', async () => {
    const env = makeEnv();
    let crashed = false;
    const hooks: WorkflowHooks = {
      afterCheckpoint: (ck) => {
        if (!crashed && ck.completedNodeIds.includes('prepare_worktree')) {
          crashed = true;
          throw new Error('simulated crash');
        }
      },
    };
    await expect(runIssue(env.deps, env.issue, hooks)).rejects.toThrow();
    const worktree = path.join(env.workDir, 'AX1');
    fixedFile(worktree);
    const sha = await commitAll(realExec, worktree, `earlier fix ${commitTag('AX1')}`);
    const [saved] = pendingCheckpoints(env.checkpointDir);
    expect(describeResume(saved!.checkpoint).nextStep).toBe('fix');

    const outcome = await resumeIssue(env.deps, saved!);
    expect(outcome.status).toBe('merged');
    expect(env.fixer).not.toHaveBeenCalled();
    expect(env.events.find((e) => e.event === 'fix_reused_commit')?.detail).toEqual({ commit: sha });
    expect(await git(repoDir, 'rev-parse', `origin/${branchFor('AX1')}`)).toBe(sha);
  });

  it('a resumed fix step discards half-finished edits so the commit holds only the new fix', async () => {
    const env = makeEnv();
    let crashed = false;
    const hooks: WorkflowHooks = {
      afterCheckpoint: (ck) => {
        if (!crashed && ck.completedNodeIds.includes('prepare_worktree')) {
          crashed = true;
          throw new Error('simulated crash');
        }
      },
    };
    await expect(runIssue(env.deps, env.issue, hooks)).rejects.toThrow();
    const worktree = path.join(env.workDir, 'AX1');
    fs.writeFileSync(path.join(worktree, 'src', 'x.ts'), '// partial edit\n');
    fs.writeFileSync(path.join(worktree, 'partial.txt'), 'half done\n');
    const [saved] = pendingCheckpoints(env.checkpointDir);

    const outcome = await resumeIssue(env.deps, saved!);
    expect(outcome.status).toBe('merged');
    expect(env.fixer).toHaveBeenCalledTimes(1);
    const discarded = env.events.find((e) => e.event === 'partial_fix_discarded');
    expect(discarded?.detail?.files).toEqual(expect.arrayContaining(['src/x.ts', 'partial.txt']));
    const branch = `origin/${branchFor('AX1')}`;
    expect(await git(repoDir, 'diff', '--name-only', 'origin/main', branch)).toBe('src/x.ts');
    const content = await git(repoDir, 'show', `${branch}:src/x.ts`);
    expect(content).toBe('const n = Number.parseInt("1", 10);');
    expect(content).not.toContain('partial edit');
  });

  it('runs the target setup command in the worktree before Tirion starts', async () => {
    const order: string[] = [];
    const shell = vi.fn((_cmd: string, o: { cwd: string }) => {
      order.push(`shell:${o.cwd}`);
      return Promise.resolve(ok());
    });
    fixerImpl = ({ worktree }) => {
      order.push('fixer');
      return Promise.resolve(changed(worktree));
    };
    const env = makeEnv({ shell });
    env.deps.cfg.target.setupCommand = 'npm run gen';
    await runIssue(env.deps, env.issue);
    const worktree = path.join(env.workDir, 'AX1');
    expect(shell.mock.calls[0]?.[0]).toBe('npm run gen');
    expect(order.slice(0, 2)).toEqual([`shell:${worktree}`, 'fixer']);
  });

  it('defers with setup_failed and never starts Tirion when the setup command fails', async () => {
    const shell = () => Promise.resolve({ code: 2, stdout: 'gen out', stderr: 'gen broke', timedOut: false });
    const env = makeEnv({ shell });
    env.deps.cfg.target.setupCommand = 'npm run gen';
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toMatchObject({ key: 'AX1', status: 'deferred', reason: 'setup_failed' });
    expect(env.fixer).not.toHaveBeenCalled();
    expect(env.ledger.get('AX1')).toMatchObject({ status: 'deferred', reason: 'setup_failed' });
    const logged = env.events.find((e) => e.event === 'setup_failed');
    expect(String(logged?.detail?.outputTail)).toContain('gen broke');
    expect(fs.existsSync(path.join(env.workDir, 'AX1'))).toBe(false);
  });

  it('a clean worktree logs no partial_fix_discarded event', async () => {
    const env = makeEnv();
    await runIssue(env.deps, env.issue);
    expect(env.events.some((e) => e.event === 'partial_fix_discarded')).toBe(false);
  });

  it('builds a resumed worktree from the pushed branch', async () => {
    const env = makeEnv();
    let crashed = false;
    const hooks: WorkflowHooks = {
      afterCheckpoint: (ck) => {
        if (!crashed && ck.completedNodeIds.includes('push_pr')) {
          crashed = true;
          throw new Error('crash after push');
        }
      },
    };
    await expect(runIssue(env.deps, env.issue, hooks)).rejects.toThrow();
    const [saved] = pendingCheckpoints(env.checkpointDir);
    expect(describeResume(saved!.checkpoint).nextStep).toBe('await_gate');
    // lose the local worktree and branch: resume must start from the pushed commit
    await realExec('git', ['-C', repoDir, 'worktree', 'remove', '--force', path.join(env.workDir, 'AX1')]);
    const remoteSha = await git(repoDir, 'ls-remote', '--heads', 'origin', branchFor('AX1'));
    expect(remoteSha).not.toBe('');
    const rerun = makeEnv();
    await runIssue(rerun.deps, { ...env.issue, key: 'AX1' }, undefined);
    expect(rerun.fixer).not.toHaveBeenCalled();
    expect(stepCount(rerun.events, 'fix')).toBe(1);
    expect(rerun.events.some((e) => e.event === 'fix_reused_commit')).toBe(true);
  });

  it('no_change ends without pushing', async () => {
    fixerImpl = () =>
      Promise.resolve({ status: 'no_change', summary: '', model: 'm', changedFiles: [], durationMs: 1 });
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'no_change' });
    expect(await remoteBranchExists('AX1')).toBe(false);
    expect(env.ghCalls).toEqual([]);
    expect(env.ledger.get('AX1')?.status).toBe('no_change');
  });

  it('a "changed" fix that leaves nothing to commit is no_change', async () => {
    fixerImpl = () =>
      Promise.resolve({ status: 'changed', summary: '', model: 'm', changedFiles: [], durationMs: 1 });
    const env = makeEnv();
    expect((await runIssue(env.deps, env.issue)).status).toBe('no_change');
  });

  it.each([
    ['failed', 'tirion_failed'],
    ['timed_out', 'tirion_timed_out'],
  ] as const)('a %s fix is deferred (not rejected) with reason %s and logs why', async (status, reason) => {
    fixerImpl = () => Promise.resolve({ status, summary: 'Tirion said no', model: 'm', changedFiles: [], durationMs: 1 });
    const env = makeEnv();
    expect(await runIssue(env.deps, env.issue)).toEqual({ key: 'AX1', status: 'deferred', reason });
    expect(env.ledger.get('AX1')).toMatchObject({ status: 'deferred', reason, attempts: 1 });
    expect(env.events.find((e) => e.event === 'issue_done')?.detail).toMatchObject({
      status: 'deferred',
      reason,
      tirionSummary: 'Tirion said no',
    });
  });

  it('gives up with a rejection once the issue was attempted 3 times', async () => {
    fixerImpl = () => Promise.resolve({ status: 'failed', summary: 's', model: 'm', changedFiles: [], durationMs: 1 });
    const env = makeEnv();
    env.ledger.upsert({
      key: 'AX1',
      rule: issue.rule,
      file: issue.file,
      message: issue.message,
      status: 'deferred',
      attempts: 2,
    });
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'rejected', reason: 'gave_up_after_3_attempts: tirion_failed' });
    expect(env.ledger.get('AX1')).toMatchObject({ status: 'rejected', attempts: 3 });
  });

  it('a rate-limited deferral does not use up an attempt', async () => {
    fixerImpl = () =>
      Promise.resolve({ status: 'rate_limited', summary: '', model: 'm', changedFiles: [], durationMs: 1 });
    const env = makeEnv();
    env.ledger.upsert({
      key: 'AX1',
      rule: issue.rule,
      file: issue.file,
      message: issue.message,
      status: 'deferred',
      attempts: 2,
    });
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'deferred', reason: 'tirion_rate_limited' });
    expect(env.ledger.get('AX1')?.attempts).toBe(2);
  });

  it('verify failure is rejected and nothing is pushed', async () => {
    testsPass = false;
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'rejected', reason: 'tests_failed' });
    expect(env.events.find((e) => e.event === 'issue_done')?.detail).toMatchObject({
      reason: 'tests_failed',
      testOutputTail: expect.stringContaining('out') as unknown,
    });
    expect(await remoteBranchExists('AX1')).toBe(false);
    expect(stepCount(env.events, 'push_pr')).toBe(0);
  });

  it('tests that only passed on the re-run need you with tests_flaky, even for an auto-merge rule', async () => {
    const env = makeEnv();
    let runs = 0;
    const shell: CrewDeps['shell'] = () => {
      runs += 1;
      return Promise.resolve({ code: runs === 1 ? 1 : 0, stdout: 'flaky out', stderr: '', timedOut: false });
    };
    const outcome = await runIssue({ ...env.deps, shell }, env.issue);
    expect(outcome).toMatchObject({ status: 'needs_you', reason: 'tests_flaky' });
    expect(env.ledger.get('AX1')).toMatchObject({ status: 'needs_you', reason: 'tests_flaky' });
    expect(env.events.some((e) => e.event === 'tests_rerun' && e.detail?.passed === true)).toBe(true);
    expect(env.ghCalls.some((c) => c[1] === 'merge')).toBe(false);
    expect(env.ghCalls.some((c) => c.includes('--add-label'))).toBe(true);
    const create = env.ghCalls.find((c) => c[1] === 'create');
    expect(create?.[create.indexOf('--body') + 1]).toContain('The tests failed once and passed when run again');
  });

  it('a retried issue does not carry the reason of its earlier attempt', async () => {
    const env = makeEnv();
    env.ledger.upsert({
      key: 'AX1',
      rule: issue.rule,
      file: issue.file,
      message: issue.message,
      status: 'deferred',
      attempts: 1,
      reason: 'tirion_rate_limited',
    });
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome.status).toBe('merged');
    expect(outcome.reason).toBeUndefined();
    expect(env.ledger.get('AX1')?.reason).toBeUndefined();
    const done = env.events.find((e) => e.event === 'issue_done');
    expect(done?.detail?.reason).toBeUndefined();
  });

  it('gate ERROR needs you and labels the PR', async () => {
    gateStatus = 'ERROR';
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toMatchObject({ status: 'needs_you', reason: 'quality_gate_failed' });
    const label = env.ghCalls.find((c) => c.includes('--add-label'));
    expect(label).toContain('needs-human');
    expect(env.ghCalls.some((c) => c[1] === 'merge')).toBe(false);
  });

  it('gate that stays PENDING needs you with gate_timeout', async () => {
    gateStatus = 'PENDING';
    const env = makeEnv();
    const cfg = { ...env.deps.cfg, limits: { ...env.deps.cfg.limits, gateTimeoutMin: 0.00001 } };
    const outcome = await runIssue({ ...env.deps, cfg }, env.issue);
    expect(outcome).toMatchObject({ status: 'needs_you', reason: 'gate_timeout' });
  });

  it('a non-eligible rule with gate OK needs you', async () => {
    const env = makeEnv({}, false);
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toMatchObject({ status: 'needs_you', reason: 'rule_needs_review' });
    expect(env.ghCalls.some((c) => c.includes('--add-label'))).toBe(true);
    expect(env.ghCalls.some((c) => c[1] === 'merge')).toBe(false);
  });

  it('a merge conflict needs you', async () => {
    mergeable = 'CONFLICTING';
    const env = makeEnv();
    expect(await runIssue(env.deps, env.issue)).toMatchObject({
      status: 'needs_you',
      reason: 'merge_conflict',
    });
  });

  it('a label failure is logged but still needs you', async () => {
    gateStatus = 'ERROR';
    const env = makeEnv();
    const exec: Exec = (cmd, args, opts) =>
      cmd === 'gh' && args[0] === 'pr' && args[1] === 'edit'
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'nope', timedOut: false })
        : env.deps.exec(cmd, args, opts);
    const outcome = await runIssue({ ...env.deps, exec }, env.issue);
    expect(outcome.status).toBe('needs_you');
    expect(env.events.some((e) => e.event === 'label_failed')).toBe(true);
  });

  it('rate_limited is deferred and reported', async () => {
    fixerImpl = () =>
      Promise.resolve({
        status: 'rate_limited',
        summary: '',
        model: 'm',
        changedFiles: [],
        durationMs: 1,
        retryAfterSec: 600,
      });
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome).toEqual({ key: 'AX1', status: 'deferred', reason: 'tirion_rate_limited' });
    expect(env.onRateLimited).toHaveBeenCalledWith(600);
    expect(env.ledger.get('AX1')?.status).toBe('deferred');
  });

  it('a throwing fixer is deferred with an error reason and the shift continues', async () => {
    fixerImpl = () => Promise.reject(new Error('boom'));
    const env = makeEnv();
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome.status).toBe('deferred');
    expect(outcome.reason).toBe('error:boom');
    expect(env.events.find((e) => e.event === 'step_error')).toMatchObject({ step: 'fix' });
    expect(env.ledger.get('AX1')).toMatchObject({ status: 'deferred', reason: 'error:boom' });
    expect(fs.existsSync(path.join(env.workDir, 'AX1'))).toBe(false);
  });

  it('skips everything when the ledger already has the issue as done', async () => {
    const env = makeEnv();
    env.ledger.upsert({
      key: 'AX1',
      rule: issue.rule,
      file: issue.file,
      message: issue.message,
      status: 'merged',
      attempts: 1,
      reason: undefined,
    });
    const outcome = await runIssue(env.deps, env.issue);
    expect(outcome.status).toBe('merged');
    expect(env.fixer).not.toHaveBeenCalled();
    expect(stepCount(env.events, 'prepare_worktree')).toBe(0);
    expect(stepCount(env.events, 'record')).toBe(1);
  });

  it('buildIssueWorkflow exposes the checkpoint directory under the state dir', () => {
    const env = makeEnv();
    const built = buildIssueWorkflow(env.deps, env.issue);
    expect(built.checkpointDir).toBe(env.checkpointDir);
  });
});

describe('workflow context', () => {
  it('readContext unwraps envelopes, JSON strings and plain contexts', () => {
    expect(readContext({ issue }).issue.key).toBe('AX1');
    expect(readContext({ content: { issue, status: 'merged' } }).status).toBe('merged');
    expect(readContext({ content: JSON.stringify({ issue }) }).issue.key).toBe('AX1');
    expect(readContext(JSON.stringify({ issue })).issue.key).toBe('AX1');
  });

  it('readContext throws without an issue', () => {
    expect(() => readContext({})).toThrow(/no issue/);
    expect(() => readContext({ content: 'plain text' })).toThrow(/no issue/);
    expect(() => readContext(undefined)).toThrow(/no issue/);
    expect(() => readContext({ content: [1] })).toThrow(/no issue/);
  });
});

function checkpoint(
  phase: AgentWorkflowCheckpoint['phase'],
  completed: string[],
  next: string[],
  superstep = completed.length - 1,
): AgentWorkflowCheckpoint {
  return {
    id: `ck-${superstep}`,
    phase,
    superstep,
    createdAt: '2026-12-19T00:00:00.000Z',
    completedNodeIds: completed,
    scheduledNodeIds: next,
    matchedEdgeIds: [],
    nextNodeIds: next,
    state: {},
  };
}

describe('checkpoints', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-ck-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('describeResume reports the next step, its position and the total', () => {
    expect(describeResume(checkpoint('after_superstep', ['input', 'claim', 'prepare_worktree'], ['fix']))).toEqual({
      nextStep: 'fix',
      stepIndex: 3,
      total: 8,
    });
    expect(describeResume(checkpoint('after_superstep', ['input'], ['claim']))).toEqual({
      nextStep: 'claim',
      stepIndex: 1,
      total: 8,
    });
    expect(describeResume(checkpoint('after_superstep', ['record'], ['final']))).toEqual({
      nextStep: 'final',
      stepIndex: 8,
      total: 8,
    });
    expect(describeResume(checkpoint('finished', ['final'], []))).toEqual({
      nextStep: 'final',
      stepIndex: 8,
      total: 8,
    });
  });

  it('checkpointSaver writes the file atomically, appends history and logs', () => {
    const events: LogEvent[] = [];
    const save = checkpointSaver(dir, issue, fakeLogger(events, dir), () => new Date('2026-12-19T01:00:00Z'));
    save(checkpoint('after_superstep', ['input', 'claim'], ['prepare_worktree']));
    const file = path.join(dir, 'AX1.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { key: string; savedAt: string };
    expect(saved).toMatchObject({ key: 'AX1', savedAt: '2026-12-19T01:00:00.000Z' });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    save(checkpoint('after_superstep', ['input', 'claim', 'prepare_worktree'], ['fix']));
    const lines = fs.readFileSync(path.join(dir, 'checkpoints.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      agent: 'manager',
      event: 'checkpoint',
      issue: 'AX1',
      step: 'prepare_worktree',
      detail: { superstep: 2, next: ['fix'] },
    });
  });

  it('pendingCheckpoints lists unfinished runs oldest first and skips finished and broken files', () => {
    expect(pendingCheckpoints(path.join(dir, 'missing'))).toEqual([]);
    const log = fakeLogger([], dir);
    const at = (iso: string) => () => new Date(iso);
    const issueB = { ...issue, key: 'B/2' };
    const issueC = { ...issue, key: 'C3' };
    checkpointSaver(dir, issue, log, at('2026-12-19T03:00:00Z'))(checkpoint('after_superstep', ['claim'], ['fix']));
    checkpointSaver(dir, issueB, log, at('2026-12-19T01:00:00Z'))(checkpoint('waiting', ['claim'], ['fix']));
    checkpointSaver(dir, issueC, log, at('2026-12-19T02:00:00Z'))(checkpoint('finished', ['final'], []));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'other.json'), '{"hello":1}');
    expect(pendingCheckpoints(dir).map((s) => s.key)).toEqual(['B/2', 'AX1']);
    expect(fs.existsSync(path.join(dir, 'B-2.json'))).toBe(true);
  });
});
