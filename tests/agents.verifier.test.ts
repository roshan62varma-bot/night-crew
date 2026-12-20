import { describe, it, expect, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import type { Logger } from '../src/log.js';
import type { Exec, ExecResult } from '../src/ops/exec.js';
import { awaitGate, verifyLocal, type ShellRun } from '../src/agents/verifier.js';
import type { TriagedIssue } from '../src/agents/triage.js';
import type { GateStatus } from '../src/sonar/client.js';

const issue: TriagedIssue = {
  key: 'AX1',
  rule: 'typescript:S7773',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: 'p:src/x.ts',
  file: 'src/x.ts',
  line: 3,
  message: 'm',
  intent: 'i',
  autoMergeEligible: true,
  rank: 1,
};

function makeCfg(env: Record<string, string> = {}): Config {
  return loadConfig(
    {
      SONAR_TOKEN: 't',
      SONAR_ORG: 'o',
      SONAR_PROJECT_KEY: 'p',
      TARGET_REPO: 'o/r',
      TARGET_DIR: 'C:\\target',
      TARGET_DEFAULT_BRANCH: 'main',
      ...env,
    },
    'C:\\root',
  );
}

const res = (code: number, stdout = '', stderr = ''): ExecResult => ({ code, stdout, stderr, timedOut: false });

/** Fake exec answering `git diff --numstat` with the given [added, deleted, file] rows. */
function numstatExec(rows: [number, number, string][]): Exec {
  const stdout = rows.map(([a, d, f]) => `${a}\t${d}\t${f}`).join('\n');
  return () => Promise.resolve(res(0, stdout));
}

function run(
  rows: [number, number, string][],
  shell: ShellRun,
  cfg: Config = makeCfg(),
) {
  return verifyLocal({ exec: numstatExec(rows), shell, worktree: 'wt', issue, cfg });
}

const fakeLog = (): Logger => ({ dir: 'd', log: vi.fn(), handoff: vi.fn() });

const passingShell = (): ShellRun => vi.fn(() => Promise.resolve(res(0)));

describe('verifyLocal', () => {
  it('ok path runs the test command in the worktree and reports stats', async () => {
    const shell = passingShell();
    const r = await run([[2, 1, 'src/x.ts']], shell);
    expect(r).toEqual({ ok: true, stats: { files: ['src/x.ts'], changedLines: 3 } });
    expect(shell).toHaveBeenCalledTimes(1);
    expect(shell).toHaveBeenCalledWith('npm test', { cwd: 'wt', timeoutMs: 15 * 60 * 1000 });
  });

  it.each([
    ['package.json', 'forbidden_path'],
    ['.github/workflows/ci.yml', 'forbidden_path'],
    ['src/x.test.ts', 'forbidden_path'],
    ['src\\__tests__\\a.ts', 'forbidden_path'],
    ['src/other.ts', 'touched_other_file'],
  ])('rejects %s as %s without running anything', async (file, reason) => {
    const shell = passingShell();
    const r = await run([[1, 1, file]], shell);
    expect(r).toMatchObject({ ok: false, reason });
    expect(shell).not.toHaveBeenCalled();
  });

  it('forbidden_path wins over touched_other_file', async () => {
    const r = await run(
      [
        [1, 1, 'src/other.ts'],
        [1, 1, 'package-lock.json'],
      ],
      passingShell(),
    );
    expect(r.reason).toBe('forbidden_path');
  });

  it('flags too many files', async () => {
    // Only reachable when the issue's own file repeats; maxFiles 0 makes one file too many.
    const r = await run([[1, 1, 'src/x.ts']], passingShell(), makeCfg({ MAX_FILES: '1' }));
    expect(r.ok).toBe(true);
    const many = await verifyLocal({
      exec: numstatExec([
        [1, 1, 'src/x.ts'],
        [1, 1, 'src/x.ts'],
        [1, 1, 'src/x.ts'],
      ]),
      shell: passingShell(),
      worktree: 'wt',
      issue,
      cfg: makeCfg({ MAX_FILES: '2' }),
    });
    expect(many.reason).toBe('too_many_files');
  });

  it('flags too many changed lines', async () => {
    const r = await run([[40, 21, 'src/x.ts']], passingShell(), makeCfg({ MAX_CHANGED_LINES: '60' }));
    expect(r).toMatchObject({ ok: false, reason: 'too_many_lines' });
    expect(r.stats.changedLines).toBe(61);
  });

  it('runs a non-empty setup command first and reports setup_failed', async () => {
    const shell = vi.fn((cmd: string) => Promise.resolve(cmd === 'npm ci' ? res(1, 'ci out', 'ci err') : res(0)));
    const r = await run([[1, 1, 'src/x.ts']], shell, makeCfg({ TARGET_SETUP_COMMAND: 'npm ci' }));
    expect(r).toMatchObject({ ok: false, reason: 'setup_failed' });
    expect(r.testOutputTail).toContain('ci err');
    expect(shell).toHaveBeenCalledTimes(1);
    expect(shell).toHaveBeenCalledWith('npm ci', { cwd: 'wt', timeoutMs: 10 * 60 * 1000 });
  });

  it('runs setup then tests when both pass', async () => {
    const shell = passingShell();
    const r = await run([[1, 1, 'src/x.ts']], shell, makeCfg({ TARGET_SETUP_COMMAND: 'npm ci' }));
    expect(r.ok).toBe(true);
    expect(vi.mocked(shell).mock.calls.map((c) => c[0])).toEqual(['npm ci', 'npm test']);
  });

  it('tests_failed keeps at most the last 40 lines of stdout+stderr', async () => {
    const stdout = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const shell: ShellRun = () => Promise.resolve(res(1, stdout, 'stderr tail\n'));
    const r = await run([[1, 1, 'src/x.ts']], shell);
    expect(r).toMatchObject({ ok: false, reason: 'tests_failed' });
    const lines = (r.testOutputTail ?? '').split('\n');
    expect(lines).toHaveLength(40);
    expect(lines.at(-1)).toBe('stderr tail');
    expect(lines[0]).toBe('line 62');
  });

  it('re-runs failing tests once; a pass on the re-run is ok but flaky with the first run tail', async () => {
    const outputs = [res(1, 'first run failed'), res(0, 'second ok')];
    const shell: ShellRun = vi.fn(() => Promise.resolve(outputs.shift() ?? res(0)));
    const log = fakeLog();
    const r = await verifyLocal({
      exec: numstatExec([[1, 1, 'src/x.ts']]),
      shell,
      worktree: 'wt',
      issue,
      cfg: makeCfg(),
      log,
    });
    expect(r).toEqual({
      ok: true,
      flaky: true,
      testOutputTail: 'first run failed',
      stats: { files: ['src/x.ts'], changedLines: 2 },
    });
    expect(shell).toHaveBeenCalledTimes(2);
    expect(log.log).toHaveBeenCalledWith({
      agent: 'verifier',
      event: 'tests_rerun',
      issue: 'AX1',
      detail: { passed: true },
    });
  });

  it('tests_failed reports the second run tail when the re-run fails too', async () => {
    const outputs = [res(1, 'first run failed'), res(1, 'second run failed')];
    const shell: ShellRun = vi.fn(() => Promise.resolve(outputs.shift() ?? res(1)));
    const log = fakeLog();
    const r = await verifyLocal({
      exec: numstatExec([[1, 1, 'src/x.ts']]),
      shell,
      worktree: 'wt',
      issue,
      cfg: makeCfg(),
      log,
    });
    expect(r).toMatchObject({ ok: false, reason: 'tests_failed', testOutputTail: 'second run failed' });
    expect(r.flaky).toBeUndefined();
    expect(shell).toHaveBeenCalledTimes(2);
    expect(log.log).toHaveBeenCalledWith(expect.objectContaining({ event: 'tests_rerun', detail: { passed: false } }));
  });

  it('keeps short output whole', async () => {
    const shell: ShellRun = () => Promise.resolve(res(1, 'only line\n'));
    const r = await run([[1, 1, 'src/x.ts']], shell);
    expect(r.testOutputTail).toBe('only line');
  });
});

describe('awaitGate', () => {
  function clock() {
    let t = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => t,
      sleep: (ms: number) => {
        sleeps.push(ms);
        t += ms;
        return Promise.resolve();
      },
    };
  }

  it('polls PENDING three times then returns OK', async () => {
    const c = clock();
    const seq: GateStatus[] = ['PENDING', 'PENDING', 'PENDING', 'OK'];
    const gate = vi.fn(() => Promise.resolve(seq.shift() ?? 'OK'));
    const out = await awaitGate({ gate, pr: 7, timeoutMs: 100_000, pollMs: 1000, ...c });
    expect(out).toBe('OK');
    expect(c.sleeps).toEqual([1000, 1000, 1000]);
    expect(gate).toHaveBeenCalledWith(7);
  });

  it('returns ERROR immediately', async () => {
    const c = clock();
    const out = await awaitGate({ gate: () => Promise.resolve('ERROR'), pr: 1, timeoutMs: 5000, pollMs: 1000, ...c });
    expect(out).toBe('ERROR');
    expect(c.sleeps).toEqual([]);
  });

  it('returns PENDING after the timeout', async () => {
    const c = clock();
    const gate = vi.fn(() => Promise.resolve<GateStatus>('PENDING'));
    const out = await awaitGate({ gate, pr: 1, timeoutMs: 3000, pollMs: 1000, ...c });
    expect(out).toBe('PENDING');
    expect(c.sleeps).toEqual([1000, 1000, 1000]);
    expect(gate).toHaveBeenCalledTimes(4);
  });

  it('counts a thrown gate error as PENDING for that poll', async () => {
    const c = clock();
    const gate = vi
      .fn<(pr: number) => Promise<GateStatus>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce('OK');
    const out = await awaitGate({ gate, pr: 1, timeoutMs: 10_000, pollMs: 500, ...c });
    expect(out).toBe('OK');
    expect(c.sleeps).toEqual([500]);
  });

  it('uses real clock and sleep by default', async () => {
    const out = await awaitGate({ gate: () => Promise.resolve('PENDING'), pr: 1, timeoutMs: 20, pollMs: 5 });
    expect(out).toBe('PENDING');
  });
});
