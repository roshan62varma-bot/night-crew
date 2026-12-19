import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecError, mustExec, type Exec } from './exec.js';

export interface PrRef {
  number: number;
  url: string;
  created: boolean;
}

type Mergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Could not parse ${what} output as JSON: ${text.slice(0, 200)}`);
  }
}

function lastUrlLine(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const url = [...lines].reverse().find((l) => /^https?:\/\//.test(l));
  if (!url) throw new Error(`No URL found in gh output: ${stdout.slice(0, 200)}`);
  return url;
}

export async function ensurePr(
  exec: Exec,
  o: { repo: string; branch: string; base: string; title: string; body: string }
): Promise<PrRef> {
  const listed = await mustExec(exec, 'gh', [
    'pr',
    'list',
    '--repo',
    o.repo,
    '--head',
    o.branch,
    '--state',
    'open',
    '--json',
    'number,url'
  ]);
  const existing = parseJson<{ number: number; url: string }[]>(listed.stdout || '[]', 'gh pr list');
  const first = existing[0];
  if (first) return { number: first.number, url: first.url, created: false };

  const made = await mustExec(exec, 'gh', [
    'pr',
    'create',
    '--repo',
    o.repo,
    '--base',
    o.base,
    '--head',
    o.branch,
    '--title',
    o.title,
    '--body',
    o.body
  ]);
  const url = lastUrlLine(made.stdout);
  const number = Number.parseInt(url.split('/').filter(Boolean).pop() ?? '', 10);
  if (Number.isNaN(number)) throw new Error(`Could not parse PR number from ${url}`);
  return { number, url, created: true };
}

function toMergeable(value: unknown): Mergeable {
  return value === 'MERGEABLE' || value === 'CONFLICTING' ? value : 'UNKNOWN';
}

export async function prState(
  exec: Exec,
  repo: string,
  pr: number
): Promise<{ merged: boolean; state: string; mergeable: Mergeable }> {
  const res = await mustExec(exec, 'gh', [
    'pr',
    'view',
    String(pr),
    '--repo',
    repo,
    '--json',
    'state,mergeable,mergedAt'
  ]);
  const data = parseJson<{ state?: string; mergeable?: string }>(res.stdout, 'gh pr view');
  const state = data.state ?? '';
  return { merged: state === 'MERGED', state, mergeable: toMergeable(data.mergeable) };
}

export async function mergePr(
  exec: Exec,
  repo: string,
  pr: number
): Promise<'merged' | 'already_merged' | 'conflict'> {
  const state = await prState(exec, repo, pr);
  if (state.merged) return 'already_merged';
  if (state.mergeable === 'CONFLICTING') return 'conflict';
  const args = ['pr', 'merge', String(pr), '--repo', repo, '--squash', '--delete-branch'];
  const res = await exec('gh', args);
  if (res.code === 0) return 'merged';
  if (/not mergeable|conflict/i.test(res.stderr)) return 'conflict';
  throw new ExecError(`gh ${args.join(' ')} failed: ${res.stderr.slice(-500)}`, res);
}

export async function labelPr(
  exec: Exec,
  repo: string,
  pr: number,
  label: string
): Promise<void> {
  await exec('gh', ['label', 'create', label, '--repo', repo, '--color', 'B60205', '--force']);
  await mustExec(exec, 'gh', ['pr', 'edit', String(pr), '--repo', repo, '--add-label', label]);
}

export async function createIssue(
  exec: Exec,
  repo: string,
  title: string,
  body: string
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-issue-'));
  const file = path.join(dir, 'body.md');
  try {
    fs.writeFileSync(file, body);
    const res = await mustExec(exec, 'gh', [
      'issue',
      'create',
      '--repo',
      repo,
      '--title',
      title,
      '--body-file',
      file
    ]);
    return lastUrlLine(res.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
