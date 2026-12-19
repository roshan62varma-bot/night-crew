# Brief 07 — per-issue Omega workflow, checkpoints and resume

Read `AGENTS.md` and ALL of `docs/omega-api-notes.md` (workflow wiring, step input shape, crash-resume). Tests first, then implement. Run checks with `npm.cmd`.

## Design
One Omega workflow per issue, sequential tool steps:
`claim → prepare_worktree → fix → verify_local → push_pr → await_gate → decide → record` (Omega adds `input` and `final`).
A typed context object flows from step to step. A step reads the previous context from `input.content ?? input` (see notes) and returns the updated context. Once a step sets `ctx.status` to a terminal value (`no_change`, `rejected`, `deferred`, `needs_you`, `merged`), every later step except `record` returns the context unchanged — so no conditional edges are needed. Every step is idempotent, because a step that was running when the process was killed runs again on resume.

## `src/workflow/context.ts`
```ts
export interface IssueContext { issue: TriagedIssue; worktree?: string; commit?: string; fix?: FixResult; verify?: VerifyResult;
  pr?: { number: number; url: string }; gate?: GateStatus; status?: IssueStatus; reason?: string }
export function readContext(input: unknown): IssueContext   // unwraps { content } envelopes; throws if no `issue`
```

## `src/workflow/deps.ts`
```ts
export interface CrewDeps { cfg: Config; ledger: Ledger; sonar: Pick<SonarClient, 'prGate'>; exec: Exec;
  shell: (cmd: string, o: { cwd: string; timeoutMs: number }) => Promise<ExecResult>; log: Logger;
  fixer: (o: { issue: TriagedIssue; worktree: string }) => Promise<FixResult>;   // the manager binds runFixer + current model
  onRateLimited: (retryAfterSec?: number) => void; sleep?: (ms: number) => Promise<void>; gatePollMs?: number }
```

## `src/workflow/tools.ts` — `createIssueTools(deps: CrewDeps): Record<StepName, ToolDefinition>`
Each tool is built with Omega `tool({ name, description, inputSchema: { type: 'object', additionalProperties: true }, annotations: { idempotent: true }, execute })`.
- `claim`: ledger upsert if unknown (`queued`, attempts 0, rule/file/message from the issue); if the entry is already done → set `ctx.status` to that status (skip everything); else transition to `in_progress` unless already `in_progress`. Log handoff `triage → fixer`.
- `prepare_worktree`: `prepareWorktree(exec, { repoDir: cfg.target.dir, workDir: cfg.paths.work, key, base: cfg.target.defaultBranch, nodeModulesFrom: join(cfg.target.dir, 'node_modules') })`; if the branch already has the nightcrew commit (resume after push), that is fine — `-B` from origin/base would lose it, so FIRST check `git ls-remote --heads origin <branch>`; if the remote branch exists, create the worktree from `origin/<branch>` instead (add an optional `startPoint` to `prepareWorktree` in `src/ops/git.ts` for this, with a test).
- `fix`: if `findNightcrewCommit` returns a SHA → reuse it, log `fix_reused_commit`, NO Tirion call. Else call `deps.fixer`. `rate_limited` → `deps.onRateLimited(retryAfterSec)`, status `deferred`, reason `tirion_rate_limited`. `no_change` → status `no_change`. `failed`/`timed_out` → status `rejected`, reason `tirion_<status>`. `changed` → `commitAll` with message `fix(sonar): <rule> in <file> [nightcrew <key>]` + blank line + `Fixed by Tirion (Night Crew, Omega workflow).`; store `commit`. Log handoff `fixer → verifier`.
- `verify_local`: `verifyLocal(...)`; not ok → status `rejected`, reason = verify reason.
- `push_pr`: `pushBranch`, then `ensurePr` (title `fix(sonar): <message> (<rule>)`, truncated to 100 chars; body: issue key, rule, file:line, intent, Tirion summary, the diff stats, and "Opened by Night Crew. The fix was written by Tirion; this PR merges only if tests and the SonarQube quality gate pass."). Store `pr`. Update ledger patch `{ prUrl, prNumber }` (status stays in_progress).
- `await_gate`: `awaitGate({ gate: n => deps.sonar.prGate(n), pr, timeoutMs: cfg.limits.gateTimeoutMin * 60000, pollMs: deps.gatePollMs ?? 30000, sleep })`; store `gate`. Log handoff `verifier → manager`.
- `decide`: gate OK and `issue.autoMergeEligible` → `mergePr`: `merged`/`already_merged` → status `merged`; `conflict` → label `needs-human`, status `needs_you`, reason `merge_conflict`. Gate OK but not eligible → label `needs-human`, `needs_you`, reason `rule_needs_review`. Gate ERROR → label `needs-human`, `needs_you`, reason `quality_gate_failed`. PENDING → label, `needs_you`, reason `gate_timeout`.
- `record`: always runs. `ledger.transition(key, ctx.status ?? 'rejected', { reason, prUrl, prNumber })` (idempotent if already there); `removeWorktree`; log `{ agent:'manager', event:'issue_done', issue, detail:{ status, reason, pr } }`. Return the context.
- Any unexpected exception inside a tool is caught, logged as `step_error`, and converted to status `deferred` with reason `error:<message>` (so the shift continues).

## `src/workflow/issue-workflow.ts`
```ts
export const ISSUE_STEPS = ['claim','prepare_worktree','fix','verify_local','push_pr','await_gate','decide','record'] as const
export type StepName = typeof ISSUE_STEPS[number]
export interface IssueOutcome { key: string; status: IssueStatus; reason?: string; prUrl?: string; resumedFrom?: string }
export function buildIssueWorkflow(deps: CrewDeps): { workflow: AgentWorkflow; runner: AgentWorkflowRunner; checkpointDir: string }
export async function runIssue(deps: CrewDeps, issue: TriagedIssue): Promise<IssueOutcome>
export async function resumeIssue(deps: CrewDeps, saved: SavedCheckpoint): Promise<IssueOutcome>
```
Wire exactly as in the notes: `defineWorkflow({ name: 'night-crew-issue', steps: ISSUE_STEPS.map(s => toolStep(s, tools[s])) })`, register `def.tools` on a `ToolRegistry({ validateInput: true })`, `new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), journal: false, onCheckpoint })`, run `def.workflow` with `{ input: { issue } }`.

## `src/workflow/checkpoints.ts`
```ts
export interface SavedCheckpoint { key: string; issue: TriagedIssue; checkpoint: AgentWorkflowCheckpoint; savedAt: string }
export function checkpointSaver(dir: string, issue: TriagedIssue, log: Logger, now?: () => Date): (ck: AgentWorkflowCheckpoint) => void
export function pendingCheckpoints(dir: string): SavedCheckpoint[]     // files whose checkpoint.phase !== 'finished', oldest first
export function describeResume(ck: AgentWorkflowCheckpoint): { nextStep: string; stepIndex: number; total: number }  // e.g. next 'fix', step 3 of 8
```
- The saver writes `<dir>/<key>.json` atomically and appends to `<dir>/checkpoints.jsonl`; logs `{ agent:'manager', event:'checkpoint', issue, step: <last completed node>, detail:{ superstep, next } }`.
- `runIssue` returns `{ key, status, reason, prUrl }` from the final context (the workflow output envelope's `content`).
- `resumeIssue` logs `{ event:'resumed_from', issue, step: nextStep, detail:{ stepIndex, total } }` and calls `runner.resume(workflow, { input: { issue } }, { checkpoint })`, returning `resumedFrom`.

## Tests `tests/workflow.test.ts` (fake fixer function, fake gate, temp git repos with a bare origin like brief 05, fake `gh` through a fake Exec wrapper that delegates git to realExec and answers gh calls)
- Happy path → `merged`; every step ran exactly once (count tool executions via the log); ledger `merged`; checkpoint file phase finished.
- In-process crash: make the checkpoint saver throw once right after `prepare_worktree` completes (inject a failing hook), then `resumeIssue` from the saved file → `prepare_worktree` NOT re-run, fixer called exactly once, final `merged`.
- Commit exists and checkpoint says next = `fix` → resume makes ZERO fixer calls and still finishes.
- no_change → `no_change`, no push; verify failure → `rejected`; gate ERROR → `needs_you` + label call; rate_limited → `deferred` and `onRateLimited` called; a throwing fixer → `deferred` with reason starting `error:`; non-eligible rule with gate OK → `needs_you` reason `rule_needs_review`.
- `describeResume` and `pendingCheckpoints` unit tests.

Finish when lint, typecheck and tests pass. Do not commit.

## Review fix from brief 05 (do this FIRST: it makes the SonarQube quality gate on `main` fail)
- `src/ops/exec.ts`, SonarQube S4036 (vulnerability): `taskkill` is started by bare name and resolved through `PATH`. Start it by absolute path: `path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')`. Do not suppress the rule (no NOSONAR). The existing timeout test must still prove the process is killed.
