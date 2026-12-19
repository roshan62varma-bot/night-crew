import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseTirionModel, markRateLimited, runShift, type ShiftDeps } from '../src/agents/manager.js';
import type { TriagedIssue } from '../src/agents/triage.js';
import { loadConfig, type Config } from '../src/config.js';
import { createLogger, type LogEvent, type Logger } from '../src/log.js';
import type { SonarIssue } from '../src/sonar/client.js';
import { readJson } from '../src/state/atomic.js';
import { Ledger } from '../src/state/ledger.js';
import { openShift, type ShiftState } from '../src/state/shift.js';
import type { SavedCheckpoint } from '../src/workflow/checkpoints.js';
import type { IssueOutcome } from '../src/workflow/issue-workflow.js';

const MIN = 60_000;
const START = new Date('2026-12-19T01:00:00Z');

const sonarIssue = (key: string, file = 'src/a.ts'): SonarIssue => ({
  key,
  rule: 'typescript:S7773',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: `p:${file}`,
  file,
  message: `message ${key}`,
});

const triaged = (i: SonarIssue, rank: number): TriagedIssue => ({
  ...i,
  intent: 'fix it',
  autoMergeEligible: true,
  rank,
});

const saved = (key: string): SavedCheckpoint =>
  ({ key, issue: triaged(sonarIssue(key), 1), checkpoint: { phase: 'running' }, savedAt: START.toISOString() }) as unknown as SavedCheckpoint;

function fakeLogger(events: LogEvent[], dir: string, now: () => Date): Logger {
  const push = (e: Omit<LogEvent, 'ts' | 'shift'>): void => {
    events.push({ ...e, ts: now().toISOString(), shift: 's' });
  };
  return {
    dir,
    log: push,
    handoff: (from, to, key, detail) => {
      push({ agent: from, event: 'handoff', issue: key, detail: { from, to, ...detail } });
    },
  };
}

interface Harness {
  deps: ShiftDeps;
  events: LogEvent[];
  ledger: Ledger;
  opened: { state: ShiftState; resumed: boolean };
  now: () => Date;
  dir: string;
  stopFile: string;
  shiftPath: string;
  calls: { scout: Date[]; runIssue: string[]; resume: string[]; order: string[] };
  report: ReturnType<typeof vi.fn>;
  run: () => Promise<ShiftState>;
}

describe('runShift', () => {
  let dir: string;
  let cfg: Config;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mgr-'));
    cfg = loadConfig(
      {
        SONAR_TOKEN: 't',
        SONAR_ORG: 'o',
        SONAR_PROJECT_KEY: 'p',
        TARGET_REPO: 'o/r',
        TARGET_DIR: dir,
        FIXES_PER_SHIFT: '3',
        COOLDOWN_SEC: '120',
      },
      dir,
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeHarness(
    o: {
      hours?: number;
      issues?: SonarIssue[];
      crashAfterMs?: number;
      start?: Date;
      overrides?: Partial<ShiftDeps>;
      logger?: (now: () => Date, state: ShiftState) => Logger;
    } = {},
  ): Harness {
    const start = o.start ?? START;
    const clock = { ms: start.getTime() };
    const now = (): Date => new Date(clock.ms);
    const shiftPath = path.join(dir, 'state', 'shift.json');
    let opened = openShift(shiftPath, o.hours ?? 1, now());
    if (o.crashAfterMs !== undefined) {
      clock.ms += o.crashAfterMs;
      opened = openShift(shiftPath, o.hours ?? 1, now());
    }
    const events: LogEvent[] = [];
    const ledger = new Ledger(path.join(dir, 'state', 'ledger.json'));
    const calls: Harness['calls'] = { scout: [], runIssue: [], resume: [], order: [] };
    const report = vi.fn(() => Promise.resolve());
    const issues = o.issues ?? [];
    const finish = (key: string, status: IssueOutcome['status']): IssueOutcome => {
      if (!ledger.get(key)) {
        ledger.upsert({ key, rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
      }
      ledger.transition(key, status);
      return { key, status };
    };
    const deps: ShiftDeps = {
      cfg,
      ledger,
      log: o.logger?.(now, opened.state) ?? fakeLogger(events, dir, now),
      shiftPath,
      stopFile: path.join(dir, 'STOP'),
      now,
      sleep: (ms) => {
        clock.ms += ms;
        return Promise.resolve();
      },
      scout: () => {
        calls.scout.push(now());
        calls.order.push('scout');
        return Promise.resolve(issues.filter((i) => !ledger.isDone(i.key)));
      },
      safety: (list) => ({ kept: list, dropped: [] }),
      triage: (list, max) =>
        Promise.resolve({ issues: list.slice(0, max).map((i, n) => triaged(i, n + 1)), usedFallback: false }),
      runIssue: (issue) => {
        calls.runIssue.push(issue.key);
        calls.order.push(`run:${issue.key}`);
        return Promise.resolve(finish(issue.key, 'merged'));
      },
      resumeIssue: (s) => {
        calls.resume.push(s.key);
        calls.order.push(`resume:${s.key}`);
        return Promise.resolve(finish(s.key, 'merged'));
      },
      pending: () => [],
      watch: () => Promise.resolve(),
      issueCount: () => Promise.resolve(42),
      report,
      ...o.overrides,
    };
    return {
      deps,
      events,
      ledger,
      opened,
      now,
      dir,
      stopFile: deps.stopFile,
      shiftPath,
      calls,
      report,
      run: () => runShift(deps, opened),
    };
  }

  const names = (h: Harness): string[] => h.events.map((e) => e.event);
  const find = (h: Harness, event: string): LogEvent | undefined => h.events.find((e) => e.event === event);

  it('ends at endsAt, finishes the shift and calls report exactly once', async () => {
    const h = makeHarness({ hours: 1 });
    const final = await h.run();
    expect(h.now().toISOString()).toBe(final.endsAt);
    expect(final.finished).toBe(true);
    expect(find(h, 'shift_started')).toBeDefined();
    expect(find(h, 'shift_finished')?.detail).toMatchObject({ reason: 'time_up' });
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report).toHaveBeenCalledWith(final);
    expect(readJson<ShiftState | null>(h.shiftPath, null)?.finished).toBe(true);
  });

  it('records the Sonar count before the shift, and survives an error from Sonar', async () => {
    const ok = makeHarness({ hours: 0.01 });
    expect((await ok.run()).sonarBefore).toBe(42);

    const failing = makeHarness({
      hours: 0.01,
      overrides: { issueCount: () => Promise.reject(new Error('sonar down')) },
    });
    expect((await failing.run()).sonarBefore).toBeUndefined();
    expect(find(failing, 'sonar_count_failed')?.detail).toEqual({ error: 'sonar down' });
  });

  it('fixes queued issues until the budget is used up, then watches', async () => {
    const issues = ['A', 'B', 'C', 'D'].map((k) => sonarIssue(k));
    const watch = vi.fn(() => Promise.resolve());
    const h = makeHarness({ hours: 2, issues, overrides: { watch } });
    const final = await h.run();
    expect(h.calls.runIssue).toEqual(['A', 'B', 'C']);
    expect(final.fixesUsed).toBe(3);
    expect(final.countedKeys).toEqual(['A', 'B', 'C']);
    expect(watch).toHaveBeenCalled();
    // budget used up at minute 6; watch mode logs at 6, 36, 66 and 96
    expect(names(h).filter((n) => n === 'watch')).toHaveLength(4);
    expect(h.events.filter((e) => e.event === 'issue_outcome').map((e) => e.issue)).toEqual(['A', 'B', 'C']);
    expect(h.calls.scout).toHaveLength(1);
  });

  it('logs queue_refilled with a scout -> triage handoff', async () => {
    const h = makeHarness({ hours: 0.2, issues: [sonarIssue('A')] });
    await h.run();
    expect(find(h, 'queue_refilled')?.detail).toEqual({ size: 1, usedFallback: false });
    const handoff = h.events.find((e) => e.event === 'handoff');
    expect(handoff?.detail).toMatchObject({ from: 'scout', to: 'triage' });
  });

  it('logs triage_dropped once per refill with counts per reason', async () => {
    const safety = vi.fn((list: SonarIssue[]) => ({
      kept: list.slice(0, 1),
      dropped: [
        { key: 'x', reason: 'file_too_large' },
        { key: 'y', reason: 'file_too_large' },
        { key: 'z', reason: 'forbidden_path' },
      ],
    }));
    const h = makeHarness({ hours: 0.2, issues: [sonarIssue('A')], overrides: { safety } });
    await h.run();
    const dropped = h.events.filter((e) => e.event === 'triage_dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.detail).toMatchObject({ total: 3, reasons: { file_too_large: 2, forbidden_path: 1 } });
  });

  it('keeps going when scouting fails', async () => {
    const h = makeHarness({
      hours: 0.5,
      overrides: { scout: () => Promise.reject(new Error('no sonar')) },
    });
    const final = await h.run();
    expect(find(h, 'scout_failed')?.detail).toEqual({ error: 'no sonar' });
    expect(final.finished).toBe(true);
  });

  it('refills at most every 30 minutes', async () => {
    const h = makeHarness({ hours: 2 });
    await h.run();
    expect(h.calls.scout).toHaveLength(4);
    const gaps = h.calls.scout.slice(1).map((d, i) => d.getTime() - (h.calls.scout[i]?.getTime() ?? 0));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(30 * MIN);
  });

  it('sends a heartbeat at most every 5 minutes', async () => {
    const h = makeHarness({ hours: 1 });
    await h.run();
    const beats = h.events.filter((e) => e.event === 'heartbeat').map((e) => new Date(e.ts).getTime());
    expect(beats.length).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < beats.length; i++) {
      expect((beats[i] ?? 0) - (beats[i - 1] ?? 0)).toBeGreaterThanOrEqual(5 * MIN);
    }
    expect(find(h, 'heartbeat')?.detail).toEqual({ fixesUsed: 0, queue: 0 });
  });

  it('honours the stop file and removes it', async () => {
    const issues = ['A', 'B', 'C'].map((k) => sonarIssue(k));
    const h = makeHarness({ hours: 5, issues });
    const runIssue = h.deps.runIssue;
    h.deps.runIssue = async (issue) => {
      const outcome = await runIssue(issue);
      fs.writeFileSync(h.stopFile, '');
      return outcome;
    };
    const final = await h.run();
    expect(h.calls.runIssue).toEqual(['A']);
    expect(find(h, 'shift_finished')?.detail).toMatchObject({ reason: 'stop_file' });
    expect(fs.existsSync(h.stopFile)).toBe(false);
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(final.finished).toBe(true);
    expect(h.now().getTime()).toBeLessThan(new Date(final.endsAt).getTime());
  });

  it('stops immediately when the stop file exists at the start', async () => {
    const h = makeHarness({ hours: 5, issues: [sonarIssue('A')] });
    fs.writeFileSync(h.stopFile, '');
    await h.run();
    expect(h.calls.runIssue).toEqual([]);
    expect(fs.existsSync(h.stopFile)).toBe(false);
  });

  it('defers an issue that throws and still runs the next one', async () => {
    const issues = ['A', 'B'].map((k) => sonarIssue(k));
    const h = makeHarness({ hours: 1, issues });
    const runIssue = h.deps.runIssue;
    h.deps.runIssue = (issue) => {
      if (issue.key !== 'A') return runIssue(issue);
      h.calls.runIssue.push('A');
      h.ledger.upsert({ key: 'A', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
      return Promise.reject(new Error('boom'));
    };
    await h.run();
    // A is retried at the next refill, 30 minutes later
    expect(h.calls.runIssue.slice(0, 2)).toEqual(['A', 'B']);
    expect(h.ledger.get('A')).toMatchObject({ status: 'deferred', reason: 'error: boom', attempts: 1 });
    expect(h.ledger.get('B')?.status).toBe('merged');
    expect(find(h, 'issue_failed')).toMatchObject({ issue: 'A', detail: { error: 'boom' } });
  });

  it('does not touch the ledger for a thrown issue it has never seen', async () => {
    const h = makeHarness({
      hours: 0.5,
      issues: [sonarIssue('A')],
      overrides: { runIssue: () => Promise.reject(new Error('early')) },
    });
    await h.run();
    expect(h.ledger.get('A')).toBeUndefined();
    expect(find(h, 'issue_failed')).toBeDefined();
  });

  it('resumes pending checkpoints before scouting, logging the crash', async () => {
    const h = makeHarness({
      hours: 2,
      crashAfterMs: 10 * MIN,
      issues: [sonarIssue('N')],
      overrides: { pending: () => [saved('R1'), saved('R2')] },
    });
    expect(h.opened.resumed).toBe(true);
    await h.run();
    expect(h.calls.order.slice(0, 4)).toEqual(['resume:R1', 'resume:R2', 'scout', 'run:N']);
    expect(find(h, 'crash_detected')?.detail).toEqual({ lastHeartbeat: START.toISOString() });
    expect(find(h, 'shift_started')).toBeUndefined();
  });

  it('counts a resumed issue once, however often it is resumed', async () => {
    const h = makeHarness({
      hours: 0.1,
      crashAfterMs: MIN,
      overrides: { pending: () => [saved('R1'), saved('R2')] },
    });
    h.opened.state.fixesUsed = 1;
    h.opened.state.countedKeys = ['R1'];
    const final = await h.run();
    expect(final.fixesUsed).toBe(2);
    expect(final.countedKeys).toEqual(['R1', 'R2']);
    expect(h.calls.resume).toEqual(['R1', 'R2']);
  });

  it('defers in-progress orphans without a checkpoint after resuming', async () => {
    const h = makeHarness({ hours: 0.1, crashAfterMs: MIN, overrides: { pending: () => [saved('R1')] } });
    h.ledger.upsert({ key: 'R1', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
    h.ledger.upsert({ key: 'O1', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
    await h.run();
    expect(h.ledger.get('R1')?.status).toBe('merged');
    expect(h.ledger.get('O1')).toMatchObject({ status: 'deferred', reason: 'interrupted_before_checkpoint' });
    expect(h.events.filter((e) => e.event === 'orphan_requeued').map((e) => e.issue)).toEqual(['O1']);
    expect(names(h).indexOf('orphan_requeued')).toBeGreaterThan(names(h).indexOf('issue_outcome'));
  });

  it('gives up on an orphan that was already attempted 3 times', async () => {
    const h = makeHarness({ hours: 0.1, crashAfterMs: MIN });
    h.ledger.upsert({ key: 'O1', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 3 });
    await h.run();
    expect(h.ledger.get('O1')).toMatchObject({
      status: 'rejected',
      reason: 'gave_up_after_3_attempts: interrupted_before_checkpoint',
    });
  });

  it('defers orphans left over from an expired shift when a brand-new shift opens', async () => {
    const h = makeHarness({ hours: 0.1 });
    expect(h.opened.resumed).toBe(false);
    h.ledger.upsert({ key: 'O1', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
    await h.run();
    expect(h.ledger.get('O1')).toMatchObject({ status: 'deferred', reason: 'interrupted_before_checkpoint' });
    expect(h.events.filter((e) => e.event === 'orphan_requeued').map((e) => e.issue)).toEqual(['O1']);
  });

  it('survives a failing resume and a failing watch', async () => {
    const watch = vi.fn(() => Promise.reject(new Error('gh down')));
    const h = makeHarness({
      hours: 0.1,
      crashAfterMs: MIN,
      overrides: { pending: () => [saved('R1')], resumeIssue: () => Promise.reject(new Error('resume boom')), watch },
    });
    h.ledger.upsert({ key: 'R1', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts: 1 });
    await h.run();
    expect(h.ledger.get('R1')).toMatchObject({ status: 'deferred', reason: 'error: resume boom' });
    expect(find(h, 'watch_failed')?.detail).toEqual({ error: 'gh down' });
  });

  it('still finishes the shift when the report fails', async () => {
    const report = vi.fn(() => Promise.reject(new Error('no report')));
    const h = makeHarness({ hours: 0.1, overrides: { report } });
    const final = await h.run();
    expect(report).toHaveBeenCalledTimes(1);
    expect(find(h, 'report_failed')?.detail).toEqual({ error: 'no report' });
    expect(readJson<ShiftState | null>(h.shiftPath, null)?.finished).toBe(final.finished);
  });

  it('logs the watch mode once per 30 minutes', async () => {
    const h = makeHarness({ hours: 1.6 });
    await h.run();
    expect(names(h).filter((n) => n === 'watch')).toHaveLength(4);
  });

  it('keeps the shift date (log directory) after midnight', async () => {
    const start = new Date(2026, 11, 19, 23, 30);
    const runsDir = path.join(dir, 'runs');
    const h = makeHarness({
      hours: 1,
      start,
      logger: (now, state) =>
        createLogger({ runsDir, shiftId: state.id, shiftDate: state.date, now, echo: () => undefined }),
    });
    const final = await h.run();
    expect(new Date(h.now()).getDate()).toBe(20);
    expect(final.date).toBe('2026-12-19');
    expect(fs.readdirSync(runsDir)).toEqual(['2026-12-19']);
    const lines = fs.readFileSync(path.join(runsDir, '2026-12-19', 'log.jsonl'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(10);
  });
});

describe('chooseTirionModel / markRateLimited', () => {
  const cfg = loadConfig(
    {
      SONAR_TOKEN: 't',
      SONAR_ORG: 'o',
      SONAR_PROJECT_KEY: 'p',
      TARGET_REPO: 'o/r',
      TARGET_DIR: '.',
      TIRION_MODEL: 'primary-model',
      TIRION_FALLBACK_PROFILE: 'fb-profile',
      TIRION_FALLBACK_MODEL: 'fb-model',
    },
    '.',
  );
  const state = (): ShiftState => ({
    id: 's',
    date: '2026-12-19',
    startedAt: START.toISOString(),
    endsAt: START.toISOString(),
    fixesUsed: 0,
    llmCallsUsed: 0,
    lastHeartbeat: START.toISOString(),
    finished: false,
    crashes: [],
  });

  it('uses the primary model normally', () => {
    expect(chooseTirionModel(cfg, state(), START)).toEqual({ model: 'primary-model' });
  });

  it('switches to the fallback while rate limited and back afterwards', () => {
    const limited = markRateLimited(state(), START, 600);
    expect(limited.tirionRateLimitedUntil).toBe(new Date(START.getTime() + 600_000).toISOString());
    const during = new Date(START.getTime() + 599_000);
    const after = new Date(START.getTime() + 600_000);
    expect(chooseTirionModel(cfg, limited, during)).toEqual({ profile: 'fb-profile', model: 'fb-model' });
    expect(chooseTirionModel(cfg, limited, after)).toEqual({ model: 'primary-model' });
  });

  it('defaults to one hour without a retry-after and does not mutate its input', () => {
    const original = state();
    const limited = markRateLimited(original, START);
    expect(limited.tirionRateLimitedUntil).toBe(new Date(START.getTime() + 3_600_000).toISOString());
    expect(original.tirionRateLimitedUntil).toBeUndefined();
  });
});
