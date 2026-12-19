import { describe, it, expect } from 'vitest';
import { realExec, shellExec, mustExec, ExecError, taskkillPath } from '../src/ops/exec.js';

describe('exec', () => {
  it('returns code and stdout of a node process', async () => {
    const res = await realExec(process.execPath, ['-e', 'process.stdout.write("hello")']);
    expect(res).toMatchObject({ code: 0, stdout: 'hello', timedOut: false });
  });

  it('does not reject on a non-zero exit and captures stderr', async () => {
    const res = await realExec(process.execPath, [
      '-e',
      'process.stderr.write("bad"); process.exit(3)'
    ]);
    expect(res.code).toBe(3);
    expect(res.stderr).toBe('bad');
    expect(res.timedOut).toBe(false);
  });

  it('passes cwd and env', async () => {
    const res = await realExec(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.NC_X + "|" + process.cwd())'],
      { cwd: process.cwd(), env: { ...process.env, NC_X: 'yes' } }
    );
    expect(res.stdout).toBe(`yes|${process.cwd()}`);
  });

  it('kills a hanging process on timeout', async () => {
    const started = Date.now();
    const res = await realExec(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      timeoutMs: 500
    });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBe(-1);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('starts taskkill by absolute path under SystemRoot', () => {
    expect(taskkillPath({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\taskkill.exe');
    expect(taskkillPath({})).toBe('C:\\Windows\\System32\\taskkill.exe');
    expect(taskkillPath()).toMatch(/^[A-Za-z]:\\.*System32\\taskkill\.exe$/i);
  });

  it('returns code -1 when the program cannot be spawned', async () => {
    const res = await realExec('nightcrew-no-such-program-xyz', []);
    expect(res.code).toBe(-1);
    expect(res.timedOut).toBe(false);
    expect(res.stderr).not.toBe('');
  });

  it('mustExec returns the result on success', async () => {
    const res = await mustExec(realExec, process.execPath, ['-e', 'process.stdout.write("ok")']);
    expect(res.stdout).toBe('ok');
  });

  it('mustExec throws ExecError with the stderr tail', async () => {
    const script = 'process.stderr.write("x".repeat(600) + "TAIL"); process.exit(2)';
    const err = await mustExec(realExec, process.execPath, ['-e', script]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecError);
    const execErr = err as ExecError;
    expect(execErr.result.code).toBe(2);
    expect(execErr.message).toContain('TAIL');
    expect(execErr.message).not.toContain('x'.repeat(600));
  });

  it('shellExec runs a command string through the shell', async () => {
    const res = await shellExec('echo hi');
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('hi');
  });

  it('shellExec reports non-zero exits and honours cwd', async () => {
    const res = await shellExec('exit 4', { cwd: process.cwd() });
    expect(res.code).toBe(4);
  });

  it('shellExec times out', async () => {
    const res = await shellExec(`"${process.execPath}" -e "setTimeout(()=>{},20000)"`, {
      timeoutMs: 500
    });
    expect(res.timedOut).toBe(true);
  });
});
