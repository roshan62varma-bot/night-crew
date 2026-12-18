# Night Crew Implementation Plan

> **For agentic workers:** Execution is **Tirion-driven** (hackathon rule: Tirion must be the main build tool).
> Claude Code acts as architect/reviewer: for each task it sends the task's **Tirion brief** to
> `tirion --prompt` (or the user pastes it into Tirion), then runs the task's verification commands and
> reviews the diff before committing. Steps use checkbox (`- [ ]`) syntax for tracking.
> Tasks specify interfaces, behaviors and tests rather than full implementations, so that Tirion does the building.

**Goal:** An Omega agent crew that works through a real repo's SonarQube backlog overnight, has Tirion fix each issue, merges only what passes tests and the SonarQube gate, survives being killed mid-job, and leaves an honest morning report.

**Architecture:** Five agents (Scout, Triage, Fixer, Verifier, Night Manager). Each issue flows through a checkpointed Omega `defineWorkflow`; Tirion runs as a supervised CLI subagent with Vortex (SonarQube) checks. A ledger plus per-step checkpoints and idempotent side effects make restarts resume without repeating work.

**Tech Stack:** Node 24, TypeScript (ESM, `tsx`), `@future-agi/omega-core` / `-sdk` / `-memory`, vitest + v8 coverage, ESLint, GitHub Actions + SonarQube Cloud scan, `gh` CLI, Tirion CLI, GitHub Models (OpenAI-compatible).

**Spec:** `docs/superpowers/specs/2026-12-16-night-crew-design.md`

## Global Constraints

- No code, repo or SonarQube project may be created before **2026-12-17 00:01 IST**; first commit after that time.
- Install Omega only from `@future-agi/*`. **Never install anything from the `@omega` scope** (docs examples import `@omega/core` — translate to `@future-agi/omega-core`).
- Tirion is the main code author; README lists Claude Code as architect/reviewer tool.
- Repo public, MIT license, README, `.env.example`, no secrets committed (`.env` git-ignored).
- Our `main` must pass the SonarQube Cloud quality gate; never weaken the gate. Coverage ≥ 80% on new code.
- Node ≥ 22.18 (we use 24). ESM only.
- Target clone + worktrees live **outside OneDrive** at `C:\nightcrew-work\` (OneDrive sync locks files in worktrees/node_modules).
- Shift default 7 h; fixes/shift 25; Tirion timeout 900 s; cooldown 240 s; diff guard ≤ 2 files and ≤ 60 changed lines.
- Forbidden paths for fixes: `.env*`, `.github/**`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `package.json`.
- Never force-push; `main` of the fork changes only via squash-merge of a PR whose gate passed.
- All state files written atomically (write `*.tmp`, then rename).
- Every LLM step has a deterministic fallback; a model failure degrades quality, never stops the shift.

## Review Focus

1. **Tirion returns without changing anything** (or `outcome` ≠ completed / exit 1) → issue recorded `no_change`, worktree removed, shift continues. Test owner: Task 8.
2. **Sonar/GitHub API transient failure (5xx, 429, network)** mid-shift → retried with backoff (3 tries), then the issue is `deferred` and the shift continues. Test owner: Task 5 and Task 11.
3. **Crash after Tirion committed but before the `fix` checkpoint saved** → resume must find the `[nightcrew <key>]` commit and skip re-running Tirion. Test owner: Task 10.
4. **Shift crosses midnight / restart next day** → all logs and reports keyed by the shift's start date from `state/shift.json`, not the current date. Test owner: Task 3 and Task 11.
5. **Fork `main` moved since the branch was made / merge conflict** → `prepare_worktree` always branches from freshly fetched `origin/main`; a non-mergeable PR becomes `needs_you`, not a crash. Test owner: Task 7 and Task 10.

---

## Phase 0 — Setup (Day 1, Dec 17 morning)

### Task 0: Accounts and tools (USER, ~20 min, guided by Claude)

- [ ] **Step 1:** Install Tirion on Windows with the PowerShell command from https://www.tirioncode.com/docs/ ; run `tirion`, choose **Sign in with GitHub Copilot**. Verify: `tirion --version` and `tirion doctor --json`.
- [ ] **Step 2:** Install Omega CLI: `npm i -g @future-agi/omega` then `omega --version`.
- [ ] **Step 3:** Sign up at SonarQube Cloud with GitHub (free, public projects). Create a token (My Account → Security) and keep it for `.env`.
- [ ] **Step 4:** Create a GitHub fine-grained token with **Models: read** (for GitHub Models) — store in `.env` yourself.
- [ ] **Step 5:** Fork the target repo chosen in Task 1, import the fork into SonarQube Cloud (automatic analysis).
- [ ] **Step 6:** Create public repo `night-crew` on GitHub (`gh repo create night-crew --public --license mit`), import into SonarQube Cloud.
- [ ] **Step 7:** In Tirion, open the `night-crew` folder and run `/config vortex`; pick the night-crew project.
- [ ] **Step 8:** Windows power plan: never sleep when plugged in (`powercfg /change standby-timeout-ac 0`).

### Task 1: Spike — verify the assumptions (Claude, throwaway, in `C:\nightcrew-work\spike`)

Answers four questions before any product code. Nothing from here is kept.

- [x] **Step 1: Omega exports.** (2026-12-18: all true in omega-core 1.5.0 — see docs/omega-api-notes.md) `npm i @future-agi/omega-core` and check that these exist:
  `node -e "import('@future-agi/omega-core').then(m=>console.log(['defineWorkflow','AgentWorkflowRunner','OmegaRuntime','ProviderRegistry','ToolRegistry','tool','toolStep','agentStep','inputStep','outputStep','CommandSubagentRunner','SubagentSupervisor','FileSubagentSessionStore','createShellSubagentProfile','LocalSandbox'].map(k=>k+':'+(k in m)).join('\n')))"`
  Expected: all `true`. Any `false` → find the equivalent in the package's `.d.ts` and record the mapping in `docs/omega-api-notes.md` (kept, it is documentation).
- [x] **Step 2: Crash-resume.** (2026-12-18: PASS — completed steps not re-run; the interrupted step re-runs, so steps must be idempotent) Port recipe 39 to `@future-agi/omega-core` with a 3-step tool workflow; kill with `taskkill /F /PID` mid-step 2; resume. Expected: step 1 not re-run.
- [ ] **Step 3: Tirion headless + Vortex on Windows.** In a scratch clone of the fork: `tirion --prompt "Fix SonarQube issue <key>: <message> in <file>:<line>. Change only what is needed." --cd <clone> --format result-json --timeout 600 --prompt-permission-mode fail-on-ask`. Expected: JSON with `outcome`, `final_text`, `usage`; stderr shows Vortex rows. Then the same through `CommandSubagentRunner` with `inheritEnv:false` — record which env vars Tirion needs on Windows (likely `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TIRION_*`).
- [ ] **Step 3b: Credit cost per fix.** Copilot Student = 200 AI credits/month, shared by building AND overnight runs. Note credits on github.com/settings/copilot before/after 3 headless fixes with 2 different models; pick the cheapest model that fixes correctly; set `fixesPerShift` so the practice + official nights use ≤ 100 credits total. If too expensive, configure a second Tirion provider with a free tier for the overnight Fixer (Tirion mixes providers per session).
- [ ] **Step 4: GitHub Models via Omega.** One `agentStep` with model `openai-compatible:openai/gpt-4.1-mini`, base URL `https://models.github.ai/inference`, key = the Models token. Expected: a reply. Record the provider registration code in `docs/omega-api-notes.md`.
- [ ] **Step 5: Pick target repo.** `gh search repos --language=typescript --stars=300..5000 --sort=updated --limit 30`; shortlist 3 meeting spec §2 criteria; clone each, `npm ci && npm test` timed; choose one with the most Sonar issues after import. Record the choice in README.

---

## Phase 1 — Foundation (Day 1)

### Task 2: Repo scaffold + CI + SonarQube

**Files:** Create `package.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js`, `.gitignore`, `.env.example`, `LICENSE`, `README.md`, `sonar-project.properties`, `.github/workflows/ci.yml`, `src/index.ts`, `tests/smoke.test.ts`.

**Interfaces:** Produces scripts `npm test` (vitest run --coverage), `npm run lint`, `npm run typecheck`, `npm start` (`tsx src/index.ts`).

**Tirion brief:**
> Create a Node 24 TypeScript ESM project "night-crew". Dependencies: @future-agi/omega-core, @future-agi/omega-sdk, @future-agi/omega-memory (never anything from the @omega scope), dotenv. Dev: typescript, tsx, vitest, @vitest/coverage-v8, eslint, typescript-eslint. vitest coverage reporter lcov to coverage/lcov.info. .gitignore: node_modules, coverage, .env, state/, .work/. Keep runs/ and reports/ tracked. .env.example lists SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT_KEY, TARGET_REPO, TARGET_DIR, GITHUB_MODELS_TOKEN, OMEGA_MODEL, TIRION_VORTEX_TOKEN, TIRION_VORTEX_CLOUD, TIRION_VORTEX_ORGANIZATION, TIRION_VORTEX_PROJECT. GitHub Actions ci.yml on push/PR: npm ci, lint, typecheck, test, then SonarSource/sonarqube-scan-action with SONAR_TOKEN secret; sonar-project.properties with sonar.sources=src, sonar.tests=tests, sonar.javascript.lcov.reportPaths=coverage/lcov.info. One smoke test. Keep SonarQube checks passing.

- [ ] **Step 1:** Run the brief through Tirion.
- [ ] **Step 2:** Verify: `npm ci && npm run lint && npm run typecheck && npm test` → all pass.
- [ ] **Step 3:** USER: add `SONAR_TOKEN` repo secret; in SonarQube Cloud switch the project to CI-based analysis.
- [ ] **Step 4:** `git init`, commit `chore: scaffold night-crew (built with Tirion)`, push. Verify CI green and the SonarQube gate passes.

### Task 3: Config + structured logger

**Files:** Create `src/config.ts`, `src/log.ts`, `tests/config.test.ts`, `tests/log.test.ts`.

**Interfaces (produces):**
```ts
export interface Config { sonar: { token: string; org: string; projectKey: string; baseUrl: string };
  target: { repo: string; dir: string; testCommand: string; defaultBranch: string };
  limits: { shiftHours: number; fixesPerShift: number; tirionTimeoutSec: number; cooldownSec: number;
            maxFiles: number; maxChangedLines: number; llmCallsPerShift: number };
  model: { id: string; baseUrl: string; token: string };
  paths: { root: string; state: string; runs: string; reports: string; work: string } }
export function loadConfig(env?: NodeJS.ProcessEnv): Config            // throws ConfigError listing every missing var
export type LogEvent = { ts: string; shift: string; agent: 'scout'|'triage'|'fixer'|'verifier'|'manager';
  event: string; issue?: string; step?: string; detail?: Record<string, unknown> }
export function createLogger(opts: { runsDir: string; shiftId: string; shiftDate: string; now?: () => Date }):
  { log(e: Omit<LogEvent,'ts'|'shift'>): void; handoff(from: LogEvent['agent'], to: LogEvent['agent'], issue: string): void }
export type Logger = ReturnType<typeof createLogger>
```
Types `Workflow`, `WorkflowEvent`, `Checkpoint`, `ToolDefinition`, `SubagentProfile`, `CommandSubagentRunner` used in later tasks come from `@future-agi/omega-core` (exact names confirmed in Task 1 and recorded in `docs/omega-api-notes.md`).

**Tests to write (Tirion implements them):**
- `loadConfig` with all vars → defaults from Global Constraints applied (shiftHours 7, fixesPerShift 25, tirionTimeoutSec 900, cooldownSec 240, maxFiles 2, maxChangedLines 60).
- `loadConfig` missing two vars → error message names both.
- Logger appends one JSON line per call to `runs/<shiftDate>/log.jsonl` and a readable line to `log.md`.
- **Review Focus 4:** logger given `shiftDate: '2026-12-20'` and `now` = 2026-12-21T01:00 writes into `runs/2026-12-20/`.
- `handoff` writes `event:'handoff'` with `detail:{from,to}`.

- [ ] **Step 1:** Tirion: write the tests above, run them (fail), implement, run (pass).
- [ ] **Step 2:** Verify `npm test` green, coverage on new files ≥ 80%.
- [ ] **Step 3:** Commit `feat: config loader and run logger`.

### Task 4: Atomic store, ledger, shift state

**Files:** Create `src/state/atomic.ts`, `src/state/ledger.ts`, `src/state/shift.ts`, tests for each.

**Interfaces (produces):**
```ts
export function writeJsonAtomic(path: string, data: unknown): void      // tmp + renameSync
export function readJson<T>(path: string, fallback: T): T
export type IssueStatus = 'queued'|'in_progress'|'merged'|'needs_you'|'rejected'|'no_change'|'deferred'
export interface LedgerEntry { key: string; rule: string; file: string; status: IssueStatus;
  attempts: number; prUrl?: string; reason?: string; updatedAt: string }
export class Ledger { constructor(path: string); get(key): LedgerEntry|undefined; upsert(e: LedgerEntry): void;
  transition(key: string, to: IssueStatus, patch?: Partial<LedgerEntry>): LedgerEntry;
  isDone(key: string): boolean;  // merged|needs_you|rejected|no_change
  byStatus(s: IssueStatus): LedgerEntry[] }
export interface ShiftState { id: string; date: string; startedAt: string; endsAt: string; fixesUsed: number;
  llmCallsUsed: number; lastHeartbeat: string; finished: boolean; crashes: { detectedAt: string; lastHeartbeat: string }[] }
export function openShift(path: string, cfg: Config, now: Date): { state: ShiftState; resumed: boolean }
export function saveShift(path: string, s: ShiftState): void
```

**Tests:** atomic write leaves old content when rename target exists and tmp write throws (mock); ledger survives reload; `transition` from a done status throws; `openShift` with an unfinished shift whose `endsAt` is in the future returns `resumed:true` and appends a crash record with the old heartbeat; a finished/expired shift starts a new one.

- [ ] **Step 1:** Tirion: tests → fail → implement → pass.
- [ ] **Step 2:** Commit `feat: atomic state, ledger and shift state`.

---

## Phase 2 — Agents (Day 2)

### Task 5: SonarQube client

**Files:** Create `src/sonar/client.ts`, `tests/sonar.client.test.ts` (mock `fetch`).

**Interfaces:**
```ts
export interface SonarIssue { key: string; rule: string; severity: string; type: 'BUG'|'CODE_SMELL'|'VULNERABILITY';
  component: string; file: string; line?: number; message: string; effort?: string }
export class SonarClient { constructor(cfg: Config['sonar'], fetchImpl?: typeof fetch);
  openIssues(opts?: { types?: string[]; pageSize?: number; maxPages?: number }): Promise<SonarIssue[]>; // api/issues/search, resolved=false
  prGate(pr: number): Promise<'OK'|'ERROR'|'PENDING'>;    // api/qualitygates/project_status?projectKey&pullRequest; 404 → PENDING
  issueCount(): Promise<number> }
export async function withRetry<T>(fn: () => Promise<T>, opts?: { tries?: number; baseMs?: number }): Promise<T>
```
**Tests:** paging stops at `total`; `file` derived from `component` after `:`; bearer token header; **Review Focus 2:** 503 then 200 → succeeds with 2 calls; three 503s → throws `SonarUnavailableError`; 429 honors `Retry-After`.

- [ ] Tirion: tests → implement → pass. Commit `feat: SonarQube client with retry`.

### Task 6: Scout + Triage

**Files:** Create `src/agents/scout.ts`, `src/agents/triage.ts`, `src/agents/rules.ts`, `src/llm.ts`, tests.

**Interfaces:**
```ts
// rules.ts
export const TRIAGE_ALLOW: Set<string>      // e.g. typescript:S1481 unused var, S1128 unused import, S6582 optional chain,
                                            // S4325 unnecessary assertion, S3863 duplicate import, S1854 dead store, S6606 ??=, S7764 globalThis...
export const AUTO_MERGE_ALLOW: Set<string>  // strict subset of TRIAGE_ALLOW
// scout.ts
export function scout(sonar: SonarClient, ledger: Ledger): Promise<SonarIssue[]>   // open issues not isDone and not in_progress
// llm.ts
export interface Llm { complete(system: string, user: string): Promise<string> }    // Omega agent step on GitHub Models
export function createOmegaLlm(cfg: Config['model'], budget: { take(): boolean }): Llm
// triage.ts
export interface TriagedIssue extends SonarIssue { intent: string; autoMergeEligible: boolean; rank: number }
export function safetyFilter(issues: SonarIssue[], forbidden: string[], targetDir: string): SonarIssue[]
export async function triage(issues: SonarIssue[], llm: Llm, max: number): Promise<TriagedIssue[]>
```
Triage rules: drop rules not in `TRIAGE_ALLOW`, forbidden paths, files > 800 lines, VULNERABILITY type; at most 2 issues per file per shift. LLM ranks remaining (prompt asks for JSON `[{key,intent}]`); invalid JSON / LLM error / budget exhausted → fallback rank by rule order then severity, `intent = "Fix: " + message`.

**Tests:** filter cases for each rule; **fallback path** when `llm.complete` throws; LLM JSON with unknown keys ignored; never more than `max`.

- [ ] Tirion: tests → implement → pass. Commit `feat: scout and triage agents`.

### Task 7: Git and GitHub operations (idempotent)

**Files:** Create `src/ops/git.ts`, `src/ops/github.ts`, `tests/ops.git.test.ts` (uses a temp bare repo + clone), `tests/ops.github.test.ts` (injected exec).

**Interfaces:**
```ts
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) =>
  Promise<{ code: number; stdout: string; stderr: string }>
export function branchFor(issueKey: string): string                    // 'nightcrew/' + sanitized key
export async function prepareWorktree(exec: Exec, repoDir: string, workDir: string, key: string, base: string): Promise<string>
  // git fetch origin; remove existing worktree if present; git worktree add <work>/<key> -B <branch> origin/<base>
export async function findNightcrewCommit(exec: Exec, wt: string, key: string): Promise<string|undefined> // git log --grep "[nightcrew <key>]"
export async function commitAll(exec: Exec, wt: string, message: string): Promise<string|undefined>     // undefined if nothing staged
export async function diffStats(exec: Exec, wt: string, base: string): Promise<{ files: string[]; changedLines: number }>
export async function removeWorktree(exec: Exec, repoDir: string, wt: string): Promise<void>
export async function pushBranch(exec: Exec, wt: string, branch: string): Promise<void>
export async function ensurePr(exec: Exec, repo: string, branch: string, title: string, body: string): Promise<{ number: number; url: string; created: boolean }>
export async function prState(exec: Exec, repo: string, pr: number): Promise<{ merged: boolean; mergeable: 'MERGEABLE'|'CONFLICTING'|'UNKNOWN' }>
export async function mergePr(exec: Exec, repo: string, pr: number): Promise<'merged'|'already_merged'|'conflict'>
export async function labelPr(exec: Exec, repo: string, pr: number, label: string): Promise<void>
```
**Tests:** `prepareWorktree` twice → second succeeds (stale removed); `commitAll` with no changes → undefined; `findNightcrewCommit` finds tagged commit; `ensurePr` returns `created:false` when `gh pr list --head` returns one; `mergePr` on merged → `already_merged`; **Review Focus 5:** worktree is based on the newly fetched `origin/main` after upstream advanced; `CONFLICTING` → `conflict`.

- [ ] Tirion: tests → implement → pass. Commit `feat: idempotent git and GitHub ops`.

### Task 8: Fixer — Tirion as a supervised Omega subagent

**Files:** Create `src/agents/fixer.ts`, `src/agents/fixer-prompt.ts`, `tests/fixtures/fake-tirion.mjs`, `tests/fixer.test.ts`.

**Interfaces:**
```ts
export interface FixResult { status: 'changed'|'no_change'|'failed'|'timed_out'; outcome?: string; summary: string;
  costUsd?: number; sessionId?: string; durationMs: number }
export function renderFixPrompt(issue: TriagedIssue): string   // rule, message, file:line, intent, constraints: only touch <file>, keep behavior, run nothing destructive
export function tirionProfile(cfg: Config, passEnv: string[]): SubagentProfile  // createShellSubagentProfile: command 'tirion',
  // args ['--prompt', '@task.md', '--format', 'result-json', '--timeout', String(cfg.limits.tirionTimeoutSec), '--prompt-permission-mode', 'fail-on-ask']
export async function runFixer(opts: { issue: TriagedIssue; worktree: string; cfg: Config; runner?: CommandSubagentRunner;
  exec: Exec; log: Logger }): Promise<FixResult>
  // writes task.md into worktree (git-excluded), runs Tirion with cwd = worktree via LocalSandbox{root: worktree, inheritEnv:false},
  // parses stdout JSON, then checks `git status --porcelain` to decide changed/no_change
```
`fake-tirion.mjs` reads `FAKE_TIRION_MODE` (`edit`|`noop`|`fail`|`hang`): `edit` appends a line to the issue file and prints result JSON.

**Tests:** `edit` → `changed`; **Review Focus 1:** `noop` → `no_change`; `fail` (exit 1) → `failed`; `hang` with 1 s timeout → `timed_out`; secret from parent env not visible to the child; prompt contains rule + file + line.

- [ ] Tirion: tests → implement → pass. Commit `feat: fixer runs Tirion as a supervised subagent`.

### Task 9: Verifier — tests + diff guard

**Files:** Create `src/agents/verifier.ts`, `tests/verifier.test.ts`.

**Interfaces:**
```ts
export interface VerifyResult { ok: boolean; reason?: 'tests_failed'|'too_many_files'|'too_many_lines'|'forbidden_path'|'touched_other_file';
  testOutputTail?: string; stats: { files: string[]; changedLines: number } }
export async function verifyLocal(opts: { exec: Exec; worktree: string; issue: TriagedIssue; cfg: Config }): Promise<VerifyResult>
export async function awaitGate(opts: { sonar: SonarClient; pr: number; timeoutMs: number; pollMs: number; sleep?: (ms:number)=>Promise<void> }):
  Promise<'OK'|'ERROR'|'PENDING'>
```
**Tests:** each guard reason; tests failing → `tests_failed` with last 40 lines; `awaitGate` PENDING×3 then OK → OK; timeout → PENDING.

- [ ] Tirion: tests → implement → pass. Commit `feat: verifier with diff guard and gate polling`.

---

## Phase 3 — Workflow and durability (Day 2–3)

### Task 10: Per-issue Omega workflow + checkpoints + resume

**Files:** Create `src/workflow/issue-workflow.ts`, `src/workflow/checkpoints.ts`, `src/workflow/tools.ts`, `tests/workflow.test.ts`.

**Interfaces:**
```ts
export const ISSUE_STEPS = ['input','claim','prepare_worktree','fix','verify_local','push_pr','await_gate','decide','record','final'] as const
export function issueWorkflow(): Workflow        // defineWorkflow, sequential toolSteps named as above
export function createIssueTools(deps: CrewDeps): ToolDefinition[]   // one Omega tool per step, each idempotent
export interface CrewDeps { cfg: Config; ledger: Ledger; sonar: SonarClient; exec: Exec; log: Logger; runFixer: typeof runFixer }
export function checkpointSaver(dir: string, key: string, log: Logger): (e: WorkflowEvent) => void // tmp+rename, appends checkpoints.jsonl, logs step done
export function pendingCheckpoints(dir: string): { key: string; checkpoint: Checkpoint }[]          // not finished
export async function runIssue(deps: CrewDeps, issue: TriagedIssue): Promise<IssueOutcome>
export async function resumeIssue(deps: CrewDeps, key: string): Promise<IssueOutcome>
export type IssueOutcome = { key: string; status: IssueStatus; prUrl?: string; resumedFrom?: string }
```
Tool behaviors: `fix` first calls `findNightcrewCommit` — if found, return it without calling Tirion (**Review Focus 3**). `decide`: gate OK + tests OK + `autoMergeEligible` → `mergePr`; `conflict` or gate ERROR/PENDING → label `needs-human`, status `needs_you`. `verify_local` failure and `no_change` route to `record` with that status (use step `failOnError:false` + template branching, or conditional edges — follow `docs/omega-api-notes.md`).

**Tests (fake Tirion, fake Sonar, temp git repos):**
- Happy path → `merged`, steps run once each, ledger `merged`.
- Crash test in-process: saver throws after `prepare_worktree` → resume → `prepare_worktree` not re-run, `fix` runs once.
- **Review Focus 3:** commit exists, checkpoint says next = `fix` → resume makes zero fake-Tirion calls (count via fake's effects file).
- Gate ERROR → `needs_you` + label; `noop` → `no_change`; tests fail → `rejected`.

- [ ] Tirion: tests → implement → pass. Commit `feat: checkpointed per-issue Omega workflow`.

### Task 11: Night Manager — shift loop

**Files:** Create `src/agents/manager.ts`, `src/index.ts` (replace), `tests/manager.test.ts`.

**Interfaces:**
```ts
export interface ShiftDeps extends CrewDeps { now: () => Date; sleep: (ms: number) => Promise<void>; stopFile: string;
  scout: typeof scout; triage: typeof triage; report: (s: ShiftState) => Promise<void> }
export async function runShift(deps: ShiftDeps): Promise<ShiftState>
```
Loop exactly as spec §3 "Shift loop": resume pending checkpoints first (log `resumed_from` with step index "step i of 10"); refill queue max every 30 min; cooldown between issues; watch mode polls `needs_you` PRs with PENDING gate and re-scans; heartbeat every 5 min updates `shift.json`; STOP file → graceful stop + report; any thrown error from one issue → ledger `deferred` + log + continue (**Review Focus 2**). On crash recovery log `crash_detected` with last heartbeat.

**Tests (fake clock):** shift ends at `endsAt` and calls `report` once; budget exhausted → watch mode; STOP honoured; issue throwing → `deferred` and next issue runs; restart with unfinished shift → resumes pending checkpoint before scouting; **Review Focus 4:** shift started 23:30 keeps `date` after midnight.

- [ ] Tirion: tests → implement → pass.
- [ ] Manual: `npm start` against the real fork with `fixesPerShift=1`, watch one real issue go end-to-end. Fix what breaks.
- [ ] Commit `feat: night manager shift loop`.

### Task 12: Pull-the-plug script

**Files:** Create `scripts/crash-test.mjs`, `tests/fixtures/sample-target/` (tiny repo with a test and a planted issue), CI job `crash-test`.

Behavior: start the crew as a child (fake Tirion in `hang` mode for issue 1), wait until the log shows `step:fix` started, kill (`taskkill /F /T /PID` on Windows, `SIGKILL` elsewhere), restart with fake Tirion `edit`, assert: shift id unchanged, `crash_detected` logged, `resumed_from: fix`, steps before `fix` not re-run, ledger final status set, PR created once. Print a demo-friendly summary.

- [ ] Tirion: implement; run `node scripts/crash-test.mjs` → PASS. Add to CI. Commit `test: automated pull-the-plug test`.

---

## Phase 4 — Morning report (Day 3–4)

### Task 13: Morning report

**Files:** Create `src/report/collect.ts`, `src/report/markdown.ts`, `src/report/html.ts`, `src/report/publish.ts`, `tests/report.test.ts`.

**Interfaces:**
```ts
export interface ReportData { date: string; shiftHours: number; merged: LedgerEntry[]; needsYou: LedgerEntry[];
  rejected: LedgerEntry[]; noChange: LedgerEntry[]; deferred: LedgerEntry[]; crashes: ShiftState['crashes'];
  resumes: { at: string; key: string; step: string }[]; sonarBefore: number; sonarAfter: number;
  tirion: { runs: number; costUsd: number }; llmCalls: number; wentWrong: string[] }
export function collectReport(state: ShiftState, ledger: Ledger, logPath: string, sonarAfter: number): ReportData
export function renderMarkdown(d: ReportData, prose?: string): string   // headline in the hackathon's example format
export function renderHtml(d: ReportData, prose?: string): string       // one self-contained page, no external assets
export async function publishReport(d: ReportData, deps: { exec: Exec; llm: Llm; reportsDir: string; repo: string }): Promise<{ md: string; html: string; issueUrl?: string }>
```
`wentWrong` is computed from facts (rejections with reasons, crashes, deferred, rate-limit fallbacks), never invented. LLM writes a 3-sentence "Good morning" intro from `ReportData` JSON; fallback is a template.

**Tests:** snapshot of markdown for a fixture; "what went wrong" lists every rejected/deferred item; HTML has no `http` asset links; publish falls back to template when llm throws.

- [ ] Tirion: tests → implement → pass. Commit `feat: morning report (markdown, dashboard, GitHub issue)`.
- [ ] Stretch: `scripts/voice-note.ps1` using `System.Speech` to read the intro to `reports/<date>.wav`.

---

## Phase 5 — Real runs

### Task 14: Practice night (Dec 19 → 20)

- [ ] Start: `npm start` before sleeping; laptop on AC, sleep disabled.
- [ ] Mid-run (optional): real pull-the-plug by closing the terminal; restart.
- [ ] Morning: read the report; Claude files every failure as a fix task; Tirion fixes; quality gate green.

### Task 15: Official run (Dec 21 → 22, fallback Dec 22 → 23)

- [ ] Clean `state/` (keep ledger of the practice run to avoid re-fixing merged issues); start ≥ 7 h shift; do not touch.
- [ ] Morning: commit `runs/<date>/` and `reports/<date>.*`; verify log spans ≥ 6 h with heartbeats and no manual input.

---

## Phase 6 — Ship (Dec 22–23)

### Task 16: README and docs
- [ ] What it does, architecture diagram (spec §3), Good/Better/**Best** explanation, setup steps, `.env.example`, how to run, how to run the crash test, safety guardrails, honest limitations, tools used (Tirion = main author; Claude Code = architect/reviewer), links to run log, morning report, SonarQube project, the fork's merged PRs.

### Task 17: Demo video (≤ 3:00)
- [ ] 0:00–0:20 problem + morning report hook · 0:20–0:55 Tirion building a piece with Vortex findings fixed · 0:55–1:50 crew at work: handoffs in log, Tirion fixing, PR gated by SonarQube, merge · 1:50–2:30 pull-the-plug live: kill → restart → "resumed from step 4 of 10", no repeats · 2:30–3:00 the morning report + the gate badge. Record with OBS; rehearse twice.

### Task 18: Submit (target Dec 22 night; hard deadline Dec 23 23:59 IST)
- [ ] Repo public, gate green on main, run log committed, demo link, feedback form, star Omega, X + LinkedIn posts tagging @SonarSource, Future AGI and WeMakeDevs; all teammates registered.
