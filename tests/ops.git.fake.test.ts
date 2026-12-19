import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecError, type Exec, type ExecResult } from '../src/ops/exec.js';
import {
  branchFor,
  changedFiles,
  commitAll,
  commitTag,
  diffStats,
  findNightcrewCommit,
  prepareWorktree,
  pushBranch,
  removeWorktree
} from '../src/ops/git.js';

type Call = { cmd: string; args: string[] };

const res = (stdout = '', code = 0, stderr = ''): ExecResult => ({
  code,
  stdout,
  stderr,
  timedOut: false
});

function fake(responder: (call: Call) => ExecResult | void): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (cmd, args) => {
    const call = { cmd, args };
    calls.push(call);
    return responder(call) ?? res();
  };
  return { exec, calls };
}

describe('ops/git (fake exec)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-gitfake-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('branchFor and commitTag sanitise and format', () => {
    expect(branchFor('proj:AB/12 x')).toBe('nightcrew/proj-AB-12-x');
    expect(branchFor('a.b_c-d')).toBe('nightcrew/a.b_c-d');
    expect(commitTag('K-1')).toBe('[nightcrew K-1]');
  });

  describe('prepareWorktree', () => {
    const responder = (c: Call): ExecResult | void =>
      c.args.includes('rev-parse') ? res('info/exclude\n') : undefined;

    it('fetches, prunes, adds the worktree and writes excludes', async () => {
      const { exec, calls } = fake(responder);
      const workDir = path.join(root, 'work');
      const wt = await prepareWorktree(exec, {
        repoDir: 'repo',
        workDir,
        key: 'K:1',
        base: 'main'
      });
      expect(wt).toBe(path.join(workDir, 'K-1'));
      expect(calls.map((c) => c.args.slice(0, 4).join(' '))).toEqual([
        '-C repo fetch origin',
        '-C repo worktree prune',
        '-C repo worktree add',
        `-C ${wt} rev-parse --git-path`
      ]);
      expect(calls[2]?.args).toEqual([
        '-C', 'repo', 'worktree', 'add', '-B', 'nightcrew/K-1', wt, 'origin/main'
      ]);
      const text = fs.readFileSync(path.join(wt, 'info', 'exclude'), 'utf8');
      expect(text).toBe('.nightcrew-task.md\nnode_modules\n');
    });

    it('replaces a stale worktree and does not duplicate excludes', async () => {
      const workDir = path.join(root, 'work');
      const stale = path.join(workDir, 'K-2');
      fs.mkdirSync(stale, { recursive: true });
      fs.writeFileSync(path.join(stale, 'stale.txt'), 's');
      const { exec, calls } = fake((c) => {
        if (c.args.includes('add')) fs.mkdirSync(stale, { recursive: true });
        return responder(c);
      });
      await prepareWorktree(exec, { repoDir: 'repo', workDir, key: 'K-2', base: 'main' });
      expect(calls.some((c) => c.args.includes('remove'))).toBe(true);
      expect(fs.existsSync(path.join(stale, 'stale.txt'))).toBe(false);
      await prepareWorktree(exec, { repoDir: 'repo', workDir, key: 'K-2', base: 'main' });
      const text = fs.readFileSync(path.join(stale, 'info', 'exclude'), 'utf8');
      expect(text.match(/node_modules/g)).toHaveLength(1);
    });

    it('appends to an exclude file lacking a trailing newline', async () => {
      const workDir = path.join(root, 'work');
      const wt = path.join(workDir, 'K-3');
      const { exec } = fake((c) => {
        if (c.args.includes('add')) {
          fs.mkdirSync(path.join(wt, 'info'), { recursive: true });
          fs.writeFileSync(path.join(wt, 'info', 'exclude'), '# x\nnode_modules');
        }
        return responder(c);
      });
      await prepareWorktree(exec, { repoDir: 'repo', workDir, key: 'K-3', base: 'main' });
      expect(fs.readFileSync(path.join(wt, 'info', 'exclude'), 'utf8')).toBe(
        '# x\nnode_modules\n.nightcrew-task.md\n'
      );
    });

    it('keeps an existing node_modules instead of linking', async () => {
      const workDir = path.join(root, 'work');
      const wt = path.join(workDir, 'K-4');
      const { exec } = fake((c) => {
        if (c.args.includes('add')) fs.mkdirSync(path.join(wt, 'node_modules'), { recursive: true });
        return responder(c);
      });
      await prepareWorktree(exec, {
        repoDir: 'repo',
        workDir,
        key: 'K-4',
        base: 'main',
        nodeModulesFrom: path.join(root, 'shared')
      });
      expect(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink()).toBe(false);
    });

    it('throws ExecError when fetch fails', async () => {
      const { exec } = fake((c) => (c.args.includes('fetch') ? res('', 128, 'no remote') : undefined));
      await expect(
        prepareWorktree(exec, { repoDir: 'repo', workDir: root, key: 'K', base: 'main' })
      ).rejects.toBeInstanceOf(ExecError);
    });
  });

  describe('findNightcrewCommit', () => {
    it('returns the first SHA or undefined', async () => {
      const found = fake(() => res('\nabc123\ndef456\n'));
      expect(await findNightcrewCommit(found.exec, 'wt', 'K-1', 'main')).toBe('abc123');
      expect(found.calls[0]?.args).toEqual([
        '-C', 'wt', 'log', '--format=%H', '--fixed-strings', '--grep', '[nightcrew K-1]', 'origin/main..HEAD'
      ]);
      expect(await findNightcrewCommit(fake(() => res('')).exec, 'wt', 'K-1', 'main')).toBeUndefined();
    });
  });

  describe('commitAll', () => {
    it('returns undefined when nothing is staged', async () => {
      const { exec, calls } = fake(() => res());
      expect(await commitAll(exec, 'wt', 'm')).toBeUndefined();
      expect(calls).toHaveLength(2);
    });

    it('commits with the Night Crew identity and returns HEAD', async () => {
      const { exec, calls } = fake((c) => {
        if (c.args.includes('--quiet')) return res('', 1);
        if (c.args.includes('rev-parse')) return res('deadbeef\n');
      });
      expect(await commitAll(exec, 'wt', 'msg')).toBe('deadbeef');
      expect(calls[2]?.args).toEqual([
        '-C', 'wt', '-c', 'user.name=Night Crew', '-c', 'user.email=night-crew@users.noreply.github.com',
        'commit', '-m', 'msg'
      ]);
    });

    it('throws when git diff fails unexpectedly', async () => {
      const { exec } = fake((c) => (c.args.includes('--quiet') ? res('', 129, 'bad') : undefined));
      await expect(commitAll(exec, 'wt', 'm')).rejects.toBeInstanceOf(ExecError);
    });
  });

  it('diffStats sums added and deleted lines, binary counts 0', async () => {
    const out = '1\t2\ta.txt\n3\t0\tdir/b c.txt\n-\t-\tbin.dat\n\n';
    const { exec, calls } = fake(() => res(out));
    expect(await diffStats(exec, 'wt', 'main')).toEqual({
      files: ['a.txt', 'dir/b c.txt', 'bin.dat'],
      changedLines: 6
    });
    expect(calls[0]?.args).toEqual(['-C', 'wt', 'diff', '--numstat', 'origin/main...HEAD']);
  });

  it('changedFiles parses porcelain output', async () => {
    const out = ' M a.txt\n?? u.txt\nR  old.txt -> new.txt\n?? "q w.txt"\n';
    const { exec } = fake(() => res(out));
    expect(await changedFiles(exec, 'wt')).toEqual(['a.txt', 'u.txt', 'new.txt', 'q w.txt']);
  });

  it('removeWorktree removes the folder and never throws', async () => {
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt);
    const { exec, calls } = fake(() => res());
    await removeWorktree(exec, 'repo', wt);
    expect(fs.existsSync(wt)).toBe(false);
    expect(calls.map((c) => c.args[3])).toEqual(['remove', 'prune']);
    const throwing: Exec = () => Promise.reject(new Error('boom'));
    await expect(removeWorktree(throwing, 'repo', wt)).resolves.toBeUndefined();
  });

  it('pushBranch uses force-with-lease and throws on failure', async () => {
    const ok = fake(() => res());
    await pushBranch(ok.exec, 'wt', 'nightcrew/K-1');
    expect(ok.calls[0]?.args).toEqual([
      '-C', 'wt', 'push', '--force-with-lease', '-u', 'origin', 'nightcrew/K-1'
    ]);
    const bad = fake(() => res('', 1, 'rejected'));
    await expect(pushBranch(bad.exec, 'wt', 'b')).rejects.toBeInstanceOf(ExecError);
  });
});
