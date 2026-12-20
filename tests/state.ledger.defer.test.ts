import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger, LedgerTransitionError, MAX_ATTEMPTS, RATE_LIMITED_REASON } from '../src/state/ledger.js';

describe('Ledger.defer', () => {
  let dir: string;
  let ledger: Ledger;

  const add = (attempts: number): void => {
    ledger.upsert({ key: 'K', rule: 'r', file: 'f', message: 'm', status: 'in_progress', attempts });
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-ledger-defer-'));
    ledger = new Ledger(path.join(dir, 'ledger.json'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defers with the reason and keeps the attempts', () => {
    add(1);
    expect(ledger.defer('K', 'tirion_failed')).toMatchObject({ status: 'deferred', reason: 'tirion_failed', attempts: 1 });
  });

  it('rejects once the issue was attempted the maximum number of times', () => {
    add(MAX_ATTEMPTS - 1);
    expect(ledger.defer('K', 'x').status).toBe('deferred');
    add(MAX_ATTEMPTS);
    expect(ledger.defer('K', 'tirion_timed_out')).toMatchObject({
      status: 'rejected',
      reason: 'gave_up_after_3_attempts: tirion_timed_out',
    });
  });

  it('gives the attempt back for a rate limit, even past the cap', () => {
    add(MAX_ATTEMPTS);
    expect(ledger.defer('K', RATE_LIMITED_REASON)).toMatchObject({ status: 'deferred', attempts: MAX_ATTEMPTS - 1 });
    add(0);
    expect(ledger.defer('K', RATE_LIMITED_REASON).attempts).toBe(0);
  });

  it('clears the reason of an earlier attempt when a new attempt starts, unless it sets one', () => {
    add(1);
    ledger.defer('K', RATE_LIMITED_REASON);
    expect(ledger.transition('K', 'in_progress').reason).toBeUndefined();
    expect(ledger.transition('K', 'merged').reason).toBeUndefined();
    ledger.upsert({ key: 'K', rule: 'r', file: 'f', message: 'm', status: 'deferred', attempts: 1, reason: 'old' });
    expect(ledger.transition('K', 'in_progress', { reason: 'new' }).reason).toBe('new');
  });

  it('refuses an unknown key and a done entry', () => {
    expect(() => ledger.defer('nope', 'x')).toThrow(LedgerTransitionError);
    ledger.upsert({ key: 'K', rule: 'r', file: 'f', message: 'm', status: 'merged', attempts: 1 });
    expect(() => ledger.defer('K', 'x')).toThrow(LedgerTransitionError);
  });
});
