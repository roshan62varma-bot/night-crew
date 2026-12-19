import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger, LedgerTransitionError, DONE_STATUSES, type LedgerEntry } from '../src/state/ledger.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-ledger-')), 'ledger.json');
const now = () => new Date('2026-12-19T01:00:00Z');

function base(key: string, status: LedgerEntry['status'] = 'queued'): Omit<LedgerEntry, 'updatedAt'> {
  return { key, rule: 'ts:S1', file: 'src/a.ts', message: 'msg', status, attempts: 0 };
}

describe('ledger', () => {
  it('defines the done statuses', () => {
    expect([...DONE_STATUSES].sort()).toEqual(['merged', 'needs_you', 'no_change', 'rejected']);
    expect(DONE_STATUSES.has('deferred')).toBe(false);
  });

  it('upserts, gets and lists entries with updatedAt', () => {
    const ledger = new Ledger(tmpFile(), now);
    const e = ledger.upsert(base('K1'));
    expect(e.updatedAt).toBe('2026-12-19T01:00:00.000Z');
    expect(ledger.get('K1')).toEqual(e);
    expect(ledger.get('nope')).toBeUndefined();
    expect(ledger.all()).toHaveLength(1);
  });

  it('survives reload from disk', () => {
    const file = tmpFile();
    const a = new Ledger(file, now);
    a.upsert(base('K1'));
    a.transition('K1', 'merged', { prUrl: 'https://x/pr/1', prNumber: 1 });
    const b = new Ledger(file, now);
    expect(b.get('K1')?.status).toBe('merged');
    expect(b.get('K1')?.prNumber).toBe(1);
    expect(b.isDone('K1')).toBe(true);
  });

  it('increments attempts on in_progress only', () => {
    const ledger = new Ledger(tmpFile(), now);
    ledger.upsert(base('K1'));
    expect(ledger.transition('K1', 'in_progress').attempts).toBe(1);
    expect(ledger.transition('K1', 'deferred', { reason: 'rate' }).attempts).toBe(1);
    expect(ledger.get('K1')?.reason).toBe('rate');
    expect(ledger.transition('K1', 'in_progress').attempts).toBe(2);
  });

  it('keeps deferred issues not done and retryable', () => {
    const ledger = new Ledger(tmpFile(), now);
    ledger.upsert(base('K1', 'deferred'));
    expect(ledger.isDone('K1')).toBe(false);
    expect(ledger.transition('K1', 'in_progress').status).toBe('in_progress');
  });

  it('throws when transitioning from a done status', () => {
    const ledger = new Ledger(tmpFile(), now);
    ledger.upsert(base('K1', 'rejected'));
    expect(() => ledger.transition('K1', 'in_progress')).toThrow(LedgerTransitionError);
    expect(() => ledger.transition('K1', 'merged')).toThrow(LedgerTransitionError);
  });

  it('treats a same-done-status transition as a no-op', () => {
    const ledger = new Ledger(tmpFile(), () => new Date('2026-12-19T01:00:00Z'));
    const first = ledger.upsert(base('K1', 'merged'));
    const again = ledger.transition('K1', 'merged', { reason: 'ignored' });
    expect(again).toEqual(first);
    expect(ledger.get('K1')?.reason).toBeUndefined();
  });

  it('throws for an unknown key', () => {
    const ledger = new Ledger(tmpFile(), now);
    expect(() => ledger.transition('nope', 'merged')).toThrow(LedgerTransitionError);
    expect(ledger.isDone('nope')).toBe(false);
  });

  it('filters by status', () => {
    const ledger = new Ledger(tmpFile(), now);
    ledger.upsert(base('K1'));
    ledger.upsert(base('K2', 'needs_you'));
    ledger.upsert(base('K3'));
    expect(ledger.byStatus('queued').map((e) => e.key)).toEqual(['K1', 'K3']);
    expect(ledger.byStatus('needs_you').map((e) => e.key)).toEqual(['K2']);
    expect(ledger.byStatus('merged')).toEqual([]);
  });

  it('uses the real clock by default', () => {
    const ledger = new Ledger(tmpFile());
    expect(ledger.upsert(base('K1')).updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
