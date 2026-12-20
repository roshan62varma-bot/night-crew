import { readJson, writeJsonAtomic } from './atomic.js';

export type IssueStatus =
  | 'queued'
  | 'in_progress'
  | 'merged'
  | 'needs_you'
  | 'rejected'
  | 'no_change'
  | 'deferred';

export const DONE_STATUSES: ReadonlySet<IssueStatus> = new Set<IssueStatus>([
  'merged',
  'needs_you',
  'rejected',
  'no_change',
]);

export interface LedgerEntry {
  key: string;
  rule: string;
  file: string;
  message: string;
  status: IssueStatus;
  attempts: number;
  prUrl?: string;
  prNumber?: number;
  reason?: string;
  updatedAt: string;
}

interface LedgerFile {
  entries: Record<string, LedgerEntry>;
}

export class LedgerTransitionError extends Error {}

/** A deferred issue comes back at the next refill; after this many attempts it is rejected instead. */
export const MAX_ATTEMPTS = 3;
/** Deferral reason that does not use up an attempt. */
export const RATE_LIMITED_REASON = 'tirion_rate_limited';

export class Ledger {
  private readonly entries: Record<string, LedgerEntry>;

  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.entries = readJson<LedgerFile>(path, { entries: {} }).entries ?? {};
  }

  get(key: string): LedgerEntry | undefined {
    return this.entries[key];
  }

  all(): LedgerEntry[] {
    return Object.values(this.entries);
  }

  upsert(e: Omit<LedgerEntry, 'updatedAt'>): LedgerEntry {
    const entry: LedgerEntry = { ...e, updatedAt: this.now().toISOString() };
    this.entries[entry.key] = entry;
    this.save();
    return entry;
  }

  transition(
    key: string,
    to: IssueStatus,
    patch: Partial<Omit<LedgerEntry, 'key' | 'status' | 'updatedAt'>> = {},
  ): LedgerEntry {
    const current = this.entries[key];
    if (!current) throw new LedgerTransitionError(`Unknown ledger key: ${key}`);
    if (DONE_STATUSES.has(current.status)) {
      if (current.status === to) return current;
      throw new LedgerTransitionError(`Cannot transition ${key} from done status ${current.status} to ${to}`);
    }
    const next: LedgerEntry = {
      ...current,
      ...patch,
      status: to,
      attempts: to === 'in_progress' ? current.attempts + 1 : (patch.attempts ?? current.attempts),
      updatedAt: this.now().toISOString(),
    };
    // A new attempt starts without the reason of an earlier one, unless it sets its own.
    if (to === 'in_progress' && patch.reason === undefined) delete next.reason;
    this.entries[key] = next;
    this.save();
    return next;
  }

  /**
   * Defers an issue so a later refill retries it. Once it was attempted MAX_ATTEMPTS times it is rejected
   * instead; a rate-limited deferral gives the attempt back.
   */
  defer(
    key: string,
    reason: string,
    patch: Partial<Omit<LedgerEntry, 'key' | 'status' | 'updatedAt' | 'reason'>> = {},
  ): LedgerEntry {
    const current = this.entries[key];
    if (!current) throw new LedgerTransitionError(`Unknown ledger key: ${key}`);
    if (reason === RATE_LIMITED_REASON) {
      return this.transition(key, 'deferred', { ...patch, reason, attempts: Math.max(0, current.attempts - 1) });
    }
    if (current.attempts >= MAX_ATTEMPTS) {
      return this.transition(key, 'rejected', {
        ...patch,
        reason: `gave_up_after_${MAX_ATTEMPTS}_attempts: ${reason}`,
      });
    }
    return this.transition(key, 'deferred', { ...patch, reason });
  }

  isDone(key: string): boolean {
    const entry = this.entries[key];
    return entry !== undefined && DONE_STATUSES.has(entry.status);
  }

  byStatus(s: IssueStatus): LedgerEntry[] {
    return this.all().filter((e) => e.status === s);
  }

  private save(): void {
    writeJsonAtomic(this.path, { entries: this.entries } satisfies LedgerFile);
  }
}
