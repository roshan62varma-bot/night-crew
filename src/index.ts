import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { runFixer } from './agents/fixer.js';
import { chooseTirionModel, markRateLimited, runShift, type ShiftDeps } from './agents/manager.js';
import { scout } from './agents/scout.js';
import { DEFAULT_FORBIDDEN, safetyFilter, triage } from './agents/triage.js';
import { createLateGateWatcher } from './agents/watch.js';
import { loadConfig, type Config } from './config.js';
import { createBudget, createOmegaLlm, type Llm } from './llm.js';
import { createLogger, type Logger } from './log.js';
import {
  createOfflineExec,
  createOfflineSonar,
  fakeTirionProfile,
  fakeTirionScript,
  offlineLlm,
} from './offline.js';
import { realExec, shellExec, type Exec } from './ops/exec.js';
import { createIssue } from './ops/github.js';
import { collectReport, readLog } from './report/collect.js';
import { publishReport } from './report/publish.js';
import { SonarClient } from './sonar/client.js';
import { Ledger } from './state/ledger.js';
import { openShift, saveShift, type ShiftState } from './state/shift.js';
import { pendingCheckpoints } from './workflow/checkpoints.js';
import type { CrewDeps } from './workflow/deps.js';
import { resumeIssue, runIssue } from './workflow/issue-workflow.js';

const MAX_FILE_LINES = 800;
const PER_FILE_LIMIT = 2;
const SIGNAL_EXIT_CODE = 130;
const OFFLINE_SLEEP_CAP_MS = 500;
const OFFLINE_GATE_POLL_MS = 10;
const DEFAULT_REPORT_REPO = 'roshan62varma-bot/night-crew';

type Sonar = Pick<SonarClient, 'openIssues' | 'issueCount' | 'prGate'>;

interface Sources {
  sonar: Sonar;
  exec: Exec;
  llm: Llm;
  sleep: (ms: number) => Promise<void>;
  gatePollMs?: number;
}

const isOffline = (env: NodeJS.ProcessEnv): boolean => env.NIGHTCREW_OFFLINE === '1';

function lineCounter(dir: string): (file: string) => number | undefined {
  return (file) => {
    try {
      return fs.readFileSync(path.join(dir, file), 'utf8').split('\n').length;
    } catch {
      return undefined;
    }
  };
}

function selectSources(cfg: Config, env: NodeJS.ProcessEnv, state: ShiftState, onLlmCall: () => void): Sources {
  if (isOffline(env)) {
    const ghState = path.join(cfg.paths.root, 'offline', 'gh.json');
    return {
      sonar: createOfflineSonar(),
      exec: createOfflineExec(realExec, ghState, cfg.target.repo),
      llm: offlineLlm,
      sleep: (ms) => delay(Math.min(ms, OFFLINE_SLEEP_CAP_MS)),
      gatePollMs: OFFLINE_GATE_POLL_MS,
    };
  }
  const budget = createBudget(Math.max(0, cfg.limits.llmCallsPerShift - state.llmCallsUsed), onLlmCall);
  return {
    sonar: new SonarClient(cfg.sonar),
    exec: realExec,
    llm: createOmegaLlm(cfg.model, budget),
    sleep: (ms) => delay(ms),
  };
}

/** Runs Tirion for one issue with the model that is right at this moment. */
function bindFixer(o: {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  state: ShiftState;
  exec: Exec;
  log: Logger;
}): CrewDeps['fixer'] {
  return ({ issue, worktree }) => {
    const model = chooseTirionModel(o.cfg, o.state, new Date());
    const profileOverride = isOffline(o.env)
      ? fakeTirionProfile(o.cfg, model, fakeTirionScript(o.env), o.env)
      : undefined;
    return runFixer({ issue, worktree, cfg: o.cfg, model, exec: o.exec, log: o.log, profileOverride });
  };
}

function installSignalHandlers(log: Logger, state: ShiftState, shiftPath: string): void {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      log.log({ agent: 'manager', event: 'signal', detail: { signal } });
      saveShift(shiftPath, state);
      process.exit(SIGNAL_EXIT_CODE);
    });
  }
}

function buildCrewDeps(o: {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  state: ShiftState;
  shiftPath: string;
  ledger: Ledger;
  log: Logger;
  src: Sources;
}): CrewDeps {
  const { cfg, env, state, shiftPath, ledger, log, src } = o;
  return {
    cfg,
    ledger,
    sonar: src.sonar,
    exec: src.exec,
    shell: shellExec,
    log,
    fixer: bindFixer({ cfg, env, state, exec: src.exec, log }),
    onRateLimited: (retryAfterSec) => {
      Object.assign(state, markRateLimited(state, new Date(), retryAfterSec));
      saveShift(shiftPath, state);
      log.log({ agent: 'fixer', event: 'tirion_rate_limited', detail: { until: state.tirionRateLimitedUntil } });
    },
    sleep: src.sleep,
    gatePollMs: src.gatePollMs,
  };
}

async function countAfter(sonar: Sonar): Promise<number | undefined> {
  try {
    return await sonar.issueCount();
  } catch {
    return undefined;
  }
}

/** Writes the morning report; the GitHub issue goes to REPORT_REPO (the night-crew repo by default). */
function buildReporter(o: {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  ledger: Ledger;
  log: Logger;
  src: Sources;
}): ShiftDeps['report'] {
  const { cfg, env, ledger, log, src } = o;
  const repo = env.REPORT_REPO || DEFAULT_REPORT_REPO;
  const writeIssue = isOffline(env)
    ? undefined
    : async (title: string, body: string): Promise<string> => {
        try {
          return await createIssue(src.exec, repo, title, body);
        } catch (err) {
          log.log({ agent: 'manager', event: 'report_issue_failed', detail: { repo, error: String(err) } });
          throw err;
        }
      };
  return async (final) => {
    const sonarAfter = await countAfter(src.sonar);
    const events = readLog(path.join(log.dir, 'log.jsonl'));
    const data = collectReport(final, ledger, events, sonarAfter);
    const out = await publishReport(data, { llm: src.llm, reportsDir: cfg.paths.reports, writeIssue });
    log.log({
      agent: 'manager',
      event: 'report_published',
      detail: { md: out.mdPath, html: out.htmlPath, issue: out.issueUrl },
    });
  };
}

function buildShiftDeps(o: {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  root: string;
  shiftPath: string;
  ledger: Ledger;
  log: Logger;
  src: Sources;
  crew: CrewDeps;
}): ShiftDeps {
  const { cfg, ledger, log, src, crew } = o;
  return {
    cfg,
    ledger,
    log,
    shiftPath: o.shiftPath,
    stopFile: path.join(o.root, 'STOP'),
    now: () => new Date(),
    sleep: src.sleep,
    scout: () => scout(src.sonar, ledger),
    triage: (issues, max) => triage(issues, src.llm, max),
    safety: (issues) =>
      safetyFilter(issues, {
        fixPaths: cfg.target.fixPaths,
        forbidden: [...DEFAULT_FORBIDDEN],
        maxFileLines: MAX_FILE_LINES,
        lineCount: lineCounter(cfg.target.dir),
        perFileLimit: PER_FILE_LIMIT,
      }),
    runIssue: (issue) => runIssue(crew, issue),
    resumeIssue: (saved) => resumeIssue(crew, saved),
    pending: () => pendingCheckpoints(path.join(cfg.paths.state, 'checkpoints')),
    watch: createLateGateWatcher({ ledger, sonar: src.sonar, log }),
    issueCount: () => src.sonar.issueCount(),
    report: buildReporter({ cfg, env: o.env, ledger, log, src }),
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<ShiftState> {
  const root = env.NIGHTCREW_ROOT ?? process.cwd();
  const cfg = loadConfig(env, root);
  const shiftPath = path.join(cfg.paths.state, 'shift.json');
  const opened = openShift(shiftPath, cfg.limits.shiftHours, new Date());
  const { state } = opened;
  const log = createLogger({ runsDir: cfg.paths.runs, shiftId: state.id, shiftDate: state.date });
  console.log(`Night Crew logs: ${log.dir}`);
  installSignalHandlers(log, state, shiftPath);

  const ledger = new Ledger(path.join(cfg.paths.state, 'ledger.json'));
  const src = selectSources(cfg, env, state, () => {
    state.llmCallsUsed += 1;
    saveShift(shiftPath, state);
  });
  const crew = buildCrewDeps({ cfg, env, state, shiftPath, ledger, log, src });
  return runShift(buildShiftDeps({ cfg, env, root, shiftPath, ledger, log, src, crew }), opened);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
