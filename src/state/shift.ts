import { readJson, writeJsonAtomic } from './atomic.js';

export interface CrashRecord {
  detectedAt: string;
  lastHeartbeat: string;
}

export interface ShiftState {
  id: string;
  date: string;
  startedAt: string;
  endsAt: string;
  fixesUsed: number;
  llmCallsUsed: number;
  lastHeartbeat: string;
  finished: boolean;
  crashes: CrashRecord[];
  sonarBefore?: number;
  tirionRateLimitedUntil?: string;
  /** Issue keys already counted toward `fixesUsed` (a resumed issue must not be counted twice). */
  countedKeys?: string[];
}

const MS_PER_HOUR = 3_600_000;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function compactUtc(d: Date): string {
  return d.toISOString().replaceAll('-', '').replaceAll(':', '').replace(/\.\d{3}Z$/, 'Z');
}

function newShift(shiftHours: number, now: Date): ShiftState {
  return {
    id: `shift-${compactUtc(now)}`,
    date: localDate(now),
    startedAt: now.toISOString(),
    endsAt: new Date(now.getTime() + shiftHours * MS_PER_HOUR).toISOString(),
    fixesUsed: 0,
    llmCallsUsed: 0,
    lastHeartbeat: now.toISOString(),
    finished: false,
    crashes: [],
  };
}

function isResumable(s: ShiftState | null, now: Date): s is ShiftState {
  return s !== null && s.finished === false && new Date(s.endsAt).getTime() > now.getTime();
}

export function saveShift(path: string, s: ShiftState): void {
  writeJsonAtomic(path, s);
}

export function openShift(path: string, shiftHours: number, now: Date): { state: ShiftState; resumed: boolean } {
  const existing = readJson<ShiftState | null>(path, null);
  if (isResumable(existing, now)) {
    const state: ShiftState = {
      ...existing,
      crashes: [
        ...(existing.crashes ?? []),
        { detectedAt: now.toISOString(), lastHeartbeat: existing.lastHeartbeat },
      ],
    };
    saveShift(path, state);
    return { state, resumed: true };
  }
  const state = newShift(shiftHours, now);
  saveShift(path, state);
  return { state, resumed: false };
}

export function heartbeat(path: string, s: ShiftState, now: Date): ShiftState {
  const next: ShiftState = { ...s, lastHeartbeat: now.toISOString() };
  saveShift(path, next);
  return next;
}
