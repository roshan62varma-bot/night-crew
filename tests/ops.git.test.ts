import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realExec, mustExec, ExecError, type Exec } from '../src/ops/exec.js';
import {
  branchFor,
  changedFiles,
  commitAll,
  commitTag,
  diffStats,
  findNightcrewCommit,
  prepareWorktree,
  pushBranch,
  removeWorktree,
  resetWorktree
} from '../src/ops/git.js';

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await mustExec(realExec, 'git', args, { cwd })).stdout.trim();

async function cloneWithIdentity(origin: string, dest: string): Promise<void> {
  await mustExec(realExec, 'git', ['clone', origin, dest]);
  await git(dest, 'config', 'user.name', 'Tester');
  await git(dest, 'config', 'user.email', 'tester@example.com');
}

async function gitTransportWorks(): Promise<boolean> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-probe-'));
  try {
    const repo = path.join(dir, 'r');
    await mustExec(realExec, 'git', ['init', '-q', repo]);
    return (await realExec('git', ['ls-remote', repo])).code === 0;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function junctionsWork(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-probe-'));
  try {
    fs.symlinkSync(dir, path.join(dir, 'j'), 'junction');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Some sandboxes cannot run local-path git transport or create junctions; skip then.
const gitReady = await gitTransportWorks();
const canJunction = junctionsWork();

describe.skipIf(!gitReady)('ops/git (real git)', () => {
  let root: string;
  let origin: string;
  let repoDir: string;
  let other: string;
  let workDir: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-git-'));
    origin = path.join(root, 'origin.git');
    repoDir = path.join(root, 'repo');
    other = path.join(root, 'other');
    workDir = path.join(root, 'work');
    const seed = path.join(root, 'seed');
    await mustExec(realExec, 'git', ['-c', 'init.defaultBranch=main', 'init', seed]);
    await git(seed, 'config', 'user.name', 'Tester');
    await git(seed, 'config', 'user.email', 'tester@example.com');
    fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-m', 'initial');
    await git(seed, 'branch', '-M', 'main');
    await mustExec(realExec, 'git', ['clone', '--bare', seed, origin]);
    await mustExec(realExec, 'git', ['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    await cloneWithIdentity(origin, repoDir);
    await cloneWithIdentity(origin, other);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('prepareWorktree creates a branch at origin/main and excludes local files', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K:1', base: 'main' });
    expect(wt).toBe(path.join(workDir, 'K-1'));
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('nightcrew/K-1');
    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(await git(repoDir, 'rev-parse', 'origin/main'));
    const exclude = path.resolve(wt, await git(wt, 'rev-parse', '--git-path', 'info/exclude'));
    const text = fs.readFileSync(exclude, 'utf8');
    expect(text).toContain('.nightcrew-task.md');
    expect(text).toContain('node_modules');
    fs.writeFileSync(path.join(wt, '.nightcrew-task.md'), 'task');
    expect(await changedFiles(realExec, wt)).toEqual([]);
  });

  it('can be called twice for the same key, replacing the stale worktree', async () => {
    const first = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-1', base: 'main' });
    fs.writeFileSync(path.join(first, 'stale.txt'), 'stale');
    const second = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-1', base: 'main' });
    expect(second).toBe(first);
    expect(fs.existsSync(path.join(second, 'stale.txt'))).toBe(false);
    const text = fs.readFileSync(
      path.resolve(second, await git(second, 'rev-parse', '--git-path', 'info/exclude')),
      'utf8'
    );
    expect(text.match(/node_modules/g)).toHaveLength(1);
  });

  it('fetches new commits pushed by another clone', async () => {
    fs.writeFileSync(path.join(other, 'b.txt'), 'new\n');
    await git(other, 'add', '-A');
    await git(other, 'commit', '-m', 'second');
    await git(other, 'push', 'origin', 'main');
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-2', base: 'main' });
    expect(fs.existsSync(path.join(wt, 'b.txt'))).toBe(true);
  });

  it.skipIf(!canJunction)('creates a node_modules junction when nodeModulesFrom is given', async () => {
    const nm = path.join(root, 'shared_modules');
    fs.mkdirSync(nm);
    fs.writeFileSync(path.join(nm, 'marker.txt'), 'm');
    const wt = await prepareWorktree(realExec, {
      repoDir,
      workDir,
      key: 'K-3',
      base: 'main',
      nodeModulesFrom: nm
    });
    expect(fs.existsSync(path.join(wt, 'node_modules', 'marker.txt'))).toBe(true);
    expect(await changedFiles(realExec, wt)).toEqual([]);
    // re-preparing must not follow the junction and delete the shared folder's content
    await prepareWorktree(realExec, { repoDir, workDir, key: 'K-3', base: 'main', nodeModulesFrom: nm });
    expect(fs.existsSync(path.join(nm, 'marker.txt'))).toBe(true);
    await removeWorktree(realExec, repoDir, wt);
    expect(fs.existsSync(path.join(nm, 'marker.txt'))).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it.skipIf(!canJunction)('replaces a stale node_modules folder with the junction', async () => {
    const nm = path.join(root, 'shared_modules');
    fs.mkdirSync(nm);
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-4', base: 'main' });
    fs.mkdirSync(path.join(wt, 'node_modules'));
    const again = await prepareWorktree(realExec, {
      repoDir,
      workDir,
      key: 'K-4',
      base: 'main',
      nodeModulesFrom: nm
    });
    expect(fs.lstatSync(path.join(again, 'node_modules')).isSymbolicLink()).toBe(true);
  });

  it('commitAll returns undefined without changes and a SHA with changes', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-5', base: 'main' });
    expect(await commitAll(realExec, wt, 'nothing')).toBeUndefined();
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    expect(await changedFiles(realExec, wt)).toEqual(['c.txt']);
    const sha = await commitAll(realExec, wt, 'fix: thing');
    expect(sha).toBe(await git(wt, 'rev-parse', 'HEAD'));
    expect(await git(wt, 'log', '-1', '--format=%an <%ae>')).toBe(
      'Night Crew <night-crew@users.noreply.github.com>'
    );
    expect(await changedFiles(realExec, wt)).toEqual([]);
  });

  it('findNightcrewCommit finds the tagged commit and ignores others', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-6', base: 'main' });
    expect(await findNightcrewCommit(realExec, wt, 'K-6', 'main')).toBeUndefined();
    fs.writeFileSync(path.join(wt, 'x.txt'), '1\n');
    await commitAll(realExec, wt, 'unrelated change');
    expect(await findNightcrewCommit(realExec, wt, 'K-6', 'main')).toBeUndefined();
    fs.writeFileSync(path.join(wt, 'y.txt'), '2\n');
    const sha = await commitAll(realExec, wt, `fix it ${commitTag('K-6')}`);
    expect(await findNightcrewCommit(realExec, wt, 'K-6', 'main')).toBe(sha);
    expect(await findNightcrewCommit(realExec, wt, 'K-7', 'main')).toBeUndefined();
  });

  it('diffStats counts added and deleted lines and lists files', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-8', base: 'main' });
    expect(await diffStats(realExec, wt, 'main')).toEqual({ files: [], changedLines: 0 });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'two\nthree\n'); // -1 +2
    fs.writeFileSync(path.join(wt, 'new.txt'), 'x\ny\nz\n'); // +3
    fs.writeFileSync(path.join(wt, 'bin.dat'), Buffer.from([0, 1, 2, 0, 255, 0])); // binary: 0
    await commitAll(realExec, wt, 'change');
    const stats = await diffStats(realExec, wt, 'main');
    expect(stats.changedLines).toBe(6);
    expect([...stats.files].sort()).toEqual(['a.txt', 'bin.dat', 'new.txt']);
  });

  it('changedFiles lists modified, untracked and renamed paths', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-9', base: 'main' });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
    fs.writeFileSync(path.join(wt, 'u.txt'), 'u\n');
    expect((await changedFiles(realExec, wt)).sort()).toEqual(['a.txt', 'u.txt']);
    await git(wt, 'mv', 'a.txt', 'renamed.txt');
    expect((await changedFiles(realExec, wt)).sort()).toEqual(['renamed.txt', 'u.txt']);
  });

  it('removeWorktree leaves no folder and never throws', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-10', base: 'main' });
    await removeWorktree(realExec, repoDir, wt);
    expect(fs.existsSync(wt)).toBe(false);
    expect(await git(repoDir, 'worktree', 'list', '--porcelain')).not.toContain('K-10');
    await expect(removeWorktree(realExec, repoDir, wt)).resolves.toBeUndefined();
    const throwing: Exec = () => Promise.reject(new Error('boom'));
    await expect(removeWorktree(throwing, repoDir, wt)).resolves.toBeUndefined();
  });

  it('pushBranch pushes our branch to origin, also after a force update', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-11', base: 'main' });
    fs.writeFileSync(path.join(wt, 'p.txt'), 'p\n');
    const sha = await commitAll(realExec, wt, `push ${commitTag('K-11')}`);
    await pushBranch(realExec, wt, branchFor('K-11'));
    expect(await git(origin, 'rev-parse', 'refs/heads/nightcrew/K-11')).toBe(sha);
    // rebuild the worktree from scratch and push again (history diverges from the remote branch)
    const wt2 = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-11', base: 'main' });
    await git(repoDir, 'fetch', 'origin');
    fs.writeFileSync(path.join(wt2, 'q.txt'), 'q\n');
    const sha2 = await commitAll(realExec, wt2, 'second attempt');
    await pushBranch(realExec, wt2, branchFor('K-11'));
    expect(await git(origin, 'rev-parse', 'refs/heads/nightcrew/K-11')).toBe(sha2);
  }, 60_000);

  it('prepareWorktree builds from startPoint when given, keeping an already pushed commit', async () => {
    const first = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-13', base: 'main' });
    fs.writeFileSync(path.join(first, 'r.txt'), 'r\n');
    const sha = await commitAll(realExec, first, `resume ${commitTag('K-13')}`);
    await pushBranch(realExec, first, branchFor('K-13'));
    await removeWorktree(realExec, repoDir, first);
    await git(repoDir, 'fetch', 'origin', `+refs/heads/${branchFor('K-13')}:refs/remotes/origin/${branchFor('K-13')}`);
    const wt = await prepareWorktree(realExec, {
      repoDir,
      workDir,
      key: 'K-13',
      base: 'main',
      startPoint: `origin/${branchFor('K-13')}`
    });
    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(sha);
    expect(await findNightcrewCommit(realExec, wt, 'K-13', 'main')).toBe(sha);
  }, 60_000);

  it.skipIf(!canJunction)('resetWorktree drops dirty and untracked files but keeps the node_modules junction', async () => {
    const nm = path.join(root, 'shared_modules');
    fs.mkdirSync(nm);
    fs.writeFileSync(path.join(nm, 'marker.txt'), 'm');
    const wt = await prepareWorktree(realExec, {
      repoDir,
      workDir,
      key: 'K-14',
      base: 'main',
      nodeModulesFrom: nm
    });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial edit\n');
    fs.mkdirSync(path.join(wt, 'newdir'));
    fs.writeFileSync(path.join(wt, 'newdir', 'u.txt'), 'u\n');
    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'u\n');
    fs.writeFileSync(path.join(wt, '.nightcrew-task.md'), 'task');
    expect((await changedFiles(realExec, wt)).length).toBeGreaterThan(0);
    await resetWorktree(realExec, wt);
    expect(await changedFiles(realExec, wt)).toEqual([]);
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8').trim()).toBe('one');
    expect(fs.existsSync(path.join(wt, 'untracked.txt'))).toBe(false);
    expect(fs.existsSync(path.join(wt, 'newdir'))).toBe(false);
    expect(fs.existsSync(path.join(wt, '.nightcrew-task.md'))).toBe(true);
    expect(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(wt, 'node_modules', 'marker.txt'))).toBe(true);
    expect(fs.existsSync(path.join(nm, 'marker.txt'))).toBe(true);
  });

  it('resetWorktree throws ExecError outside a git worktree', async () => {
    await expect(resetWorktree(realExec, path.join(root, 'not-a-repo'))).rejects.toBeInstanceOf(ExecError);
  });

  it('pushBranch throws ExecError when the push fails', async () => {
    const wt = await prepareWorktree(realExec, { repoDir, workDir, key: 'K-12', base: 'main' });
    await git(wt, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
    await expect(pushBranch(realExec, wt, branchFor('K-12'))).rejects.toBeInstanceOf(ExecError);
  });
});
