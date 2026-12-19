# Brief 02 — config update + atomic state, ledger, shift state

Read `AGENTS.md` and `docs/omega-api-notes.md` first. Write tests first, then implement. Run checks with `npm.cmd`.

## 1. Update `src/config.ts` (and its tests, and `.env.example`)
GitHub Models turned out to be unusable; the Omega agents use local Ollama. Change:
- Required vars are now only: `SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT_KEY, TARGET_REPO, TARGET_DIR`. (`GITHUB_MODELS_TOKEN` is gone.)
- `model`: `{ id: OMEGA_MODEL ?? 'qwen2.5-coder:7b', baseUrl: OMEGA_MODEL_BASE_URL ?? 'http://localhost:11434/v1', token: OMEGA_MODEL_API_KEY ?? 'ollama' }`.
- `tirion`: `{ bin: TIRION_BIN ?? 'tirion', model: TIRION_MODEL ?? 'gpt-4.1', fallbackProfile: TIRION_FALLBACK_PROFILE ?? 'ollama', fallbackModel: TIRION_FALLBACK_MODEL ?? 'qwen2.5-coder:7b' }` (extend the `Config` type).
- `.env.example`: remove `GITHUB_MODELS_TOKEN`, add `OMEGA_MODEL_API_KEY=ollama`, `TIRION_FALLBACK_PROFILE=ollama`, `TIRION_FALLBACK_MODEL=qwen2.5-coder:7b`, and set `OMEGA_MODEL=qwen2.5-coder:7b`, `OMEGA_MODEL_BASE_URL=http://localhost:11434/v1`.

## 2. `src/state/atomic.ts`
```ts
export function writeJsonAtomic(path: string, data: unknown): void   // mkdir -p dirname; write `${path}.tmp` (JSON, 2-space, trailing \n); renameSync onto path
export function readJson<T>(path: string, fallback: T): T            // missing file → fallback; invalid JSON → throws Error naming the path
export function appendJsonLine(path: string, data: unknown): void    // mkdir -p; appendFileSync one JSON line
```

## 3. `src/state/ledger.ts`
```ts
export type IssueStatus = 'queued' | 'in_progress' | 'merged' | 'needs_you' | 'rejected' | 'no_change' | 'deferred';
export const DONE_STATUSES: ReadonlySet<IssueStatus>   // merged, needs_you, rejected, no_change
export interface LedgerEntry { key: string; rule: string; file: string; message: string; status: IssueStatus;
  attempts: number; prUrl?: string; prNumber?: number; reason?: string; updatedAt: string }
export class LedgerTransitionError extends Error {}
export class Ledger {
  constructor(path: string, now?: () => Date);   // loads existing file if present (format: { entries: Record<key, LedgerEntry> })
  get(key: string): LedgerEntry | undefined;
  all(): LedgerEntry[];
  upsert(e: Omit<LedgerEntry, 'updatedAt'>): LedgerEntry;   // sets updatedAt, saves atomically
  transition(key: string, to: IssueStatus, patch?: Partial<Omit<LedgerEntry, 'key' | 'status' | 'updatedAt'>>): LedgerEntry;
  isDone(key: string): boolean;
  byStatus(s: IssueStatus): LedgerEntry[];
}
```
Rules: every mutation saves with `writeJsonAtomic`. `transition` on an unknown key or FROM a done status throws `LedgerTransitionError` — except a no-op transition to the same done status, which returns the entry unchanged (idempotent re-runs after a crash). `transition(..., 'in_progress')` increments `attempts`. `deferred` is not done (it can be retried next shift).

## 4. `src/state/shift.ts`
```ts
export interface CrashRecord { detectedAt: string; lastHeartbeat: string }
export interface ShiftState { id: string; date: string; startedAt: string; endsAt: string; fixesUsed: number; llmCallsUsed: number;
  lastHeartbeat: string; finished: boolean; crashes: CrashRecord[]; sonarBefore?: number; tirionRateLimitedUntil?: string }
export function openShift(path: string, shiftHours: number, now: Date): { state: ShiftState; resumed: boolean }
export function saveShift(path: string, s: ShiftState): void          // atomic
export function heartbeat(path: string, s: ShiftState, now: Date): ShiftState   // updates lastHeartbeat, saves, returns new object
```
- New shift: `id` = `shift-` + compact UTC timestamp (`shift-20261219T013000Z`), `date` = the LOCAL calendar date of `now` as `YYYY-MM-DD`, `endsAt` = now + shiftHours, `lastHeartbeat` = now.
- If the file holds a shift with `finished === false` and `endsAt` in the future → return it with `resumed: true`, appending `{ detectedAt: now, lastHeartbeat: <old lastHeartbeat> }` to `crashes`, and save. Otherwise (finished, expired, or no file) → start a new shift (`resumed: false`).

## 5. Tests (temp dirs only)
- atomic: round trip; `readJson` fallback on missing file; throws on invalid JSON; no `.tmp` file left after a write; if `renameSync` throws (use `vi.spyOn` on the fs module via an injectable or by making the target a directory), the old file content is unchanged.
- ledger: survives reload from disk; `transition` from a done status throws; same-done-status transition is a no-op; attempts increment; `byStatus`; unknown key throws.
- shift: new shift fields; resume of an unfinished shift appends a crash record with the old heartbeat and keeps the same id and date; finished or expired shift starts a new id; **a shift started at local 23:30 keeps its `date` when resumed after midnight**; `heartbeat` persists.

Finish when lint, typecheck and tests all pass. Do not commit.

## 6. CI hardening (security review finding on `.github/workflows/ci.yml`)
- Pin every action to a full commit SHA with the tag as a comment:
  `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`,
  `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0`,
  `SonarSource/sonarqube-scan-action@df8fcbf68e4d0aa897a60b23717c13dec6bfe079 # v9.0.0`.
- Add a workflow-level `permissions:` block with `contents: read` and `pull-requests: read`.
- Add `.github/dependabot.yml` updating `github-actions` weekly and `npm` weekly.

## 7. Review fixes for brief 01 (from code review)
- `package.json`: replace every `"*"` version with a caret range of the installed version: `@future-agi/omega-core`, `-sdk`, `-memory` `^1.5.0`; `dotenv` `^18.0.10`; `@eslint/js` `^10.0.1`; `@vitest/coverage-v8` `^5.1.2`; `eslint` `^10.17.0`; `tsx` `^4.23.16`; `typescript` `^6.0.3`; `typescript-eslint` `^8.76.0`; `vitest` `^5.1.2`. Set `engines.node` to `>=24`. Run `npm.cmd install` afterwards so the lockfile matches.
- `vitest.config.ts`: add `thresholds: { statements: 85, branches: 85, functions: 85, lines: 85 }` to `coverage`, and add tests until they pass (do not lower them).
- `src/log.ts`: in `formatLine`, objects/arrays in `detail` must be printed with `JSON.stringify(v)`, never via template string (no `[object Object]`); strings and numbers stay as they are. Re-indent the file to a consistent 2 spaces. Add tests for: object detail, `handoff` detail merge, `echo` default not called when an `echo` is injected.
- `src/index.ts`: the "run as main" check must work on Windows: `import { pathToFileURL } from 'node:url'` and compare `import.meta.url === pathToFileURL(process.argv[1] ?? '').href`.
