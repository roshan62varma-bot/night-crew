import type { Logger } from '../log.js';
import type { SonarClient } from '../sonar/client.js';
import type { Ledger } from '../state/ledger.js';

/**
 * Re-checks `needs_you` PRs that were left because the quality gate was still pending. When the gate is OK
 * by now it logs `late_gate_ok` once per PR; the ledger entry stays `needs_you` because a human merges it.
 */
export function createLateGateWatcher(deps: {
  ledger: Ledger;
  sonar: Pick<SonarClient, 'prGate'>;
  log: Logger;
}): () => Promise<void> {
  const reported = new Set<string>();
  return async () => {
    for (const entry of deps.ledger.byStatus('needs_you')) {
      const pr = entry.prNumber;
      if (entry.reason !== 'gate_timeout' || pr === undefined || reported.has(entry.key)) continue;
      if ((await deps.sonar.prGate(pr)) !== 'OK') continue;
      reported.add(entry.key);
      deps.log.log({ agent: 'manager', event: 'late_gate_ok', issue: entry.key, detail: { pr: entry.prUrl } });
    }
  };
}
