import type { Config } from '../config.js';
import type { Exec, ExecResult } from '../ops/exec.js';
import type { Logger } from '../log.js';
import { diffStats } from '../ops/git.js';
import type { GateStatus } from '../sonar/client.js';
import { DEFAULT_FORBIDDEN, type TriagedIssue } from './triage.js';

export type VerifyReason =
  | 'tests_failed'
  | 'too_many_files'
  | 'too_many_lines'
  | 'forbidden_path'
  | 'touched_other_file'
  | 'setup_failed';

export interface VerifyResult {
  ok: boolean;
  reason?: VerifyReason;
  testOutputTail?: string;
  /** The tests failed once and passed when run again: the fix works, but is never merged automatically. */
  flaky?: boolean;
  stats: { files: string[]; changedLines: number };
}

export type ShellRun = (cmd: string, opts: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

export const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const TEST_TIMEOUT_MS = 15 * 60 * 1000;
const TAIL_LINES = 40;

const toSlash = (p: string): string => p.replaceAll('\\', '/');

export function tail(res: ExecResult): string {
  const lines = `${res.stdout}\n${res.stderr}`.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop();
  return lines.slice(-TAIL_LINES).join('\n');
}

function guardReason(
  stats: VerifyResult['stats'],
  issue: TriagedIssue,
  cfg: Config,
): VerifyReason | undefined {
  const files = stats.files.map(toSlash);
  if (files.some((f) => DEFAULT_FORBIDDEN.some((p) => f.includes(toSlash(p))))) {
    return 'forbidden_path';
  }
  const target = toSlash(issue.file);
  if (files.some((f) => f !== target)) return 'touched_other_file';
  if (files.length > cfg.limits.maxFiles) return 'too_many_files';
  if (stats.changedLines > cfg.limits.maxChangedLines) return 'too_many_lines';
  return undefined;
}

/** Runs the tests; a failure is re-run once in the same worktree so a flaky test does not reject a good fix. */
async function runTests(o: {
  shell: ShellRun;
  worktree: string;
  issue: TriagedIssue;
  testCommand: string;
  stats: VerifyResult['stats'];
  log?: Logger;
}): Promise<VerifyResult> {
  const opts = { cwd: o.worktree, timeoutMs: TEST_TIMEOUT_MS };
  const first = await o.shell(o.testCommand, opts);
  if (first.code === 0) return { ok: true, stats: o.stats };
  const second = await o.shell(o.testCommand, opts);
  const passed = second.code === 0;
  o.log?.log({ agent: 'verifier', event: 'tests_rerun', issue: o.issue.key, detail: { passed } });
  if (passed) return { ok: true, flaky: true, testOutputTail: tail(first), stats: o.stats };
  return { ok: false, reason: 'tests_failed', testOutputTail: tail(second), stats: o.stats };
}

export async function verifyLocal(o: {
  exec: Exec;
  shell: ShellRun;
  worktree: string;
  issue: TriagedIssue;
  cfg: Config;
  log?: Logger;
}): Promise<VerifyResult> {
  const stats = await diffStats(o.exec, o.worktree, o.cfg.target.defaultBranch);
  const guard = guardReason(stats, o.issue, o.cfg);
  if (guard) return { ok: false, reason: guard, stats };
  const { setupCommand, testCommand } = o.cfg.target;
  if (setupCommand.trim() !== '') {
    const setup = await o.shell(setupCommand, { cwd: o.worktree, timeoutMs: SETUP_TIMEOUT_MS });
    if (setup.code !== 0) {
      return { ok: false, reason: 'setup_failed', testOutputTail: tail(setup), stats };
    }
  }
  return runTests({ shell: o.shell, worktree: o.worktree, issue: o.issue, testCommand, stats, log: o.log });
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function pollOnce(gate: (pr: number) => Promise<GateStatus>, pr: number): Promise<GateStatus> {
  try {
    return await gate(pr);
  } catch {
    return 'PENDING';
  }
}

export async function awaitGate(o: {
  gate: (pr: number) => Promise<GateStatus>;
  pr: number;
  timeoutMs: number;
  pollMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<GateStatus> {
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const start = now();
  for (;;) {
    const status = await pollOnce(o.gate, o.pr);
    if (status !== 'PENDING') return status;
    if (now() - start >= o.timeoutMs) return 'PENDING';
    await sleep(o.pollMs);
  }
}
