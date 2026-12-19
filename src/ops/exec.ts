import { spawn, type SpawnOptions } from 'node:child_process';
import path from 'node:path';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ExecOptions = { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv };

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Absolute path of taskkill.exe, so the kill never depends on PATH lookup. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
}

function killTree(pid: number | undefined, kill: () => void): void {
  if (process.platform === 'win32' && pid !== undefined) {
    try {
      const killer = spawn(taskkillPath(), ['/F', '/T', '/PID', String(pid)], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', kill);
      killer.on('exit', (code) => {
        if (code !== 0) kill();
      });
      return;
    } catch {
      // fall through to a plain kill
    }
  }
  kill();
}

function run(
  cmd: string,
  args: string[],
  spawnOpts: SpawnOptions,
  timeoutMs: number | undefined
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(cmd, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ code: -1, stdout, stderr: String(err), timedOut: false });
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      stdout += d;
    });
    child.stderr?.on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', (err) => {
      finish({ code: -1, stdout, stderr: stderr + err.message, timedOut });
    });
    child.on('close', (code) => {
      finish({ code: timedOut ? -1 : (code ?? -1), stdout, stderr, timedOut });
    });

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid, () => child.kill('SIGKILL'));
        // Safety net in case the pipes never close after the kill.
        setTimeout(() => finish({ code: -1, stdout, stderr, timedOut: true }), 2000).unref();
      }, timeoutMs);
    }
  });
}

export const realExec: Exec = (cmd, args, opts) =>
  run(
    cmd,
    args,
    { cwd: opts?.cwd, env: opts?.env ?? process.env, shell: false, windowsHide: true },
    opts?.timeoutMs
  );

export function shellExec(
  command: string,
  opts?: { cwd?: string; timeoutMs?: number }
): Promise<ExecResult> {
  const spawnOpts: SpawnOptions = {
    cwd: opts?.cwd,
    env: process.env,
    shell: false,
    windowsHide: true
  };
  if (process.platform === 'win32') {
    return run(
      'cmd.exe',
      ['/d', '/s', '/c', `"${command}"`],
      { ...spawnOpts, windowsVerbatimArguments: true },
      opts?.timeoutMs
    );
  }
  return run('/bin/sh', ['-c', command], spawnOpts, opts?.timeoutMs);
}

export class ExecError extends Error {
  readonly result: ExecResult;

  constructor(message: string, result: ExecResult) {
    super(message);
    this.name = 'ExecError';
    this.result = result;
  }
}

export async function mustExec(
  exec: Exec,
  cmd: string,
  args: string[],
  opts?: ExecOptions
): Promise<ExecResult> {
  const result = await exec(cmd, args, opts);
  if (result.code !== 0) {
    const tail = result.stderr.slice(-500);
    throw new ExecError(`${[cmd, ...args].join(' ')} failed (code ${result.code}): ${tail}`, result);
  }
  return result;
}
