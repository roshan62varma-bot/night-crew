import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { ExecError, type Exec, type ExecResult } from '../src/ops/exec.js';
import { createIssue, ensurePr, labelPr, mergePr, prState } from '../src/ops/github.js';

type Call = { cmd: string; args: string[] };

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr, timedOut: false });

function fake(responder: (call: Call) => ExecResult): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (cmd, args) => {
    const call = { cmd, args };
    calls.push(call);
    return responder(call);
  };
  return { exec, calls };
}

const view = (state: string, mergeable: string): ExecResult =>
  ok(JSON.stringify({ state, mergeable, mergedAt: null }));

describe('ensurePr', () => {
  const o = { repo: 'o/r', branch: 'nightcrew/K-1', base: 'main', title: 'T', body: 'B' };

  it('returns an existing open PR without creating', async () => {
    const { exec, calls } = fake(() => ok('[{"number":7,"url":"https://github.com/o/r/pull/7"}]'));
    expect(await ensurePr(exec, o)).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      created: false
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      'pr', 'list', '--repo', 'o/r', '--head', 'nightcrew/K-1', '--state', 'open', '--json', 'number,url'
    ]);
  });

  it('creates a PR when none exists', async () => {
    const { exec, calls } = fake((c) =>
      c.args[1] === 'list' ? ok('[]') : ok('Creating...\nhttps://github.com/o/r/pull/12\n')
    );
    expect(await ensurePr(exec, o)).toEqual({
      number: 12,
      url: 'https://github.com/o/r/pull/12',
      created: true
    });
    expect(calls[1]?.args).toEqual([
      'pr', 'create', '--repo', 'o/r', '--base', 'main', '--head', 'nightcrew/K-1', '--title', 'T', '--body', 'B'
    ]);
  });

  it('treats empty list output as no PR', async () => {
    const { exec } = fake((c) => (c.args[1] === 'list' ? ok('') : ok('https://github.com/o/r/pull/3')));
    expect((await ensurePr(exec, o)).created).toBe(true);
  });

  it('throws on unparseable list output, missing URL or bad number', async () => {
    await expect(ensurePr(fake(() => ok('nope')).exec, o)).rejects.toThrow('gh pr list');
    const noUrl = fake((c) => (c.args[1] === 'list' ? ok('[]') : ok('done')));
    await expect(ensurePr(noUrl.exec, o)).rejects.toThrow('No URL');
    const badNum = fake((c) => (c.args[1] === 'list' ? ok('[]') : ok('https://github.com/o/r/pull/x')));
    await expect(ensurePr(badNum.exec, o)).rejects.toThrow('PR number');
  });

  it('throws ExecError when gh fails', async () => {
    await expect(ensurePr(fake(() => fail('boom')).exec, o)).rejects.toBeInstanceOf(ExecError);
  });
});

describe('prState', () => {
  it('parses merged and open states', async () => {
    expect(await prState(fake(() => view('MERGED', 'UNKNOWN')).exec, 'o/r', 1)).toEqual({
      merged: true,
      state: 'MERGED',
      mergeable: 'UNKNOWN'
    });
    const { exec, calls } = fake(() => view('OPEN', 'CONFLICTING'));
    expect(await prState(exec, 'o/r', 2)).toEqual({
      merged: false,
      state: 'OPEN',
      mergeable: 'CONFLICTING'
    });
    expect(calls[0]?.args).toEqual(['pr', 'view', '2', '--repo', 'o/r', '--json', 'state,mergeable,mergedAt']);
  });

  it('normalises unknown mergeable values and missing fields', async () => {
    const res = await prState(fake(() => ok('{"mergeable":"WEIRD"}')).exec, 'o/r', 1);
    expect(res).toEqual({ merged: false, state: '', mergeable: 'UNKNOWN' });
  });

  it('throws on invalid JSON', async () => {
    await expect(prState(fake(() => ok('x')).exec, 'o/r', 1)).rejects.toThrow('gh pr view');
  });
});

describe('mergePr', () => {
  it('reports already_merged without merging', async () => {
    const { exec, calls } = fake(() => view('MERGED', 'UNKNOWN'));
    expect(await mergePr(exec, 'o/r', 5)).toBe('already_merged');
    expect(calls).toHaveLength(1);
  });

  it('reports conflict from the PR state without merging', async () => {
    const { exec, calls } = fake(() => view('OPEN', 'CONFLICTING'));
    expect(await mergePr(exec, 'o/r', 5)).toBe('conflict');
    expect(calls).toHaveLength(1);
  });

  it('squash-merges and deletes the branch', async () => {
    const { exec, calls } = fake((c) => (c.args[1] === 'view' ? view('OPEN', 'MERGEABLE') : ok()));
    expect(await mergePr(exec, 'o/r', 5)).toBe('merged');
    expect(calls[1]?.args).toEqual(['pr', 'merge', '5', '--repo', 'o/r', '--squash', '--delete-branch']);
  });

  it.each(['Pull request is not mergeable', 'merge CONFLICT detected'])(
    'maps stderr %j to conflict',
    async (stderr) => {
      const { exec } = fake((c) => (c.args[1] === 'view' ? view('OPEN', 'UNKNOWN') : fail(stderr)));
      expect(await mergePr(exec, 'o/r', 5)).toBe('conflict');
    }
  );

  it('throws ExecError on other merge failures, merging only once', async () => {
    const { exec, calls } = fake((c) => (c.args[1] === 'view' ? view('OPEN', 'MERGEABLE') : fail('auth error')));
    await expect(mergePr(exec, 'o/r', 5)).rejects.toBeInstanceOf(ExecError);
    expect(calls.filter((c) => c.args[1] === 'merge')).toHaveLength(1);
  });
});

describe('labelPr', () => {
  it('creates the label then adds it', async () => {
    const { exec, calls } = fake(() => ok());
    await labelPr(exec, 'o/r', 9, 'nightcrew');
    expect(calls.map((c) => c.args)).toEqual([
      ['label', 'create', 'nightcrew', '--repo', 'o/r', '--color', 'B60205', '--force'],
      ['pr', 'edit', '9', '--repo', 'o/r', '--add-label', 'nightcrew']
    ]);
  });

  it('ignores label-create failure but not edit failure', async () => {
    const okPath = fake((c) => (c.args[0] === 'label' ? fail('exists') : ok()));
    await expect(labelPr(okPath.exec, 'o/r', 9, 'x')).resolves.toBeUndefined();
    const bad = fake((c) => (c.args[0] === 'pr' ? fail('nope') : ok()));
    await expect(labelPr(bad.exec, 'o/r', 9, 'x')).rejects.toBeInstanceOf(ExecError);
  });
});

describe('createIssue', () => {
  it('passes the body through a temp file, removes it and returns the URL', async () => {
    let bodyFile = '';
    let bodyText = '';
    const { exec, calls } = fake((c) => {
      bodyFile = c.args[c.args.indexOf('--body-file') + 1] ?? '';
      bodyText = fs.readFileSync(bodyFile, 'utf8');
      return ok('https://github.com/o/r/issues/4\n');
    });
    expect(await createIssue(exec, 'o/r', 'Title', 'Body text')).toBe('https://github.com/o/r/issues/4');
    expect(bodyText).toBe('Body text');
    expect(fs.existsSync(bodyFile)).toBe(false);
    expect(calls[0]?.args.slice(0, 6)).toEqual(['issue', 'create', '--repo', 'o/r', '--title', 'Title']);
  });

  it('removes the temp file when gh fails', async () => {
    let bodyFile = '';
    const { exec } = fake((c) => {
      bodyFile = c.args[c.args.indexOf('--body-file') + 1] ?? '';
      return fail('denied');
    });
    await expect(createIssue(exec, 'o/r', 'T', 'B')).rejects.toBeInstanceOf(ExecError);
    expect(fs.existsSync(bodyFile)).toBe(false);
  });
});
