import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShellSubagentProfile, type SubagentProfile } from '@future-agi/omega-core';
import { loadConfig, type Config } from '../src/config.js';
import type { Logger, LogEvent } from '../src/log.js';
import { realExec, mustExec } from '../src/ops/exec.js';
import { renderFixPrompt } from '../src/agents/fixer-prompt.js';
import {
  parseTirionResult,
  runFixer,
  tirionArgs,
  tirionProfile,
  type SubagentRun,
} from '../src/agents/fixer.js';
import type { TriagedIssue } from '../src/agents/triage.js';

const fakePath = fileURLToPath(new URL('./fixtures/fake-tirion.mjs', import.meta.url));

const issue: TriagedIssue = {
  key: 'AX1',
  rule: 'typescript:S7773',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: 'proj:src/x.ts',
  file: 'src/x.ts',
  line: 12,
  message: 'Prefer Number.parseInt',
  intent: 'Replace parseInt with Number.parseInt',
  autoMergeEligible: true,
  rank: 1,
};

function makeCfg(timeoutSec = 900): Config {
  return loadConfig(
    {
      SONAR_TOKEN: 't',
      SONAR_ORG: 'o',
      SONAR_PROJECT_KEY: 'p',
      TARGET_REPO: 'o/r',
      TARGET_DIR: 'C:\\target',
      TIRION_BIN: 'tirion-bin',
      TIRION_TIMEOUT_SEC: String(timeoutSec),
    },
    'C:\\root',
  );
}

function makeLogger(): Logger & { events: Omit<LogEvent, 'ts' | 'shift'>[] } {
  const events: Omit<LogEvent, 'ts' | 'shift'>[] = [];
  return {
    events,
    dir: '',
    log: (e) => {
      events.push(e);
    },
    handoff: () => undefined,
  };
}

const git = (cwd: string, ...args: string[]) => mustExec(realExec, 'git', args, { cwd });

describe('renderFixPrompt', () => {
  it('contains rule, severity, message, file:line, intent and the constraints', () => {
    const md = renderFixPrompt(issue);
    expect(md).toContain('typescript:S7773');
    expect(md).toContain('MINOR');
    expect(md).toContain('Prefer Number.parseInt');
    expect(md).toContain('src/x.ts:12');
    expect(md).toContain('File: `src/x.ts`');
    expect(md).toContain('Replace parseInt with Number.parseInt');
    expect(md).toContain(
      'Fix only this issue, in `src/x.ts` only. Keep behaviour identical. Make the smallest change that resolves the issue.',
    );
    expect(md).toContain('Do not touch tests, configs, lockfiles, package.json or any other file.');
    expect(md).toContain('Do not run installs, builds, git commands or network commands. Do not commit.');
    expect(md).toContain(
      'If the issue cannot be fixed safely, change nothing and explain why in one sentence.',
    );
  });

  it('omits the line number when the issue has none', () => {
    const noLine: TriagedIssue = { ...issue };
    delete noLine.line;
    const md = renderFixPrompt(noLine);
    expect(md).toContain('Location: src/x.ts\n');
    expect(md).not.toContain('src/x.ts:');
  });
});

describe('tirionArgs / tirionProfile', () => {
  it('builds args without a provider profile', () => {
    expect(tirionArgs(makeCfg(30), { model: 'gpt-4.1' })).toEqual([
      '--prompt',
      '@.nightcrew-task.md',
      '--format',
      'result-json',
      '--timeout',
      '30',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--access',
      'workspace',
      '--no-subagents',
      '--build-base-model',
      'gpt-4.1',
    ]);
  });

  it('adds the provider profile for a fallback', () => {
    const args = tirionArgs(makeCfg(), { profile: 'ollama', model: 'qwen' });
    expect(args.slice(-4)).toEqual(['--build-base-model', 'qwen', '--build-provider-profile', 'ollama']);
  });

  it('passes only whitelisted env keys and TIRION_*', () => {
    const profile = tirionProfile(makeCfg(100), { model: 'm' }, {
      PATH: '/bin',
      SystemRoot: 'C:\\Windows',
      TIRION_HOME: 'h',
      SONAR_TOKEN: 'secret',
      GITHUB_TOKEN: 'secret',
      OTHER: 'x',
    });
    expect(profile.env).toEqual({ PATH: '/bin', SystemRoot: 'C:\\Windows', TIRION_HOME: 'h' });
    expect(profile.command).toBe('tirion-bin');
    expect(profile.timeoutMs).toBe(160_000);
    expect(profile.id).toBe('tirion');
  });

  it('does not duplicate keys that differ only by case', () => {
    const profile = tirionProfile(makeCfg(), { model: 'm' }, { PATH: 'a', Path: 'b' });
    expect(Object.keys(profile.env ?? {})).toEqual(['PATH']);
  });

  it('defaults to process.env without leaking SONAR_*', () => {
    process.env.SONAR_TOKEN = 'leak-check';
    try {
      const env = tirionProfile(makeCfg(), { model: 'm' }).env ?? {};
      expect(Object.keys(env).some((k) => k.startsWith('SONAR_'))).toBe(false);
    } finally {
      delete process.env.SONAR_TOKEN;
    }
  });
});

describe('parseTirionResult', () => {
  it('parses result-json', () => {
    const r = parseTirionResult(
      '{"outcome":{"status":"completed"},"final_text":"done","session_id":"s1"}',
      '',
    );
    expect(r).toEqual({ outcome: 'completed', finalText: 'done', sessionId: 's1', rateLimited: false });
  });

  it('uses the error text when there is no final_text', () => {
    expect(parseTirionResult('{"outcome":{"status":"failed"},"error":"boom"}', '').finalText).toBe('boom');
    expect(parseTirionResult('{"error":{"message":"bad"}}', '').finalText).toBe('bad');
    expect(parseTirionResult('{"error":{}}', '').finalText).toBe('');
  });

  it('falls back to the last 500 chars of stderr for non-JSON', () => {
    const stderr = `${'a'.repeat(600)}END`;
    const r = parseTirionResult('not json', stderr);
    expect(r.outcome).toBeUndefined();
    expect(r.finalText).toHaveLength(500);
    expect(r.finalText.endsWith('END')).toBe(true);
    expect(parseTirionResult('[1]', 'e').finalText).toBe('e');
  });

  it('detects rate limits and parses retry-after', () => {
    const text = 'Copilot 429 Too Many Requests: Rate Limit hit, retry after 2h 50m 03s';
    expect(parseTirionResult('', text)).toMatchObject({ rateLimited: true, retryAfterSec: 10203 });
    expect(parseTirionResult(text, '').rateLimited).toBe(true);
    expect(parseTirionResult('', '429 rate limit, retry after 45s').retryAfterSec).toBe(45);
    expect(parseTirionResult('', '429 rate limit, retry after 5m').retryAfterSec).toBe(300);
    expect(parseTirionResult('', '429 rate limit').retryAfterSec).toBeUndefined();
    expect(parseTirionResult('', '429 rate limit, retry after 1h43m51s').retryAfterSec).toBe(6231);
    expect(parseTirionResult('', '429 rate limit, Retry After 45s.').retryAfterSec).toBe(45);
    expect(parseTirionResult('', '429 rate limit, retry after a while').retryAfterSec).toBeUndefined();
    expect(parseTirionResult('', '429 rate limit, retry after 5 seconds').retryAfterSec).toBe(5);
  });

  it.each(['HTTP 429', 'Rate Limit exceeded', 'usage limit exceeded', 'Limit Reached for today'])(
    'treats %j on a failed run as rate limited',
    (text) => {
      expect(parseTirionResult('', text).rateLimited).toBe(true);
      expect(parseTirionResult('{"outcome":{"status":"failed"}}', text).rateLimited).toBe(true);
    },
  );

  it('does not treat a completed run that mentions rate limits as rate limited', () => {
    const stdout = '{"outcome":{"status":"completed"},"final_text":"added 429 handling for the rate limit"}';
    expect(parseTirionResult(stdout, '').rateLimited).toBe(false);
  });

  it('does not treat an incomplete run with rate limit wording elsewhere in the JSON as rate limited', () => {
    const stdout = JSON.stringify({
      outcome: { status: 'incomplete' },
      answer: 'Handled the rate limit wording',
      events: [{ text: 'HTTP 429 rate limit docs' }],
    });
    expect(parseTirionResult(stdout, '').rateLimited).toBe(false);
  });

  it('tests JSON runs against the error text and the last 2000 chars of stderr only', () => {
    const failed = '{"outcome":{"status":"failed"}';
    expect(parseTirionResult(`${failed},"error":"429 rate limit"}`, '').rateLimited).toBe(true);
    expect(parseTirionResult(`${failed}}`, `${'x'.repeat(3000)} rate limit`).rateLimited).toBe(true);
    expect(parseTirionResult(`${failed}}`, `rate limit ${'x'.repeat(3000)}`).rateLimited).toBe(false);
  });

  it('uses the incomplete answer as text when final_text is empty', () => {
    const outcome = { status: 'incomplete', answer: 'check failed elsewhere' };
    expect(parseTirionResult(JSON.stringify({ outcome, final_text: '' }), '').finalText).toBe(
      'check failed elsewhere',
    );
    expect(parseTirionResult(JSON.stringify({ outcome: { status: 'incomplete' }, answer: 'top' }), '').finalText).toBe(
      'top',
    );
    expect(parseTirionResult(JSON.stringify({ outcome, final_text: 'real' }), '').finalText).toBe('real');
  });

  it('does not match unrelated text', () => {
    expect(parseTirionResult('', 'build failed: 14290 bytes').rateLimited).toBe(false);
    expect(parseTirionResult('', 'syntax error').rateLimited).toBe(false);
  });
});

describe('runFixer (fake Tirion through the real Omega runner)', () => {
  let root: string;
  let worktree: string;
  let effects: string;
  const exec = realExec;

  const profileFor = (mode: string, timeoutMs = 30_000): SubagentProfile =>
    createShellSubagentProfile({
      id: 'tirion',
      name: 'fake',
      command: process.execPath,
      args: [fakePath],
      timeoutMs,
      env: { FAKE_TIRION_MODE: mode, FAKE_TIRION_EFFECTS: effects },
    });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-fixer-'));
    worktree = path.join(root, 'wt');
    effects = path.join(root, 'effects.jsonl');
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'src', 'x.ts'), 'export const x = 1;\n');
    await git(worktree, 'init', '-q');
    await git(worktree, 'config', 'user.name', 'Tester');
    await git(worktree, 'config', 'user.email', 'tester@example.com');
    await git(worktree, 'add', '-A');
    await git(worktree, 'commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fix = (mode: string, extra: { timeoutSec?: number; timeoutMs?: number; run?: SubagentRun } = {}) => {
    const log = makeLogger();
    const result = runFixer({
      issue,
      worktree,
      cfg: makeCfg(extra.timeoutSec),
      model: { model: 'gpt-4.1' },
      exec,
      log,
      run: extra.run,
      profileOverride: profileFor(mode, extra.timeoutMs),
    });
    return { result, log };
  };

  it('edit -> changed, lists the file, removes the task file, logs events', async () => {
    const { result, log } = fix('edit');
    const r = await result;
    expect(r).toMatchObject({
      status: 'changed',
      outcome: 'completed',
      summary: 'fixed',
      model: 'gpt-4.1',
      changedFiles: ['src/x.ts'],
      sessionId: 'sess_fake',
    });
    expect(r.durationMs).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(worktree, 'src', 'x.ts'), 'utf8')).toContain('fixed by fake tirion');
    expect(fs.existsSync(path.join(worktree, '.nightcrew-task.md'))).toBe(false);
    expect(log.events.map((e) => e.event)).toEqual(['tirion_started', 'tirion_finished']);
    expect(log.events[0]).toMatchObject({ agent: 'fixer', issue: 'AX1', detail: { model: 'gpt-4.1' } });
    expect(log.events[1]?.detail).toMatchObject({ status: 'changed', changedFiles: ['src/x.ts'] });
    expect(fs.readFileSync(effects, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('noop -> no_change', async () => {
    const r = await fix('noop').result;
    expect(r.status).toBe('no_change');
    expect(r.changedFiles).toEqual([]);
  });

  it('fail -> failed', async () => {
    const r = await fix('fail').result;
    expect(r.status).toBe('failed');
    expect(r.outcome).toBe('failed');
  });

  it('hang with a short timeout -> timed_out', async () => {
    const r = await fix('hang', { timeoutSec: 1, timeoutMs: 2000 }).result;
    expect(r.status).toBe('timed_out');
    expect(fs.existsSync(path.join(worktree, '.nightcrew-task.md'))).toBe(false);
  }, 30_000);

  it('ratelimit -> rate_limited with retryAfterSec', async () => {
    const r = await fix('ratelimit').result;
    expect(r.status).toBe('rate_limited');
    expect(r.retryAfterSec).toBe(10203);
  });

  const incompleteRun = (exitCode: number, edit: boolean): SubagentRun => () => {
    if (edit) fs.writeFileSync(path.join(worktree, 'src', 'x.ts'), 'export const x = 2;\n');
    const stdout = JSON.stringify({ outcome: { status: 'incomplete', answer: 'lint failed elsewhere' }, final_text: '' });
    return Promise.resolve({ exitCode, stdout, stderr: '', timedOut: false, durationMs: 1 });
  };

  it('incomplete with exit 0 and changed files -> changed, using the answer as summary', async () => {
    const r = await fix('edit', { run: incompleteRun(0, true) }).result;
    expect(r).toMatchObject({
      status: 'changed',
      outcome: 'incomplete',
      summary: 'lint failed elsewhere',
      changedFiles: ['src/x.ts'],
    });
  });

  it('incomplete without changed files or with a non-zero exit stays failed', async () => {
    expect((await fix('edit', { run: incompleteRun(0, false) }).result).status).toBe('failed');
    expect((await fix('edit', { run: incompleteRun(1, true) }).result).status).toBe('failed');
  });

  it('does not expose parent-only env vars to the child', async () => {
    process.env.NIGHTCREW_SECRET_TEST = 'parent-only';
    try {
      await fix('noop').result;
    } finally {
      delete process.env.NIGHTCREW_SECRET_TEST;
    }
    const line = JSON.parse(fs.readFileSync(effects, 'utf8').trim()) as { env: string[] };
    expect(line.env).toContain('FAKE_TIRION_MODE');
    expect(line.env).not.toContain('NIGHTCREW_SECRET_TEST');
  });

  it('turns an error thrown by run into failed without throwing', async () => {
    const { result, log } = fix('edit', {
      run: () => Promise.reject(new Error('spawn blew up')),
    });
    const r = await result;
    expect(r).toMatchObject({ status: 'failed', summary: 'spawn blew up', changedFiles: [] });
    expect(fs.existsSync(path.join(worktree, '.nightcrew-task.md'))).toBe(false);
    expect(log.events.at(-1)?.event).toBe('tirion_finished');
  });

  it('handles a non-Error rejection and a failing git status', async () => {
    const r1 = await fix('edit', { run: () => Promise.reject('plain string') }).result;
    expect(r1.summary).toBe('plain string');
    const r2 = await runFixer({
      issue,
      worktree,
      cfg: makeCfg(),
      model: { model: 'm' },
      exec: () => Promise.resolve({ code: 128, stdout: '', stderr: 'fatal', timedOut: false }),
      log: makeLogger(),
      run: () =>
        Promise.resolve({ exitCode: 0, stdout: '{"outcome":{"status":"completed"}}', stderr: '', timedOut: false, durationMs: 1 }),
    });
    expect(r2.status).toBe('failed');
  });

  it('uses the config-built profile when no override is given', async () => {
    let seen: SubagentProfile | undefined;
    const r = await runFixer({
      issue,
      worktree,
      cfg: makeCfg(),
      model: { profile: 'ollama', model: 'qwen' },
      exec,
      log: makeLogger(),
      run: (input) => {
        seen = input.profile;
        return Promise.resolve({ exitCode: 0, stdout: '{"outcome":{"status":"completed"}}', stderr: '', timedOut: false, durationMs: 5 });
      },
    });
    expect(r.status).toBe('no_change');
    expect(seen?.command).toBe('tirion-bin');
    expect(seen?.args).toContain('ollama');
  });
});
