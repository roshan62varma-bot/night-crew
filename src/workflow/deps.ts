import type { FixResult } from '../agents/fixer.js';
import type { TriagedIssue } from '../agents/triage.js';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { Exec, ExecResult } from '../ops/exec.js';
import type { SonarClient } from '../sonar/client.js';
import type { Ledger } from '../state/ledger.js';

export interface CrewDeps {
  cfg: Config;
  ledger: Ledger;
  sonar: Pick<SonarClient, 'prGate'>;
  exec: Exec;
  shell: (cmd: string, o: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;
  log: Logger;
  /** The manager binds `runFixer` and the current model. */
  fixer: (o: { issue: TriagedIssue; worktree: string }) => Promise<FixResult>;
  onRateLimited: (retryAfterSec?: number) => void;
  sleep?: (ms: number) => Promise<void>;
  gatePollMs?: number;
}
