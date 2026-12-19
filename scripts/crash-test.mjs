// Automated pull-the-plug test: kill the crew hard in the middle of the "fix" step, restart it, and check that
// it resumes from the saved checkpoint without repeating a finished step. Runs offline (NIGHTCREW_OFFLINE=1):
// fake Sonar, fake gh and the fake Tirion; real git against a local bare origin.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(repoRoot, 'tests', 'fixtures', 'sample-target');
const fakeTirion = path.join(repoRoot, 'tests', 'fixtures', 'fake-tirion.mjs');
const STEPS = ['claim', 'prepare_worktree', 'fix', 'verify_local', 'push_pr', 'await_gate', 'decide', 'record'];
const ISSUE_KEY = 'OFFLINE-1';
const POLL_MS = 200;

const say = (message) => process.stdout.write(`${message}\n`);

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function setupTarget(tmp) {
  const seed = path.join(tmp, 'seed');
  const origin = path.join(tmp, 'origin.git');
  const target = path.join(tmp, 'target');
  fs.cpSync(fixtureDir, seed, { recursive: true });
  git(tmp, '-c', 'init.defaultBranch=main', 'init', seed);
  git(seed, 'config', 'user.name', 'Crash Test');
  git(seed, 'config', 'user.email', 'crash-test@example.com');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'initial');
  git(seed, 'branch', '-M', 'main');
  git(tmp, 'clone', '--bare', seed, origin);
  git(tmp, '--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(tmp, 'clone', origin, target);
  fs.mkdirSync(path.join(target, 'node_modules'));
  return target;
}

function crewEnv(o) {
  return {
    ...process.env,
    DOTENV_CONFIG_PATH: path.join(o.tmp, 'none.env'),
    DOTENV_CONFIG_QUIET: 'true',
    NIGHTCREW_OFFLINE: '1',
    NIGHTCREW_ROOT: o.root,
    SONAR_TOKEN: 'offline',
    SONAR_ORG: 'offline',
    SONAR_PROJECT_KEY: 'offline',
    TARGET_REPO: 'offline/sample-target',
    TARGET_DIR: o.target,
    TARGET_DEFAULT_BRANCH: 'main',
    TARGET_TEST_COMMAND: 'node test.js',
    TARGET_FIX_PATHS: 'src/',
    TIRION_BIN: fakeTirion,
    TIRION_TIMEOUT_SEC: '120',
    FAKE_TIRION_MODE: o.mode,
    FAKE_TIRION_EFFECTS: o.effects,
    // A resumed shift keeps the end time of the first run, so the second run is stopped with the STOP file.
    SHIFT_HOURS: '0.1',
    COOLDOWN_SEC: '1',
    FIXES_PER_SHIFT: '5',
  };
}

function startCrew(o, name) {
  const outFile = path.join(o.tmp, `${name}.out`);
  const fd = fs.openSync(outFile, 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'src', 'index.ts')], {
    cwd: repoRoot,
    env: crewEnv(o),
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  fs.closeSync(fd);
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, exited, outFile };
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Kills the process tree; a no-op when the process has already exited. */
function killHard(child) {
  if (hasExited(child)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)]);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (err) {
    if (err?.code !== 'ESRCH') throw err;
  }
}

async function waitFor(label, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(POLL_MS);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
  } catch {
    return [];
  }
}

/** A line that is still being written is not valid JSON yet; skip it. */
function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function readEvents(root) {
  const runs = path.join(root, 'runs');
  if (!fs.existsSync(runs)) return [];
  return fs
    .readdirSync(runs)
    .flatMap((day) => readLines(path.join(runs, day, 'log.jsonl')))
    .map(parseLine)
    .filter((e) => e !== undefined);
}

function pendingStep(root) {
  const dir = path.join(root, 'state', 'checkpoints');
  if (!fs.existsSync(dir)) return undefined;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const saved = readJson(path.join(dir, file), undefined);
    const next = saved?.checkpoint?.nextNodeIds?.find((id) => STEPS.includes(id));
    if (next) return next;
  }
  return undefined;
}

function check(failures, ok, message) {
  if (!ok) failures.push(message);
}

function verify(o, killedStep, firstShiftId) {
  const failures = [];
  const events = readEvents(o.root);
  const count = (event, step) => events.filter((e) => e.event === event && (step === undefined || e.step === step));
  check(failures, readJson(path.join(o.root, 'state', 'shift.json'), {}).id === firstShiftId, 'shift id changed');
  check(failures, count('crash_detected').length >= 1, 'crash_detected was not logged');
  check(failures, count('resumed_from', killedStep).length === 1, `resumed_from "${killedStep}" was not logged once`);
  for (const step of ['claim', 'prepare_worktree']) {
    const n = count('checkpoint', step).length;
    check(failures, n === 1, `step "${step}" completed ${n} times`);
  }
  const invocations = readLines(o.effects).length;
  check(failures, invocations === 2, `fake Tirion ran ${invocations} times, expected 2`);
  const gh = readJson(path.join(o.root, 'offline', 'gh.json'), { created: 0 });
  check(failures, gh.created === 1, `${gh.created} PRs were created, expected 1`);
  const status = readJson(path.join(o.root, 'state', 'ledger.json'), {}).entries?.[ISSUE_KEY]?.status;
  check(failures, status === 'merged', `ledger status is ${status}, expected merged`);
  const pushed = git(o.tmp, '--git-dir', path.join(o.tmp, 'origin.git'), 'show', `nightcrew/${ISSUE_KEY}:src/math.js`);
  check(failures, !pushed.includes('// partial edit'), 'the merged commit contains the partial edit');
  check(failures, pushed.includes('// fixed by fake tirion'), 'the merged commit lacks the new fix');
  return failures;
}

async function runTest(tmp) {
  const target = setupTarget(tmp);
  const o = { tmp, target, root: path.join(tmp, 'crew'), effects: path.join(tmp, 'effects.jsonl') };
  fs.mkdirSync(o.root, { recursive: true });

  say('1/2 starting the crew with a hanging Tirion, then pulling the plug...');
  const first = startCrew({ ...o, mode: 'hang' }, 'run1');
  await waitFor(
    'Tirion to start',
    () => readEvents(o.root).some((e) => e.event === 'tirion_started') && readLines(o.effects).length >= 1,
    120_000,
  );
  const killedStep = pendingStep(o.root);
  const firstShiftId = readJson(path.join(o.root, 'state', 'shift.json'), {}).id;
  if (hasExited(first.child)) throw new Error('the crew exited before the plug was pulled');
  killHard(first.child);
  await first.exited;

  say('2/2 restarting the crew; it should resume and merge...');
  const second = startCrew({ ...o, mode: 'edit' }, 'run2');
  const merged = () => readJson(path.join(o.root, 'state', 'ledger.json'), {}).entries?.[ISSUE_KEY]?.status === 'merged';
  await waitFor('the issue to be merged', merged, 180_000);
  fs.writeFileSync(path.join(o.root, 'STOP'), '');
  await Promise.race([second.exited, delay(60_000)]);
  killHard(second.child);

  const failures = verify(o, killedStep, firstShiftId);
  if (killedStep !== 'fix') failures.push(`killed during "${killedStep}", expected "fix"`);
  return { failures, killedStep };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-crash-'));
  let failures;
  let killedStep;
  try {
    ({ failures, killedStep } = await runTest(tmp));
  } catch (err) {
    failures = [err instanceof Error ? err.message : String(err)];
  }
  if (failures.length === 0) {
    const step = STEPS.indexOf(killedStep) + 1;
    say(
      `PULL-THE-PLUG TEST: PASS — killed during "${killedStep}" (step ${step} of ${STEPS.length}), resumed from "${killedStep}", no step repeated`,
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    return 0;
  }
  say(`PULL-THE-PLUG TEST: FAIL — ${failures.join('; ')}`);
  say(`Files kept for inspection: ${tmp}`);
  return 1;
}

process.exitCode = await main();
