import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShellSubagentProfile, type SubagentProfile } from '@future-agi/omega-core';
import { tirionArgs, tirionProfile, type TirionModel } from './agents/fixer.js';
import type { Config } from './config.js';
import { LlmUnavailableError, type Llm } from './llm.js';
import type { Exec, ExecResult } from './ops/exec.js';
import type { GateStatus, SonarIssue } from './sonar/client.js';
import { readJson, writeJsonAtomic } from './state/atomic.js';

/** Fakes for `NIGHTCREW_OFFLINE=1`: the crew runs end to end without Sonar, GitHub, Tirion or a model. */

export const OFFLINE_ISSUE: SonarIssue = {
  key: 'OFFLINE-1',
  rule: 'javascript:S1481',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: 'offline:src/math.js',
  file: 'src/math.js',
  line: 2,
  message: "Remove the declaration of the unused 'unused' variable.",
};

export const DEFAULT_FAKE_TIRION = fileURLToPath(new URL('../tests/fixtures/fake-tirion.mjs', import.meta.url));

export interface OfflineSonar {
  openIssues(): Promise<SonarIssue[]>;
  issueCount(): Promise<number>;
  prGate(pr: number): Promise<GateStatus>;
}

export function createOfflineSonar(issues: SonarIssue[] = [OFFLINE_ISSUE]): OfflineSonar {
  return {
    openIssues: () => Promise.resolve(issues),
    issueCount: () => Promise.resolve(issues.length),
    prGate: () => Promise.resolve('OK'),
  };
}

export const offlineLlm: Llm = {
  complete: () => Promise.reject(new LlmUnavailableError('offline mode has no model')),
};

interface FakePr {
  number: number;
  branch: string;
  state: 'OPEN' | 'MERGED';
}

/** What the fake `gh` recorded; kept in a JSON file so it survives a killed process. */
export interface OfflineGhState {
  prs: FakePr[];
  created: number;
  merged: number;
  calls: string[];
}

const emptyGh = (): OfflineGhState => ({ prs: [], created: 0, merged: 0, calls: [] });

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

function flagValue(args: string[], flag: string): string {
  const at = args.indexOf(flag);
  return at === -1 ? '' : (args[at + 1] ?? '');
}

function prUrl(repo: string, n: number): string {
  return `https://github.com/${repo}/pull/${n}`;
}

function prList(state: OfflineGhState, args: string[], repo: string): string {
  const branch = flagValue(args, '--head');
  const open = state.prs.filter((p) => p.branch === branch && p.state === 'OPEN');
  return JSON.stringify(open.map((p) => ({ number: p.number, url: prUrl(repo, p.number) })));
}

function prCreate(state: OfflineGhState, args: string[], repo: string): string {
  const number = state.prs.length + 1;
  state.prs.push({ number, branch: flagValue(args, '--head'), state: 'OPEN' });
  state.created += 1;
  return `${prUrl(repo, number)}\n`;
}

function prView(state: OfflineGhState, args: string[]): string {
  const pr = state.prs.find((p) => String(p.number) === args[2]);
  return JSON.stringify({ state: pr?.state ?? 'OPEN', mergeable: 'MERGEABLE' });
}

function prMerge(state: OfflineGhState, args: string[]): string {
  const pr = state.prs.find((p) => String(p.number) === args[2]);
  if (pr && pr.state !== 'MERGED') {
    pr.state = 'MERGED';
    state.merged += 1;
  }
  return '';
}

function handleGh(state: OfflineGhState, args: string[], repo: string): string {
  const command = args.slice(0, 2).join(' ');
  state.calls.push(command);
  switch (command) {
    case 'pr list':
      return prList(state, args, repo);
    case 'pr create':
      return prCreate(state, args, repo);
    case 'pr view':
      return prView(state, args);
    case 'pr merge':
      return prMerge(state, args);
    default:
      return '';
  }
}

/** `gh` is answered from `statePath`; every other command goes to the real executable. */
export function createOfflineExec(real: Exec, statePath: string, repo: string): Exec {
  return (cmd, args, opts) => {
    if (cmd !== 'gh') return real(cmd, args, opts);
    const state = readJson<OfflineGhState>(statePath, emptyGh());
    const stdout = handleGh(state, args, repo);
    writeJsonAtomic(statePath, state);
    return Promise.resolve(ok(stdout));
  };
}

/** Runs the fake Tirion script with node instead of the real binary; passes on the `FAKE_TIRION_*` variables. */
export function fakeTirionProfile(
  cfg: Config,
  model: TirionModel,
  script: string,
  env: NodeJS.ProcessEnv = process.env,
): SubagentProfile {
  const fakeEnv = Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[0].startsWith('FAKE_TIRION_') && e[1] !== undefined),
  );
  return createShellSubagentProfile({
    id: 'tirion',
    name: 'Tirion (offline fake)',
    command: process.execPath,
    args: [script, ...tirionArgs(cfg, model)],
    timeoutMs: (cfg.limits.tirionTimeoutSec + 60) * 1000,
    env: { ...tirionProfile(cfg, model, env).env, ...fakeEnv },
  });
}

/** The fake Tirion script: `TIRION_BIN` when it points to a script, else the bundled fixture. */
export function fakeTirionScript(env: NodeJS.ProcessEnv = process.env): string {
  const bin = env.TIRION_BIN ?? '';
  return /\.m?js$/.test(bin) ? path.resolve(bin) : DEFAULT_FAKE_TIRION;
}
