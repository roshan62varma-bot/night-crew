import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { LlmUnavailableError } from '../src/llm.js';
import {
  DEFAULT_FAKE_TIRION,
  OFFLINE_ISSUE,
  createOfflineExec,
  createOfflineSonar,
  fakeTirionProfile,
  fakeTirionScript,
  offlineLlm,
  type OfflineGhState,
} from '../src/offline.js';
import type { Exec, ExecResult } from '../src/ops/exec.js';

const done: ExecResult = { code: 0, stdout: 'real', stderr: '', timedOut: false };

describe('offline fakes', () => {
  let dir: string;
  let statePath: string;
  const real = vi.fn<Exec>(() => Promise.resolve(done));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-offline-'));
    statePath = path.join(dir, 'offline', 'gh.json');
    real.mockClear();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fake sonar returns the one issue and an OK gate', async () => {
    const sonar = createOfflineSonar();
    expect(await sonar.openIssues()).toEqual([OFFLINE_ISSUE]);
    expect(await sonar.issueCount()).toBe(1);
    expect(await sonar.prGate(1)).toBe('OK');
  });

  it('the offline llm is unavailable', async () => {
    await expect(offlineLlm.complete('s', 'u')).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it('passes everything except gh to the real exec', async () => {
    const exec = createOfflineExec(real, statePath, 'o/r');
    expect(await exec('git', ['status'], { cwd: 'x' })).toBe(done);
    expect(real).toHaveBeenCalledWith('git', ['status'], { cwd: 'x' });
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it('records PR create/merge in a file that survives a restart', async () => {
    const exec = createOfflineExec(real, statePath, 'o/r');
    const gh = async (...args: string[]): Promise<string> => (await exec('gh', args)).stdout;
    expect(JSON.parse(await gh('pr', 'list', '--head', 'b', '--state', 'open'))).toEqual([]);
    expect(await gh('pr', 'create', '--head', 'b', '--title', 't')).toBe('https://github.com/o/r/pull/1\n');

    const restarted = createOfflineExec(real, statePath, 'o/r');
    const listed = await restarted('gh', ['pr', 'list', '--head', 'b']);
    expect(JSON.parse(listed.stdout)).toEqual([{ number: 1, url: 'https://github.com/o/r/pull/1' }]);
    expect(JSON.parse((await restarted('gh', ['pr', 'view', '1'])).stdout)).toEqual({
      state: 'OPEN',
      mergeable: 'MERGEABLE',
    });
    await restarted('gh', ['pr', 'merge', '1']);
    await restarted('gh', ['pr', 'merge', '1']);
    await restarted('gh', ['label', 'create', 'x']);
    expect(JSON.parse((await restarted('gh', ['pr', 'view', '1'])).stdout)).toMatchObject({ state: 'MERGED' });
    expect(JSON.parse((await restarted('gh', ['pr', 'list', '--head', 'b'])).stdout)).toEqual([]);

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as OfflineGhState;
    expect(state).toMatchObject({ created: 1, merged: 1 });
    expect(state.calls).toContain('label create');
  });

  it('builds a node profile for the fake Tirion with only FAKE_TIRION_* extras', () => {
    const cfg = loadConfig(
      { SONAR_TOKEN: 't', SONAR_ORG: 'o', SONAR_PROJECT_KEY: 'p', TARGET_REPO: 'o/r', TARGET_DIR: dir },
      dir,
    );
    const profile = fakeTirionProfile(cfg, { model: 'm' }, 'fake.mjs', {
      PATH: '/bin',
      FAKE_TIRION_MODE: 'hang',
      SONAR_TOKEN: 'secret',
    });
    expect(profile.command).toBe(process.execPath);
    expect(profile.args?.[0]).toBe('fake.mjs');
    expect(profile.args).toContain('--prompt');
    expect(profile.env).toEqual({ PATH: '/bin', FAKE_TIRION_MODE: 'hang' });
  });

  it('uses TIRION_BIN as the fake script only when it is a script', () => {
    expect(fakeTirionScript({ TIRION_BIN: 'tirion' })).toBe(DEFAULT_FAKE_TIRION);
    expect(fakeTirionScript({})).toBe(DEFAULT_FAKE_TIRION);
    expect(fakeTirionScript({ TIRION_BIN: 'dir/fake.mjs' })).toBe(path.resolve('dir/fake.mjs'));
  });
});
