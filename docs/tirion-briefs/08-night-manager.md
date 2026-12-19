# Brief 08 — Night Manager (shift loop), entry point, pull-the-plug script

Read `AGENTS.md`, `docs/omega-api-notes.md`, and the spec section "Shift loop". Tests first, then implement. Run checks with `npm.cmd`.

## 1. `src/agents/manager.ts`
```ts
export interface ShiftDeps {
  cfg: Config; ledger: Ledger; log: Logger; shiftPath: string; stopFile: string;
  now: () => Date; sleep: (ms: number) => Promise<void>;
  scout: () => Promise<SonarIssue[]>;                                   // bound scout(sonar, ledger)
  triage: (issues: SonarIssue[], max: number) => Promise<{ issues: TriagedIssue[]; usedFallback: boolean }>;
  safety: (issues: SonarIssue[]) => { kept: SonarIssue[]; dropped: { key: string; reason: string }[] };
  runIssue: (issue: TriagedIssue) => Promise<IssueOutcome>;
  resumeIssue: (saved: SavedCheckpoint) => Promise<IssueOutcome>;
  pending: () => SavedCheckpoint[];
  watch: () => Promise<void>;                                           // re-check needs_you PRs whose gate was pending (see below)
  issueCount: () => Promise<number>;
  report: (state: ShiftState) => Promise<void>;
}
export async function runShift(deps: ShiftDeps, opened: { state: ShiftState; resumed: boolean }): Promise<ShiftState>
export function chooseTirionModel(cfg: Config, state: ShiftState, now: Date): TirionModel   // Copilot model normally; fallback (cfg.tirion.fallbackProfile/fallbackModel) while now < state.tirionRateLimitedUntil
export function markRateLimited(state: ShiftState, now: Date, retryAfterSec?: number): ShiftState  // until = now + (retryAfterSec ?? 3600) s
```
Loop (all times from `deps.now()`, never `Date.now()`):
1. Log `shift_started` (new) or `crash_detected` with `detail.lastHeartbeat` (resumed) — the crash record comes from `openShift`. If `sonarBefore` is unset, set it from `issueCount()` (errors → leave unset, log).
2. **Resume first:** for each `pending()` checkpoint → `resumeIssue(saved)` (count it toward `fixesUsed` only if it was not counted before: track counted keys in the shift state as `countedKeys: string[]`).
3. Repeat while `now < endsAt` and the stop file does not exist:
   - Heartbeat (`heartbeat(...)`) at most every 5 min; log `heartbeat` with `detail: { fixesUsed, queue }`.
   - If the queue is empty, budget is left (`fixesUsed < fixesPerShift`) and the last refill was ≥ 30 min ago (or never): `scout()` → `safety()` (log `triage_dropped` once per refill with counts per reason) → `triage(kept, fixesPerShift - fixesUsed)`; log `queue_refilled` with `{ size, usedFallback }` and a handoff `scout → triage`. Scout/Sonar errors → log `scout_failed`, keep going.
   - If the queue has an issue and budget is left: pop it, increment `fixesUsed`, save the shift, `runIssue(issue)`; log `issue_outcome`. A thrown error → ledger `deferred` (if the key exists) + log `issue_failed` and continue. Then sleep `cooldownSec` (in ≤ 60 s slices so the stop file and end time are honoured).
   - Else **watch mode**: log `watch` once per 30 min, call `watch()`, sleep 60 s.
4. On exit: `finished = true` unless the process is being killed; log `shift_finished` with reason (`time_up` | `stop_file`); delete the stop file if present; call `report(state)` exactly once; save.

## 2. `src/index.ts` (replace the placeholder)
`import 'dotenv/config'`; `loadConfig()`; `openShift(<state>/shift.json, cfg.limits.shiftHours, new Date())`; create the logger with the shift id/date; wire real deps: `SonarClient`, `Ledger(<state>/ledger.json)`, `realExec`, `shellExec`, `createOmegaLlm(cfg.model, budget)` (budget = `llmCallsPerShift`, counting into `state.llmCallsUsed`), scout/safetyFilter/triage (safety uses `fixPaths`, `DEFAULT_FORBIDDEN`, maxFileLines 800, `lineCount` reading the file in `cfg.target.dir`, perFileLimit 2), `runIssue`/`resumeIssue` from the workflow with `fixer` bound to `runFixer` using `chooseTirionModel(...)` at call time and `onRateLimited` → `markRateLimited` + save, `pendingCheckpoints(<state>/checkpoints)`, `watch` = for ledger `needs_you` entries with reason `gate_timeout`, re-check `prGate(prNumber)`; when it is now OK, log `late_gate_ok` with the PR URL (the ledger entry stays `needs_you` — a human still merges it; the report lists it), `report` from `src/report/publish.ts` when it exists (until brief 09 lands, a function that logs `report_skipped`). `STOP` file = `<root>/STOP`. Handle SIGINT/SIGTERM: log `signal`, save shift (not finished), exit 130. Print the log directory at start. Run only when executed directly (`import.meta.url` vs `process.argv[1]`, compare with `pathToFileURL`).
Also `npm run crew` = `tsx src/index.ts` (keep `start`).

## 3. `scripts/crash-test.mjs` — automated pull-the-plug test (runs offline, no real Sonar/Tirion/GitHub)
Create a self-contained demo environment in a temp dir: a bare origin + clone of a tiny target repo (`tests/fixtures/sample-target/`: `package.json` with `"test": "node test.js"`, `src/math.js` with an unused variable, `test.js` asserting `add(2,3) === 5`). Then run the crew in "offline" mode: support env `NIGHTCREW_OFFLINE=1` in `src/index.ts` that swaps in fakes — a fake Sonar returning one issue for `src/math.js` (rule `javascript:S1481`) and gate OK, a fake `gh` (PR create/merge recorded in a JSON file under the temp dir), the fake Tirion from `tests/fixtures/fake-tirion.mjs` as `TIRION_BIN` via node, LLM fallback (no model). The script:
1. starts the crew (child process) with `FAKE_TIRION_MODE=hang`, waits until `runs/<date>/log.jsonl` shows `tirion_started`, then kills it hard (`taskkill /F /T /PID` on win32, `SIGKILL` elsewhere);
2. restarts it with `FAKE_TIRION_MODE=edit` and a very short shift (`SHIFT_HOURS=0.01`);
3. asserts: same shift id; `crash_detected` logged; `resumed_from` logged with step `fix`; `claim` and `prepare_worktree` each completed only once across both runs (count `checkpoint` events by step); the fake Tirion effects file shows exactly 2 invocations (the killed one and the resumed one) and the PR was created once; ledger final status `merged`.
4. prints a demo-friendly summary like `PULL-THE-PLUG TEST: PASS — killed during "fix" (step 3 of 8), resumed from "fix", no step repeated` and exits 0 (1 on failure).
Add `npm run crash-test` and a CI step running it after the tests.

## 4. Tests `tests/manager.test.ts` (fake clock + fake deps)
shift ends at `endsAt` and `report` is called once; budget exhausted → watch mode is used; STOP file honoured and removed; an issue that throws → `deferred` and the next issue still runs; a resumed shift resumes pending checkpoints BEFORE scouting; resumed issues are not double-counted; refill not more often than every 30 min; `chooseTirionModel` switches to the fallback while rate-limited and back after; heartbeat at most every 5 min; a shift started 23:30 keeps its date (log dir) after midnight.

Finish when lint, typecheck, tests and `npm.cmd run crash-test` pass. Do not commit.

## 5. Failure handling (these rules override earlier briefs where they differ; add a test for each)
- **Transient Tirion failures are not verdicts on the issue.** In the workflow `fix` step, Tirion `failed` or `timed_out` → status `deferred` (not `rejected`), reason `tirion_failed` / `tirion_timed_out`. `rejected` is only for a fix that was produced and did not pass `verify_local`.
- **Attempt cap.** `deferred` issues come back at the next refill, so cap them: if an issue's ledger `attempts` is already ≥ 3 when it would be deferred again, set `rejected` with reason `gave_up_after_3_attempts: <last reason>`. A `tirion_rate_limited` deferral must not use up an attempt (restore the previous `attempts` value).
- **Orphaned work after a crash.** When a shift is resumed, after the pending checkpoints are resumed, every ledger entry still `in_progress` with no pending checkpoint (killed before its first checkpoint was saved) → `deferred`, reason `interrupted_before_checkpoint`, log `orphan_requeued`. Otherwise Scout would skip it forever.
- **Rate-limit detection** in `parseTirionResult`: only when the outcome is not `completed`, and match any of: `429`, `rate limit`, `usage limit`, `limit reached` (case-insensitive). A completed run whose summary merely mentions rate limits is NOT rate limited.
- **Models.** The primary Tirion provider is chosen by the env var `TIRION_BUILD_PROVIDER_PROFILE`, which the Fixer already passes through to the child; the fallback's `--build-provider-profile` flag overrides it. Document this in `.env.example` with a comment, and set its example values: `TIRION_MODEL=claude-sonnet-5-5`, `TIRION_BUILD_PROVIDER_PROFILE=claude_code`, `TIRION_FALLBACK_PROFILE=github_copilot`, `TIRION_FALLBACK_MODEL=gpt-5.4-nano`.
- Log the real reason whenever an issue is deferred or rejected, including the first 300 characters of Tirion's summary and, for `tests_failed`, the test output tail.
