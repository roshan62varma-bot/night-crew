import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLateGateWatcher } from '../src/agents/watch.js';
import type { LogEvent, Logger } from '../src/log.js';
import type { GateStatus } from '../src/sonar/client.js';
import { Ledger, type LedgerEntry } from '../src/state/ledger.js';

function setup(entries: Partial<LedgerEntry>[], gate: GateStatus | Error) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-watch-'));
  const ledger = new Ledger(path.join(dir, 'ledger.json'));
  for (const e of entries) {
    ledger.upsert({ key: 'K', rule: 'r', file: 'f', message: 'm', status: 'needs_you', attempts: 1, ...e });
  }
  const events: LogEvent[] = [];
  const log: Logger = {
    dir,
    log: (e) => events.push({ ...e, ts: '', shift: 's' }),
    handoff: () => undefined,
  };
  const prGate = vi.fn((_pr: number) => (gate instanceof Error ? Promise.reject(gate) : Promise.resolve(gate)));
  const watch = createLateGateWatcher({ ledger, sonar: { prGate }, log });
  return { watch, events, prGate, ledger, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('createLateGateWatcher', () => {
  it('logs late_gate_ok once and leaves the entry needs_you', async () => {
    const t = setup([{ reason: 'gate_timeout', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7' }], 'OK');
    await t.watch();
    await t.watch();
    expect(t.events).toEqual([
      expect.objectContaining({ event: 'late_gate_ok', issue: 'K', detail: { pr: 'https://github.com/o/r/pull/7' } }),
    ]);
    expect(t.prGate).toHaveBeenCalledTimes(1);
    expect(t.ledger.get('K')?.status).toBe('needs_you');
    t.cleanup();
  });

  it('keeps checking while the gate is pending or failed', async () => {
    const t = setup([{ reason: 'gate_timeout', prNumber: 7 }], 'PENDING');
    await t.watch();
    await t.watch();
    expect(t.prGate).toHaveBeenCalledTimes(2);
    expect(t.events).toEqual([]);
    t.cleanup();
  });

  it('ignores other reasons and entries without a PR number', async () => {
    const t = setup([{ key: 'A', reason: 'rule_needs_review', prNumber: 1 }, { key: 'B', reason: 'gate_timeout' }], 'OK');
    await t.watch();
    expect(t.prGate).not.toHaveBeenCalled();
    t.cleanup();
  });

  it('lets a gate error propagate to the manager', async () => {
    const t = setup([{ reason: 'gate_timeout', prNumber: 7 }], new Error('sonar down'));
    await expect(t.watch()).rejects.toThrow('sonar down');
    t.cleanup();
  });
});
