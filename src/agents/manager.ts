import fs from 'node:fs';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { SonarIssue } from '../sonar/client.js';
import type { Ledger } from '../state/ledger.js';
import { heartbeat, saveShift, type ShiftState } from '../state/shift.js';
import type { SavedCheckpoint } from '../workflow/checkpoints.js';
import type { IssueOutcome } from '../workflow/issue-workflow.js';
import type { TirionModel } from './fixer.js';
import type { TriagedIssue } from './triage.js';

export interface ShiftDeps {
  cfg: Config;
  ledger: Ledger;
  log: Logger;
  shiftPath: string;
  stopFile: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  scout: () => Promise<SonarIssue[]>;
  triage: (issues: SonarIssue[], max: number) => Promise<{ issues: TriagedIssue[]; usedFallback: boolean }>;
  safety: (issues: SonarIssue[]) => { kept: SonarIssue[]; dropped: { key: string; reason: string }[] };
  runIssue: (issue: TriagedIssue) => Promise<IssueOutcome>;
  resumeIssue: (saved: SavedCheckpoint) => Promise<IssueOutcome>;
  pending: () => SavedCheckpoint[];
  /** Re-checks `needs_you` PRs whose quality gate was still pending. */
  watch: () => Promise<void>;
  issueCount: () => Promise<number>;
  report: (state: ShiftState) => Promise<void>;
}

const MINUTE_MS = 60_000;
const HEARTBEAT_EVERY_MS = 5 * MINUTE_MS;
const REFILL_EVERY_MS = 30 * MINUTE_MS;
const WATCH_LOG_EVERY_MS = 30 * MINUTE_MS;
const WATCH_SLEEP_MS = MINUTE_MS;
const SLEEP_SLICE_MS = MINUTE_MS;
const DEFAULT_RATE_LIMIT_SEC = 3600;

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Copilot model normally; the fallback profile while the rate limit is still running. */
export function chooseTirionModel(cfg: Config, state: ShiftState, now: Date): TirionModel {
  const until = state.tirionRateLimitedUntil;
  if (until !== undefined && now.getTime() < new Date(until).getTime()) {
    return { profile: cfg.tirion.fallbackProfile, model: cfg.tirion.fallbackModel };
  }
  return { model: cfg.tirion.model };
}

export function markRateLimited(state: ShiftState, now: Date, retryAfterSec?: number): ShiftState {
  const seconds = retryAfterSec ?? DEFAULT_RATE_LIMIT_SEC;
  return { ...state, tirionRateLimitedUntil: new Date(now.getTime() + seconds * 1000).toISOString() };
}

function countByReason(dropped: { reason: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { reason } of dropped) counts[reason] = (counts[reason] ?? 0) + 1;
  return counts;
}

/**
 * Runs one shift. `state` is updated in place (the caller shares the object, e.g. to record a rate limit
 * while an issue is being fixed); every change is saved to `shiftPath`.
 */
class ShiftRunner {
  private readonly state: ShiftState;
  private readonly queue: TriagedIssue[] = [];
  private lastHeartbeatAt: number | undefined;
  private lastRefillAt: number | undefined;
  private lastWatchLogAt: number | undefined;

  constructor(
    private readonly deps: ShiftDeps,
    private readonly opened: { state: ShiftState; resumed: boolean },
  ) {
    this.state = opened.state;
  }

  async run(): Promise<ShiftState> {
    await this.start();
    await this.resumePending();
    this.requeueOrphans();
    while (this.keepGoing()) {
      this.maybeHeartbeat();
      if (this.needsRefill()) await this.refill();
      const issue = this.hasBudget() ? this.queue.shift() : undefined;
      if (issue) {
        await this.work(issue);
        await this.sleepSliced(this.deps.cfg.limits.cooldownSec * 1000);
      } else {
        await this.watchMode();
      }
    }
    await this.finish();
    return this.state;
  }

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  private stopRequested(): boolean {
    return fs.existsSync(this.deps.stopFile);
  }

  private keepGoing(): boolean {
    return this.nowMs() < new Date(this.state.endsAt).getTime() && !this.stopRequested();
  }

  private hasBudget(): boolean {
    return this.state.fixesUsed < this.deps.cfg.limits.fixesPerShift;
  }

  private save(): void {
    saveShift(this.deps.shiftPath, this.state);
  }

  private async start(): Promise<void> {
    const { log } = this.deps;
    if (this.opened.resumed) {
      const lastHeartbeat = this.state.crashes.at(-1)?.lastHeartbeat ?? this.state.lastHeartbeat;
      log.log({ agent: 'manager', event: 'crash_detected', detail: { lastHeartbeat } });
    } else {
      log.log({ agent: 'manager', event: 'shift_started', detail: { endsAt: this.state.endsAt } });
    }
    if (this.state.sonarBefore !== undefined) return;
    try {
      this.state.sonarBefore = await this.deps.issueCount();
      this.save();
    } catch (err) {
      log.log({ agent: 'manager', event: 'sonar_count_failed', detail: { error: errorMessage(err) } });
    }
  }

  private maybeHeartbeat(): void {
    const now = this.nowMs();
    if (this.lastHeartbeatAt !== undefined && now - this.lastHeartbeatAt < HEARTBEAT_EVERY_MS) return;
    this.lastHeartbeatAt = now;
    Object.assign(this.state, heartbeat(this.deps.shiftPath, this.state, this.deps.now()));
    this.deps.log.log({
      agent: 'manager',
      event: 'heartbeat',
      detail: { fixesUsed: this.state.fixesUsed, queue: this.queue.length },
    });
  }

  /** Counts the issue toward the budget once, however often it is resumed. */
  private countIssue(key: string): void {
    const counted = this.state.countedKeys ?? [];
    if (counted.includes(key)) return;
    this.state.countedKeys = [...counted, key];
    this.state.fixesUsed += 1;
    this.save();
  }

  private async resumePending(): Promise<void> {
    for (const saved of this.deps.pending()) {
      this.countIssue(saved.key);
      await this.attempt(saved.key, () => this.deps.resumeIssue(saved));
    }
  }

  /**
   * An issue still `in_progress` without a checkpoint was killed before its first checkpoint was saved.
   * Runs for every shift: after a long outage a new shift opens and would otherwise skip it forever.
   */
  private requeueOrphans(): void {
    const { ledger, log } = this.deps;
    const withCheckpoint = new Set(this.deps.pending().map((s) => s.key));
    for (const entry of ledger.byStatus('in_progress')) {
      if (withCheckpoint.has(entry.key)) continue;
      const updated = ledger.defer(entry.key, 'interrupted_before_checkpoint');
      log.log({
        agent: 'manager',
        event: 'orphan_requeued',
        issue: entry.key,
        detail: { status: updated.status, reason: updated.reason },
      });
    }
  }

  private needsRefill(): boolean {
    if (this.queue.length > 0 || !this.hasBudget()) return false;
    return this.lastRefillAt === undefined || this.nowMs() - this.lastRefillAt >= REFILL_EVERY_MS;
  }

  private async refill(): Promise<void> {
    const { log } = this.deps;
    this.lastRefillAt = this.nowMs();
    try {
      const found = await this.deps.scout();
      const { kept, dropped } = this.deps.safety(found);
      if (dropped.length > 0) {
        log.log({
          agent: 'triage',
          event: 'triage_dropped',
          detail: { total: dropped.length, reasons: countByReason(dropped) },
        });
      }
      const budget = this.deps.cfg.limits.fixesPerShift - this.state.fixesUsed;
      const triaged = await this.deps.triage(kept, budget);
      this.queue.push(...triaged.issues);
      log.log({
        agent: 'triage',
        event: 'queue_refilled',
        detail: { size: triaged.issues.length, usedFallback: triaged.usedFallback },
      });
      log.handoff('scout', 'triage', '', { size: triaged.issues.length });
    } catch (err) {
      log.log({ agent: 'scout', event: 'scout_failed', detail: { error: errorMessage(err) } });
    }
  }

  private async work(issue: TriagedIssue): Promise<void> {
    this.countIssue(issue.key);
    await this.attempt(issue.key, () => this.deps.runIssue(issue));
  }

  private async attempt(key: string, run: () => Promise<IssueOutcome>): Promise<void> {
    try {
      const outcome = await run();
      this.deps.log.log({ agent: 'manager', event: 'issue_outcome', issue: key, detail: { ...outcome } });
    } catch (err) {
      this.failed(key, err);
    }
  }

  private failed(key: string, err: unknown): void {
    const { ledger, log } = this.deps;
    const message = errorMessage(err);
    log.log({ agent: 'manager', event: 'issue_failed', issue: key, detail: { error: message } });
    if (ledger.get(key) && !ledger.isDone(key)) ledger.defer(key, `error: ${message}`);
  }

  private async watchMode(): Promise<void> {
    const { log } = this.deps;
    const now = this.nowMs();
    if (this.lastWatchLogAt === undefined || now - this.lastWatchLogAt >= WATCH_LOG_EVERY_MS) {
      this.lastWatchLogAt = now;
      log.log({
        agent: 'manager',
        event: 'watch',
        detail: { fixesUsed: this.state.fixesUsed, queue: this.queue.length },
      });
    }
    try {
      await this.deps.watch();
    } catch (err) {
      log.log({ agent: 'manager', event: 'watch_failed', detail: { error: errorMessage(err) } });
    }
    await this.sleepSliced(WATCH_SLEEP_MS);
  }

  /** Sleeps in slices so the stop file and the end time are honoured. */
  private async sleepSliced(totalMs: number): Promise<void> {
    let remaining = totalMs;
    while (remaining > 0 && this.keepGoing()) {
      const untilEnd = new Date(this.state.endsAt).getTime() - this.nowMs();
      const slice = Math.min(SLEEP_SLICE_MS, remaining, untilEnd);
      if (slice <= 0) return;
      await this.deps.sleep(slice);
      remaining -= slice;
      this.maybeHeartbeat();
    }
  }

  private async finish(): Promise<void> {
    const { log, stopFile } = this.deps;
    const reason = this.stopRequested() ? 'stop_file' : 'time_up';
    this.state.finished = true;
    log.log({
      agent: 'manager',
      event: 'shift_finished',
      detail: { reason, fixesUsed: this.state.fixesUsed },
    });
    fs.rmSync(stopFile, { force: true });
    try {
      await this.deps.report(this.state);
    } catch (err) {
      log.log({ agent: 'manager', event: 'report_failed', detail: { error: errorMessage(err) } });
    }
    this.save();
  }
}

export function runShift(deps: ShiftDeps, opened: { state: ShiftState; resumed: boolean }): Promise<ShiftState> {
  return new ShiftRunner(deps, opened).run();
}
