# Brief 06 — Fixer (Tirion as a supervised Omega subagent) and Verifier

Read `AGENTS.md` and `docs/omega-api-notes.md` ("Subagents: how Omega runs Tirion"). Tests first, then implement. Run checks with `npm.cmd`.

## 1. `src/agents/fixer-prompt.ts`
```ts
export function renderFixPrompt(issue: TriagedIssue): string
```
Markdown task for Tirion containing: the SonarQube rule key, severity, message, `file:line`, the triage intent, and these rules verbatim:
- Fix only this issue, in `<file>` only. Keep behaviour identical. Make the smallest change that resolves the issue.
- Do not touch tests, configs, lockfiles, package.json or any other file.
- Do not run installs, builds, git commands or network commands. Do not commit.
- If the issue cannot be fixed safely, change nothing and explain why in one sentence.

## 2. `src/agents/fixer.ts`
```ts
export type FixStatus = 'changed' | 'no_change' | 'failed' | 'timed_out' | 'rate_limited';
export interface FixResult { status: FixStatus; outcome?: string; summary: string; model: string; changedFiles: string[];
  durationMs: number; sessionId?: string; retryAfterSec?: number }
export interface TirionModel { profile?: string; model: string }          // profile undefined = Tirion's default (Copilot)
export function tirionArgs(cfg: Config, m: TirionModel): string[]
export function tirionProfile(cfg: Config, m: TirionModel, env?: NodeJS.ProcessEnv): SubagentProfile
export function parseTirionResult(stdout: string, stderr: string): { outcome?: string; finalText: string; sessionId?: string; rateLimited: boolean; retryAfterSec?: number }
export type SubagentRun = (input: { task: string; profile: SubagentProfile; cwd: string }) =>
  Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }>
export const omegaSubagentRun: SubagentRun   // new CommandSubagentRunner().run({ task, profile, sandbox: new LocalSandbox(cwd), cwd })
export async function runFixer(o: { issue: TriagedIssue; worktree: string; cfg: Config; model: TirionModel; exec: Exec;
  log: Logger; run?: SubagentRun }): Promise<FixResult>
```
- `tirionArgs`: `['--prompt', '@.nightcrew-task.md', '--format', 'result-json', '--timeout', String(cfg.limits.tirionTimeoutSec), '--prompt-permission-mode', 'fail-on-ask', '--access', 'workspace', '--no-subagents', '--build-base-model', m.model]` plus `['--build-provider-profile', m.profile]` when a profile is set.
- `tirionProfile`: `createShellSubagentProfile({ id: 'tirion', name: 'Tirion (fixer)', command: cfg.tirion.bin, args, timeoutMs: (tirionTimeoutSec + 60) * 1000, env })` where `env` contains ONLY these keys if present in the given env (default `process.env`): `PATH, Path, SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP, HOMEDRIVE, HOMEPATH, ComSpec, PATHEXT` and any key starting with `TIRION_`. Never SONAR_* or tokens.
- `parseTirionResult`: parse stdout as JSON (Tirion `result-json`: `{ outcome: { status }, final_text, session_id, error? }`); if stdout is not JSON, finalText = last 500 chars of stderr. `rateLimited` = stdout or stderr contains `429` together with `rate limit` (case-insensitive). `retryAfterSec`: parse "retry after Xh Ym Zs" (any subset of h/m/s) from the text.
- `runFixer`: write `renderFixPrompt(issue)` to `<worktree>/.nightcrew-task.md`; log `{agent:'fixer', event:'tirion_started', issue: key, detail:{model}}`; call `run`; delete the task file; then:
  - timedOut → `timed_out`; rateLimited → `rate_limited` (with retryAfterSec); exitCode ≠ 0 or outcome ≠ `completed` → `failed`;
  - else `changedFiles(exec, worktree)` (from `src/ops/git.ts`, excluding `.nightcrew-task.md`) — empty → `no_change`, else `changed`.
  - log `tirion_finished` with status, durationMs, changedFiles. `summary` = first 300 chars of finalText.
- Errors thrown by `run` itself → `failed` with the error message as summary (never throw).

## 3. `tests/fixtures/fake-tirion.mjs`
A Node script standing in for Tirion. Reads `FAKE_TIRION_MODE` (edit | noop | fail | hang | ratelimit) and `FAKE_TIRION_EFFECTS` (a file to append one line per invocation, so tests can count calls). Finds the target file by reading `.nightcrew-task.md` in cwd (first backticked path after "File:"). `edit` appends `// fixed by fake tirion\n` to that file and prints `{"outcome":{"status":"completed"},"final_text":"fixed","session_id":"sess_fake"}`; `noop` prints completed without editing; `fail` prints `{"outcome":{"status":"failed"}}` and exits 1; `hang` sleeps forever; `ratelimit` writes `error: provider request failed: GitHub Copilot 429 Too Many Requests: rate limit ... retry after 2h 50m 03s` to stderr and exits 1. Make `renderFixPrompt` include a line exactly like ``File: `src/x.ts` `` so the fake can find it.
For tests, run the fake through a profile with `command: process.execPath` and args `[fakePath, ...]` — build that profile in the test (do not special-case the fake in production code); you may expose an optional `profileOverride` on `runFixer` for this.

## 4. `src/agents/verifier.ts`
```ts
export type VerifyReason = 'tests_failed' | 'too_many_files' | 'too_many_lines' | 'forbidden_path' | 'touched_other_file' | 'setup_failed';
export interface VerifyResult { ok: boolean; reason?: VerifyReason; testOutputTail?: string; stats: { files: string[]; changedLines: number } }
export async function verifyLocal(o: { exec: Exec; shell: (cmd: string, opts: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;
  worktree: string; issue: TriagedIssue; cfg: Config }): Promise<VerifyResult>
export async function awaitGate(o: { gate: (pr: number) => Promise<GateStatus>; pr: number; timeoutMs: number; pollMs: number;
  sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<GateStatus>
```
- `verifyLocal` (runs on the committed branch): `diffStats(exec, worktree, cfg.target.defaultBranch)`; then in order: any file matching `DEFAULT_FORBIDDEN` → `forbidden_path`; a file other than `issue.file` → `touched_other_file`; files > maxFiles → `too_many_files`; changedLines > maxChangedLines → `too_many_lines`. Then if `cfg.target.setupCommand` is non-empty run it through `shell` (timeout 10 min) — non-zero → `setup_failed`. Then run `cfg.target.testCommand` through `shell` (timeout 15 min) — non-zero → `tests_failed` with the last 40 lines of stdout+stderr. Else ok.
- `awaitGate`: poll `gate(pr)`; return OK/ERROR as soon as seen; keep polling PENDING every `pollMs` until `timeoutMs` elapsed → PENDING. Gate call errors count as PENDING for that poll.

## 5. Tests
- fixer (real CommandSubagentRunner + fake tirion in a temp git repo): edit → `changed` with the file listed; noop → `no_change`; fail → `failed`; hang with tirionTimeoutSec 1 → `timed_out` (use a profile timeout of ~2 s); ratelimit → `rate_limited` with retryAfterSec 10203; a parent-only env var (e.g. `NIGHTCREW_SECRET_TEST`) is not visible to the child (the fake can print `process.env` keys into the effects file); the task file is removed afterwards; prompt contains rule, `file:line` and the constraints; `tirionArgs` with and without a fallback profile; `parseTirionResult` on JSON, non-JSON and rate-limit text.
- verifier (fake exec + fake shell): each guard reason; setup_failed; tests_failed tail is ≤ 40 lines; ok path; awaitGate PENDING×3 then OK → OK with 3 sleeps; ERROR returned immediately; timeout → PENDING; thrown gate error counted as PENDING.

Finish when lint, typecheck and tests pass. Do not commit.

## Review fixes from earlier briefs (do these too)
- `src/sonar/client.ts`: SonarQube S8786 on the base-URL regex `/\/+$/`. Strip trailing slashes without a regex (small loop with `endsWith('/')`), and keep the existing tests passing.
- `src/state/atomic.ts`: on Windows `renameSync` can fail briefly with `EPERM`, `EACCES` or `EBUSY` while antivirus holds the file, and that must not kill an overnight run. Retry the rename up to 5 times on those codes only, with a short synchronous wait between tries (`Atomics.wait` on a small `SharedArrayBuffer`, 50 ms × attempt), then clean up the temp file and throw. Other error codes throw at once. Test: fails twice with EPERM then succeeds; always EPERM throws, leaves the old content unchanged and no `.tmp` file; ENOSPC is not retried.
- `.github/dependabot.yml`: in the `npm` entry, ignore `version-update:semver-major` updates for `typescript` (typescript-eslint does not support TypeScript 7 yet).
