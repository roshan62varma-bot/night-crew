# Brief 09 — the morning report

Read `AGENTS.md`. Tests first, then implement. Run checks with `npm.cmd`. The report must be honest: every number and every "what went wrong" line comes from the ledger, the shift state or the log — never invented.

## `src/report/collect.ts`
```ts
export interface ReportData { date: string; shiftId: string; startedAt: string; endedAt: string; hours: number;
  merged: LedgerEntry[]; needsYou: LedgerEntry[]; rejected: LedgerEntry[]; noChange: LedgerEntry[]; deferred: LedgerEntry[];
  crashes: CrashRecord[]; resumes: { at: string; key: string; step: string }[];
  sonarBefore?: number; sonarAfter?: number; tirion: { runs: number; byModel: Record<string, number>; rateLimits: number };
  llm: { calls: number; fallbacks: number }; heartbeats: number; longestGapMin: number; wentWrong: string[] }
export function readLog(logPath: string): LogEvent[]
export function collectReport(state: ShiftState, ledger: Ledger, events: LogEvent[], sonarAfter?: number): ReportData
```
- Only ledger entries whose `updatedAt` falls inside the shift window count for this shift.
- `tirion.runs` = `tirion_started` events; `byModel` from their `detail.model`; `rateLimits` = fix results with status `rate_limited`.
- `llm.fallbacks` = `queue_refilled` events with `usedFallback: true`.
- `longestGapMin` = the largest gap between consecutive log events (shows whether the machine slept).
- `wentWrong` (one plain sentence each): every rejected item with its reason; every deferred item with its reason; every crash ("Process stopped after HH:MM (last heartbeat), resumed at HH:MM"); rate limits ("Tirion was rate-limited N times; switched to <fallback model>", and only claim the switch if the log shows a run on the fallback model); LLM fallbacks; scout failures; a log gap > 15 min; needs-you items that failed the quality gate. Empty list → `["Nothing went wrong that I could detect."]`.

## `src/report/markdown.ts` — `renderMarkdown(d: ReportData, intro?: string): string`
Headline in this format: `Good morning. Last night (HH:MM–HH:MM, X.Y h) I fixed N SonarQube issues — M merged after passing tests and the quality gate, K need you, R rejected by my own checks.` Then sections: **Merged** (PR links, rule, file), **Needs you** (PR link + reason in plain words), **Rejected / no change** (reason), **Deferred**, **Crashes and resumes** (e.g. "03:12 process stopped · 03:13 resumed from step 3 of 8 (fix)"), **SonarQube** (before → after open issues, when known), **Cost** (Tirion runs by model, LLM calls), **What went wrong** (bullets). Plain, short sentences.

## `src/report/html.ts` — `renderHtml(d: ReportData, intro?: string): string`
One self-contained HTML page (inline CSS, no external assets, no scripts that fetch anything): a headline card, four stat tiles (merged / needs you / rejected / crashes), the same sections as markdown as tables, and "What went wrong" prominently. Escape every interpolated string (write an `escapeHtml` helper and test it). Light and dark friendly (`prefers-color-scheme`).

## `src/report/publish.ts`
```ts
export async function publishReport(d: ReportData, deps: { llm: Llm; reportsDir: string; writeIssue?: (title: string, body: string) => Promise<string> }):
  Promise<{ mdPath: string; htmlPath: string; issueUrl?: string; intro: string }>
```
Intro: ask the LLM for a 3-sentence "Good morning" summary from `JSON.stringify(d)` with the instruction to state failures plainly and not to add facts. If the LLM fails, or the reply contains a number that is not present in the data, use the template intro (the headline sentence). Write `reports/<date>.md` and `reports/<date>.html` (atomic). If `writeIssue` is given, create the GitHub issue `Morning report — <date>` with the markdown (errors → logged by caller, not thrown). Wire it into `src/index.ts` as the `report` dependency (issue goes to the night-crew repo `roshan62varma-bot/night-crew` via `createIssue`; make the repo configurable via `REPORT_REPO`).

## Tests `tests/report.test.ts`
collect from a fixture ledger/state/log: counts, resumes, rate limits, longest gap; wentWrong lists every rejected and deferred item and the crash; empty → the "nothing went wrong" line; markdown headline exact text for a fixture; HTML has no `http://`/`https://` asset references (`src=`/`href=` to http), escapes `<script>` in a message; publish uses the template when the LLM throws and when the LLM invents a number; files written; writeIssue called with the title.

Finish when lint, typecheck and tests pass. Do not commit.

## Review fixes from earlier briefs (do these FIRST, with tests)
- **SonarQube S4036 in `src/ops/exec.ts`** (it makes the quality gate on `main` fail): start `taskkill` by absolute path, `path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')`. Do not suppress the rule (no NOSONAR). The existing timeout test must still prove the process is killed.
- **Half-finished edits after a crash, `fix` step in `src/workflow/tools.ts`:** if the process is killed while Tirion is editing, the resumed `fix` step finds a dirty worktree, and `commitAll` would commit the partial edits with the new fix. When no nightcrew commit exists yet, clean the worktree BEFORE calling `deps.fixer`: add `resetWorktree(exec, worktree)` to `src/ops/git.ts` running `git -C <wt> reset --hard HEAD` and then `git -C <wt> clean -fd` (never `-x`, because `node_modules` is a junction to the real folder). If anything was dirty, log `partial_fix_discarded` with the file list. Tests with real git: a dirty tracked file and an untracked file are both gone, the files behind the `node_modules` junction still exist; and a workflow test where a resumed `fix` step starts dirty and the final commit contains only the new fix.
- In `scripts/crash-test.mjs`, make the killed run leave a partial edit (extend the fake Tirion's `hang` mode to write `// partial edit` to the target file before hanging) and assert the merged commit does not contain it.
- **Orphans after a long outage, `src/agents/manager.ts`:** `requeueOrphans()` runs only for a resumed shift. If the machine stays off until the shift has expired, a NEW shift opens and an `in_progress` entry with no checkpoint would be skipped forever. Run it at the start of every shift, after `resumePending()`. Test: a new shift with an orphaned `in_progress` entry defers it.
