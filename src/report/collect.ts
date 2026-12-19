import fs from 'node:fs';
import type { LogEvent } from '../log.js';
import type { Ledger, LedgerEntry } from '../state/ledger.js';
import type { CrashRecord, ShiftState } from '../state/shift.js';
import { hhmm, oneLine, plainReason } from './format.js';

export interface ReportData {
  date: string;
  shiftId: string;
  startedAt: string;
  endedAt: string;
  hours: number;
  merged: LedgerEntry[];
  needsYou: LedgerEntry[];
  rejected: LedgerEntry[];
  noChange: LedgerEntry[];
  deferred: LedgerEntry[];
  crashes: CrashRecord[];
  resumes: { at: string; key: string; step: string; stepIndex?: number; total?: number }[];
  sonarBefore?: number;
  sonarAfter?: number;
  tirion: { runs: number; byModel: Record<string, number>; rateLimits: number };
  llm: { calls: number; fallbacks: number };
  heartbeats: number;
  longestGapMin: number;
  wentWrong: string[];
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const GAP_WARN_MIN = 15;
const NOTHING_WRONG = 'Nothing went wrong that I could detect.';

function isLogEvent(value: unknown): value is LogEvent {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Partial<LogEvent>;
  return typeof e.ts === 'string' && typeof e.event === 'string';
}

/** Reads a JSON-lines log; a missing file is an empty log and a half-written line is skipped. */
export function readLog(logPath: string): LogEvent[] {
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const events: LogEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isLogEvent(parsed)) events.push(parsed);
    } catch {
      // a line that is still being written
    }
  }
  return events;
}

const timeOf = (e: LogEvent): number => Date.parse(e.ts);

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asText(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function count(events: LogEvent[], name: string): number {
  return events.filter((e) => e.event === name).length;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function tirionStats(events: LogEvent[]): {
  runs: number;
  byModel: Record<string, number>;
  rateLimits: number;
  fallbackModel?: string;
} {
  const byModel: Record<string, number> = {};
  let runs = 0;
  let rateLimits = 0;
  let lastModel: string | undefined;
  let limitedModel: string | undefined;
  let fallbackModel: string | undefined;
  for (const e of events) {
    if (e.event === 'tirion_started') {
      runs += 1;
      lastModel = asText(e.detail?.model) ?? 'unknown';
      byModel[lastModel] = (byModel[lastModel] ?? 0) + 1;
      if (limitedModel !== undefined && lastModel !== limitedModel) fallbackModel ??= lastModel;
    } else if (e.event === 'tirion_finished' && e.detail?.status === 'rate_limited') {
      rateLimits += 1;
      limitedModel ??= lastModel;
    }
  }
  return fallbackModel === undefined ? { runs, byModel, rateLimits } : { runs, byModel, rateLimits, fallbackModel };
}

function longestGap(events: LogEvent[]): { minutes: number; from?: string; to?: string } {
  let best: { minutes: number; from?: string; to?: string } = { minutes: 0 };
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!;
    const cur = events[i]!;
    const minutes = (timeOf(cur) - timeOf(prev)) / MS_PER_MINUTE;
    if (minutes > best.minutes) best = { minutes, from: prev.ts, to: cur.ts };
  }
  return best;
}

function resumesOf(events: LogEvent[]): ReportData['resumes'] {
  return events
    .filter((e) => e.event === 'resumed_from')
    .map((e) => {
      const stepIndex = asNumber(e.detail?.stepIndex);
      const total = asNumber(e.detail?.total);
      return {
        at: e.ts,
        key: e.issue ?? 'unknown',
        step: e.step ?? 'unknown',
        ...(stepIndex === undefined ? {} : { stepIndex }),
        ...(total === undefined ? {} : { total }),
      };
    });
}

function describe(e: LedgerEntry): string {
  return `${e.key} (${e.rule} in ${e.file})`;
}

function rateLimitLine(rateLimits: number, fallbackModel: string | undefined): string {
  const head = `Tirion was rate-limited ${plural(rateLimits, 'time')}`;
  return fallbackModel === undefined
    ? `${head}; the log shows no run on a fallback model afterwards.`
    : `${head}; switched to ${fallbackModel}.`;
}

function scoutFailures(events: LogEvent[]): string[] {
  return events
    .filter((e) => e.event === 'scout_failed')
    .map((e) => `Scout failed at ${hhmm(e.ts)}: ${oneLine(asText(e.detail?.error) ?? 'no error recorded')}.`);
}

function gapLine(gap: ReturnType<typeof longestGap>): string[] {
  if (gap.minutes <= GAP_WARN_MIN || gap.from === undefined || gap.to === undefined) return [];
  return [
    `The log has a gap of ${Math.round(gap.minutes)} minutes (${hhmm(gap.from)} to ${hhmm(gap.to)}); the machine may have been asleep.`,
  ];
}

function listWentWrong(o: {
  d: Pick<ReportData, 'rejected' | 'deferred' | 'needsYou' | 'crashes' | 'llm'>;
  rateLimits: number;
  fallbackModel: string | undefined;
  events: LogEvent[];
  gap: ReturnType<typeof longestGap>;
}): string[] {
  const { d } = o;
  const lines: string[] = [];
  for (const e of d.rejected) lines.push(`${describe(e)} was rejected: ${plainReason(e.reason)}.`);
  for (const e of d.deferred) lines.push(`${describe(e)} was deferred: ${plainReason(e.reason)}.`);
  for (const c of d.crashes) {
    lines.push(`Process stopped after ${hhmm(c.lastHeartbeat)} (last heartbeat), resumed at ${hhmm(c.detectedAt)}.`);
  }
  if (o.rateLimits > 0) lines.push(rateLimitLine(o.rateLimits, o.fallbackModel));
  if (d.llm.fallbacks > 0) {
    lines.push(`Triage used its fallback ranking ${plural(d.llm.fallbacks, 'time')} because the LLM gave no usable answer.`);
  }
  lines.push(...scoutFailures(o.events), ...gapLine(o.gap));
  for (const e of d.needsYou.filter((x) => x.reason === 'quality_gate_failed')) {
    lines.push(`${describe(e)} failed the SonarQube quality gate, so it needs you.`);
  }
  return lines.length === 0 ? [NOTHING_WRONG] : lines;
}

function windowEnd(state: ShiftState, events: LogEvent[]): string {
  const last = events.at(-1);
  return last !== undefined && timeOf(last) >= Date.parse(state.startedAt) ? last.ts : state.lastHeartbeat;
}

function byStatus(entries: LedgerEntry[], status: LedgerEntry['status']): LedgerEntry[] {
  return entries.filter((e) => e.status === status);
}

export function collectReport(
  state: ShiftState,
  ledger: Ledger,
  allEvents: LogEvent[],
  sonarAfter?: number,
): ReportData {
  const events = allEvents.filter((e) => e.shift === state.id).sort((a, b) => timeOf(a) - timeOf(b));
  const endedAt = windowEnd(state, events);
  const from = Date.parse(state.startedAt);
  const to = Date.parse(endedAt);
  const entries = ledger.all().filter((e) => {
    const at = Date.parse(e.updatedAt);
    return at >= from && at <= to;
  });
  const tirion = tirionStats(events);
  const gap = longestGap(events);
  const base = {
    merged: byStatus(entries, 'merged'),
    needsYou: byStatus(entries, 'needs_you'),
    rejected: byStatus(entries, 'rejected'),
    noChange: byStatus(entries, 'no_change'),
    deferred: byStatus(entries, 'deferred'),
    crashes: [...state.crashes],
    llm: {
      calls: state.llmCallsUsed,
      fallbacks: events.filter((e) => e.event === 'queue_refilled' && e.detail?.usedFallback === true).length,
    },
  };
  return {
    date: state.date,
    shiftId: state.id,
    startedAt: state.startedAt,
    endedAt,
    hours: Math.max(0, Math.round(((to - from) / MS_PER_HOUR) * 100) / 100),
    ...base,
    resumes: resumesOf(events),
    ...(state.sonarBefore === undefined ? {} : { sonarBefore: state.sonarBefore }),
    ...(sonarAfter === undefined ? {} : { sonarAfter }),
    tirion: { runs: tirion.runs, byModel: tirion.byModel, rateLimits: tirion.rateLimits },
    heartbeats: count(events, 'heartbeat'),
    longestGapMin: Math.round(gap.minutes * 10) / 10,
    wentWrong: listWentWrong({ d: base, rateLimits: tirion.rateLimits, fallbackModel: tirion.fallbackModel, events, gap }),
  };
}
