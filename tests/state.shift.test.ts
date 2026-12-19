import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openShift, saveShift, heartbeat } from '../src/state/shift.js';
import { readJson } from '../src/state/atomic.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-shift-')), 'shift.json');

describe('shift', () => {
  it('starts a new shift with expected fields', () => {
    const file = tmpFile();
    const now = new Date('2026-12-19T01:30:00Z');
    const { state, resumed } = openShift(file, 7, now);
    expect(resumed).toBe(false);
    expect(state.id).toBe('shift-20261219T013000Z');
    expect(state.startedAt).toBe('2026-12-19T01:30:00.000Z');
    expect(state.endsAt).toBe('2026-12-19T08:30:00.000Z');
    expect(state.lastHeartbeat).toBe(state.startedAt);
    expect(state.fixesUsed).toBe(0);
    expect(state.llmCallsUsed).toBe(0);
    expect(state.finished).toBe(false);
    expect(state.crashes).toEqual([]);
    expect(state.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(readJson(file, null)).toEqual(state);
  });

  it('uses the local calendar date', () => {
    const now = new Date(2026, 0, 5, 3, 4, 5);
    expect(openShift(tmpFile(), 1, now).state.date).toBe('2026-01-05');
  });

  it('resumes an unfinished shift and records a crash', () => {
    const file = tmpFile();
    const start = new Date('2026-12-19T01:30:00Z');
    const first = openShift(file, 7, start).state;
    const hb = heartbeat(file, first, new Date('2026-12-19T02:00:00Z'));
    const later = new Date('2026-12-19T03:00:00Z');
    const { state, resumed } = openShift(file, 7, later);
    expect(resumed).toBe(true);
    expect(state.id).toBe(first.id);
    expect(state.date).toBe(first.date);
    expect(state.crashes).toEqual([
      { detectedAt: later.toISOString(), lastHeartbeat: hb.lastHeartbeat },
    ]);
    expect(readJson(file, null)).toEqual(state);
    const again = openShift(file, 7, new Date('2026-12-19T03:30:00Z'));
    expect(again.state.crashes).toHaveLength(2);
  });

  it('keeps the date of a shift started at local 23:30 when resumed after midnight', () => {
    const file = tmpFile();
    const start = new Date(2026, 11, 19, 23, 30, 0);
    const first = openShift(file, 7, start).state;
    expect(first.date).toBe('2026-12-19');
    const { state, resumed } = openShift(file, 7, new Date(2026, 11, 20, 0, 10, 0));
    expect(resumed).toBe(true);
    expect(state.date).toBe('2026-12-19');
    expect(state.id).toBe(first.id);
  });

  it('starts a new shift when the previous one is finished', () => {
    const file = tmpFile();
    const first = openShift(file, 7, new Date('2026-12-19T01:30:00Z')).state;
    saveShift(file, { ...first, finished: true });
    const { state, resumed } = openShift(file, 7, new Date('2026-12-19T02:30:00Z'));
    expect(resumed).toBe(false);
    expect(state.id).not.toBe(first.id);
    expect(state.crashes).toEqual([]);
  });

  it('starts a new shift when the previous one has expired', () => {
    const file = tmpFile();
    const first = openShift(file, 1, new Date('2026-12-19T01:30:00Z')).state;
    const { state, resumed } = openShift(file, 1, new Date('2026-12-19T05:00:00Z'));
    expect(resumed).toBe(false);
    expect(state.id).not.toBe(first.id);
  });

  it('heartbeat persists and returns a new object', () => {
    const file = tmpFile();
    const first = openShift(file, 7, new Date('2026-12-19T01:30:00Z')).state;
    const next = heartbeat(file, first, new Date('2026-12-19T01:45:00Z'));
    expect(next).not.toBe(first);
    expect(first.lastHeartbeat).toBe('2026-12-19T01:30:00.000Z');
    expect(next.lastHeartbeat).toBe('2026-12-19T01:45:00.000Z');
    expect(readJson(file, null)).toEqual(next);
  });
});
