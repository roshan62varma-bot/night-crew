import fs from 'node:fs';
import path from 'node:path';
import { ExecError, mustExec, type Exec } from './exec.js';

function sanitizeKey(issueKey: string): string {
  return issueKey.replaceAll(/[^A-Za-z0-9._-]/g, '-');
}

export function branchFor(issueKey: string): string {
  return `nightcrew/${sanitizeKey(issueKey)}`;
}

export function commitTag(issueKey: string): string {
  return `[nightcrew ${issueKey}]`;
}

function dropNodeModulesLink(worktree: string): void {
  const target = path.join(worktree, 'node_modules');
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fs.rmSync(target, { force: true });
  } catch {
    // nothing to drop
  }
}

function linkNodeModules(worktree: string, from: string): void {
  const target = path.join(worktree, 'node_modules');
  if (fs.existsSync(target)) return;
  fs.symlinkSync(from, target, 'junction');
}

async function excludeLocalFiles(exec: Exec, worktree: string): Promise<void> {
  const res = await mustExec(exec, 'git', ['-C', worktree, 'rev-parse', '--git-path', 'info/exclude']);
  const excludeFile = path.resolve(worktree, res.stdout.trim());
  const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = ['.nightcrew-task.md', 'node_modules'].filter((l) => !present.has(l));
  if (missing.length === 0) return;
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(excludeFile, `${prefix}${missing.join('\n')}\n`);
}

export async function prepareWorktree(
  exec: Exec,
  o: {
    repoDir: string;
    workDir: string;
    key: string;
    base: string;
    nodeModulesFrom?: string;
    /** Ref to create the branch from instead of `origin/<base>` (e.g. an already pushed branch). */
    startPoint?: string;
  }
): Promise<string> {
  const worktree = path.join(o.workDir, sanitizeKey(o.key));
  await mustExec(exec, 'git', ['-C', o.repoDir, 'fetch', 'origin', o.base]);
  if (fs.existsSync(worktree)) {
    dropNodeModulesLink(worktree);
    await exec('git', ['-C', o.repoDir, 'worktree', 'remove', '--force', worktree]);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
  await mustExec(exec, 'git', ['-C', o.repoDir, 'worktree', 'prune']);
  fs.mkdirSync(o.workDir, { recursive: true });
  await mustExec(exec, 'git', [
    '-C',
    o.repoDir,
    'worktree',
    'add',
    '-B',
    branchFor(o.key),
    worktree,
    o.startPoint ?? `origin/${o.base}`
  ]);
  if (o.nodeModulesFrom) linkNodeModules(worktree, o.nodeModulesFrom);
  await excludeLocalFiles(exec, worktree);
  return worktree;
}

export async function findNightcrewCommit(
  exec: Exec,
  worktree: string,
  key: string,
  base: string
): Promise<string | undefined> {
  const res = await mustExec(exec, 'git', [
    '-C',
    worktree,
    'log',
    '--format=%H',
    '--fixed-strings',
    '--grep',
    commitTag(key),
    `origin/${base}..HEAD`
  ]);
  const first = res.stdout.split(/\r?\n/).find((l) => l.trim() !== '');
  return first?.trim();
}

export async function commitAll(
  exec: Exec,
  worktree: string,
  message: string
): Promise<string | undefined> {
  await mustExec(exec, 'git', ['-C', worktree, 'add', '-A']);
  const staged = await exec('git', ['-C', worktree, 'diff', '--cached', '--quiet']);
  if (staged.code === 0) return undefined;
  if (staged.code !== 1) {
    throw new ExecError(`git diff --cached --quiet failed (code ${staged.code})`, staged);
  }
  await mustExec(exec, 'git', [
    '-C',
    worktree,
    '-c',
    'user.name=Night Crew',
    '-c',
    'user.email=night-crew@users.noreply.github.com',
    'commit',
    '-m',
    message
  ]);
  const head = await mustExec(exec, 'git', ['-C', worktree, 'rev-parse', 'HEAD']);
  return head.stdout.trim();
}

function countLines(field: string | undefined): number {
  const n = Number.parseInt(field ?? '', 10);
  return Number.isNaN(n) ? 0 : n;
}

export async function diffStats(
  exec: Exec,
  worktree: string,
  base: string
): Promise<{ files: string[]; changedLines: number }> {
  const res = await mustExec(exec, 'git', [
    '-C',
    worktree,
    'diff',
    '--numstat',
    `origin/${base}...HEAD`
  ]);
  const files: string[] = [];
  let changedLines = 0;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const [added, deleted, ...rest] = line.split('\t');
    changedLines += countLines(added) + countLines(deleted);
    files.push(rest.join('\t'));
  }
  return { files, changedLines };
}

function parsePorcelainPath(line: string): string {
  let file = line.slice(3);
  const arrow = file.indexOf(' -> ');
  if (arrow >= 0) file = file.slice(arrow + 4);
  if (file.length >= 2 && file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
  return file;
}

export async function changedFiles(exec: Exec, worktree: string): Promise<string[]> {
  const res = await mustExec(exec, 'git', ['-C', worktree, 'status', '--porcelain']);
  return res.stdout
    .split(/\r?\n/)
    .filter((l) => l.length > 3)
    .map(parsePorcelainPath);
}

/**
 * Throws away uncommitted edits (e.g. a Tirion run that was killed half way). Never uses `clean -x`:
 * `node_modules` is a junction to the real folder and is ignored, so it must stay untouched.
 */
export async function resetWorktree(exec: Exec, worktree: string): Promise<void> {
  await mustExec(exec, 'git', ['-C', worktree, 'reset', '--hard', 'HEAD']);
  await mustExec(exec, 'git', ['-C', worktree, 'clean', '-fd']);
}

async function attempt(step: () => unknown): Promise<void> {
  try {
    await step();
  } catch {
    // cleanup is best effort
  }
}

export async function removeWorktree(
  exec: Exec,
  repoDir: string,
  worktree: string
): Promise<void> {
  await attempt(() => dropNodeModulesLink(worktree));
  await attempt(() => exec('git', ['-C', repoDir, 'worktree', 'remove', '--force', worktree]));
  await attempt(() => fs.rmSync(worktree, { recursive: true, force: true }));
  await attempt(() => exec('git', ['-C', repoDir, 'worktree', 'prune']));
}

export async function pushBranch(exec: Exec, worktree: string, branch: string): Promise<void> {
  await mustExec(exec, 'git', [
    '-C',
    worktree,
    'push',
    '--force-with-lease',
    '-u',
    'origin',
    branch
  ]);
}
