import fs from 'node:fs';
import path from 'node:path';
import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
  type SubagentProfile,
} from '@future-agi/omega-core';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { Exec } from '../ops/exec.js';
import { changedFiles } from '../ops/git.js';
import { renderFixPrompt } from './fixer-prompt.js';
import type { TriagedIssue } from './triage.js';

export type FixStatus = 'changed' | 'no_change' | 'failed' | 'timed_out' | 'rate_limited';

export interface FixResult {
  status: FixStatus;
  outcome?: string;
  summary: string;
  model: string;
  changedFiles: string[];
  durationMs: number;
  sessionId?: string;
  retryAfterSec?: number;
}

/** `profile` undefined means Tirion's default provider (Copilot). */
export interface TirionModel {
  profile?: string;
  model: string;
}

export interface ParsedTirionResult {
  outcome?: string;
  finalText: string;
  sessionId?: string;
  rateLimited: boolean;
  retryAfterSec?: number;
}

export type SubagentRun = (input: {
  task: string;
  profile: SubagentProfile;
  cwd: string;
}) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}>;

export const TASK_FILE = '.nightcrew-task.md';

const ENV_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
  'ComSpec',
  'PATHEXT',
] as const;

const RATE_LIMIT_PATTERN = /\b429\b|rate limit|usage limit|limit reached/i;

const SUMMARY_CHARS = 300;
const STDERR_TAIL_CHARS = 500;
const STDERR_RATE_LIMIT_CHARS = 2000;

export function tirionArgs(cfg: Config, m: TirionModel): string[] {
  const args = [
    '--prompt',
    `@${TASK_FILE}`,
    '--format',
    'result-json',
    '--timeout',
    String(cfg.limits.tirionTimeoutSec),
    '--prompt-permission-mode',
    'fail-on-ask',
    '--access',
    'workspace',
    '--no-subagents',
    '--build-base-model',
    m.model,
  ];
  if (m.profile) args.push('--build-provider-profile', m.profile);
  return args;
}

function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  const add = (key: string): void => {
    const value = env[key];
    const folded = key.toLowerCase();
    if (value === undefined || seen.has(folded)) return;
    seen.add(folded);
    out[key] = value;
  };
  ENV_KEYS.forEach(add);
  Object.keys(env)
    .filter((k) => k.startsWith('TIRION_'))
    .forEach(add);
  return out;
}

export function tirionProfile(
  cfg: Config,
  m: TirionModel,
  env: NodeJS.ProcessEnv = process.env,
): SubagentProfile {
  return createShellSubagentProfile({
    id: 'tirion',
    name: 'Tirion (fixer)',
    command: cfg.tirion.bin,
    args: tirionArgs(cfg, m),
    timeoutMs: (cfg.limits.tirionTimeoutSec + 60) * 1000,
    env: childEnv(env),
  });
}

interface RawTirionResult {
  outcome?: { status?: unknown; answer?: unknown };
  final_text?: unknown;
  session_id?: unknown;
  error?: unknown;
  answer?: unknown;
}

function parseJsonObject(text: string): RawTirionResult | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const isObject = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    return isObject ? (parsed as RawTirionResult) : undefined;
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

const RETRY_AFTER_MARKER = 'retry after';
const RETRY_AFTER_WINDOW = 40;
const UNIT_SECONDS: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1 };

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function skipSpaces(s: string, from: number): number {
  let i = from;
  while (i < s.length && s.charAt(i).trim() === '') i++;
  return i;
}

/** Reads one `<number><h|m|s>` token at `from`; undefined when the text there is not such a token. */
function readDurationToken(s: string, from: number): { seconds: number; next: number } | undefined {
  const start = skipSpaces(s, from);
  let i = start;
  while (isDigit(s[i])) i++;
  if (i === start) return undefined;
  const amount = Number.parseInt(s.slice(start, i), 10);
  i = skipSpaces(s, i);
  const unit = UNIT_SECONDS[s.charAt(i).toLowerCase()];
  if (unit === undefined) return undefined;
  return { seconds: amount * unit, next: i + 1 };
}

function parseRetryAfter(text: string): number | undefined {
  const at = text.toLowerCase().indexOf(RETRY_AFTER_MARKER);
  if (at < 0) return undefined;
  const from = at + RETRY_AFTER_MARKER.length;
  const window = text.slice(from, from + RETRY_AFTER_WINDOW);
  let total = 0;
  let tokens = 0;
  let pos = 0;
  for (let token = readDurationToken(window, pos); token; token = readDurationToken(window, pos)) {
    total += token.seconds;
    pos = token.next;
    tokens++;
  }
  return tokens > 0 ? total : undefined;
}

/** The run's closing text: `final_text`, else the `answer` of an incomplete run, else the error text. */
function finalTextOf(raw: RawTirionResult): string {
  if (typeof raw.final_text === 'string' && raw.final_text !== '') return raw.final_text;
  const answer = raw.outcome?.answer ?? raw.answer;
  if (typeof answer === 'string' && answer !== '') return answer;
  return typeof raw.final_text === 'string' ? '' : errorText(raw.error);
}

export function parseTirionResult(stdout: string, stderr: string): ParsedTirionResult {
  let combined = `${stdout}\n${stderr}`;
  const result: ParsedTirionResult = { finalText: '', rateLimited: false };
  const raw = parseJsonObject(stdout);
  if (raw) {
    if (typeof raw.outcome?.status === 'string') result.outcome = raw.outcome.status;
    if (typeof raw.session_id === 'string') result.sessionId = raw.session_id;
    result.finalText = finalTextOf(raw);
    // Only the run's error and the end of stderr can say it was rate limited; the JSON's other fields are content.
    combined = `${errorText(raw.error)}\n${stderr.slice(-STDERR_RATE_LIMIT_CHARS)}`;
  } else {
    result.finalText = stderr.slice(-STDERR_TAIL_CHARS);
  }
  // A completed run whose text merely mentions rate limits is not rate limited.
  result.rateLimited = result.outcome !== 'completed' && RATE_LIMIT_PATTERN.test(combined);
  if (result.rateLimited) {
    const retryAfterSec = parseRetryAfter(combined);
    if (retryAfterSec !== undefined) result.retryAfterSec = retryAfterSec;
  }
  return result;
}

export const omegaSubagentRun: SubagentRun = async ({ task, profile, cwd }) => {
  const r = await new CommandSubagentRunner().run({
    task,
    profile,
    sandbox: new LocalSandbox(cwd),
    cwd,
  });
  return {
    exitCode: r.exitCode,
    stdout: r.stdout,
    stderr: r.stderr,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
  };
};

type RunOutput = Awaited<ReturnType<SubagentRun>>;

/** `incomplete` is Tirion's own completion check failing; with exit 0 the verifier decides if files changed. */
function classify(output: RunOutput, parsed: ParsedTirionResult): FixStatus | undefined {
  if (output.timedOut) return 'timed_out';
  if (parsed.rateLimited) return 'rate_limited';
  if (output.exitCode !== 0) return 'failed';
  if (parsed.outcome === 'completed' || parsed.outcome === 'incomplete') return undefined;
  return 'failed';
}

async function execute(
  o: {
    issue: TriagedIssue;
    worktree: string;
    cfg: Config;
    model: TirionModel;
    exec: Exec;
    run?: SubagentRun;
    profileOverride?: SubagentProfile;
  },
): Promise<Omit<FixResult, 'model'>> {
  const taskFile = path.join(o.worktree, TASK_FILE);
  fs.writeFileSync(taskFile, renderFixPrompt(o.issue));
  let output: RunOutput;
  try {
    const profile = o.profileOverride ?? tirionProfile(o.cfg, o.model);
    const task = `Follow the instructions in ${TASK_FILE}.`;
    output = await (o.run ?? omegaSubagentRun)({ task, profile, cwd: o.worktree });
  } finally {
    fs.rmSync(taskFile, { force: true });
  }
  const parsed = parseTirionResult(output.stdout, output.stderr);
  const base = {
    outcome: parsed.outcome,
    summary: parsed.finalText.slice(0, SUMMARY_CHARS),
    durationMs: output.durationMs,
    sessionId: parsed.sessionId,
    retryAfterSec: parsed.retryAfterSec,
  };
  const failure = classify(output, parsed);
  if (failure) return { ...base, status: failure, changedFiles: [] };
  const files = (await changedFiles(o.exec, o.worktree)).filter((f) => f !== TASK_FILE);
  if (parsed.outcome === 'incomplete' && files.length === 0) {
    return { ...base, status: 'failed', changedFiles: [] };
  }
  return { ...base, status: files.length === 0 ? 'no_change' : 'changed', changedFiles: files };
}

export async function runFixer(o: {
  issue: TriagedIssue;
  worktree: string;
  cfg: Config;
  model: TirionModel;
  exec: Exec;
  log: Logger;
  run?: SubagentRun;
  /** Replaces the profile built from the config (used by tests to run a fake Tirion). */
  profileOverride?: SubagentProfile;
}): Promise<FixResult> {
  const started = Date.now();
  o.log.log({
    agent: 'fixer',
    event: 'tirion_started',
    issue: o.issue.key,
    detail: { model: o.model.model },
  });
  let result: FixResult;
  try {
    result = { ...(await execute(o)), model: o.model.model };
  } catch (err) {
    result = {
      status: 'failed',
      summary: err instanceof Error ? err.message : String(err),
      model: o.model.model,
      changedFiles: [],
      durationMs: Date.now() - started,
    };
  }
  o.log.log({
    agent: 'fixer',
    event: 'tirion_finished',
    issue: o.issue.key,
    detail: {
      status: result.status,
      durationMs: result.durationMs,
      changedFiles: result.changedFiles,
    },
  });
  return result;
}
