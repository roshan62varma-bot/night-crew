# Night Crew — Design Spec

**Hackathon:** WeMakeDevs Night Shift (Dec 17–23, 2026) · **Team:** AI Beast
**Status:** approved approach (C · hybrid crew) · **Date:** 2026-12-16

## 1. Purpose

Every codebase accumulates SonarQube issues that nobody has time to fix. Night Crew is a team of
Omega agents that works through a real repo's SonarQube backlog overnight: it picks the safe issues,
hands each one to Tirion to fix, and lets a change merge only when the tests and the SonarQube quality
gate pass. In the morning it leaves an honest report of what it fixed, what failed and what needs a human.

### Success criteria (from the hackathon rules + scorecard)

| # | Criterion | How we meet it |
|---|-----------|----------------|
| Q1 | Built with Tirion, SonarQube gate green on our `main` | Tirion writes the code (driven headless + interactive); CI analysis with coverage on every push |
| Q2 | Agents on Omega, ≥6 h unattended, with log | Shift loop runs ≥7 h; `runs/<date>/log.jsonl` with timestamps + heartbeat |
| Q3 | Pull-the-plug test | Checkpoint after every step + ledger + idempotent side effects; automated crash script |
| Q4 | Demo ≤3 min | Scripted demo, rehearsed |
| S1 | Tirion+Sonar (25) | Tirion visible in commits/demo; Vortex analysis on every fix; our gate green on real code |
| S2 | Omega (25) | 5 agents, explicit handoffs, no repeated work after restart, readable log |
| S3 | Together (20) — target **BEST** | Every code change goes through Tirion; nothing merges until SonarQube passes the PR |
| S4 | Real-team trust (20) | Real fork, guardrails, caps, honest "needs you" queue |
| B1 | Morning report bonus | Dashboard + GitHub issue + honest "what went wrong" |

### Non-goals (YAGNI)
- No web UI beyond the static morning-report page.
- No multi-repo support beyond config (one fork in the demo).
- No fixing security hotspots automatically (they go to "needs you").

## 2. Two repos

| Repo | Role | SonarQube |
|------|------|-----------|
| `night-crew` (ours, public, MIT) | The agent crew | CI-based analysis with coverage; gate must stay green |
| `<target-fork>` (public fork of an OSS JS/TS project) | What the crew fixes | Automatic analysis; PR analysis gives the per-PR quality gate |

Target selection criteria: active JS/TS project, 5k–50k LOC, `npm test` passes on a clean clone in
< 3 min, ≥ 100 open SonarQube code-smell/bug issues, permissive license.

## 3. Architecture

```
            ┌──────────────── Night Manager (shift loop, budgets, pacing, report) ───────────────┐
            │                                                                                     │
 SonarQube ─┤ Scout ──► Triage ──► [ per-issue Omega workflow, checkpointed every step ]          │
   API      │ (API)     (rules +   input → claim → prepare_worktree → fix(Tirion) → verify_local   │
            │           LLM rank)  → push_pr → await_gate → decide(merge | needs-you) → record     │
            └─────────────────────────────────────────────────────────────────────────────────────┘
                     state/ledger.json · state/checkpoints/<issue>.json · runs/<date>/log.jsonl
```

### Agents

| Agent | Responsibility | Model use | Omega construct |
|-------|----------------|-----------|-----------------|
| Scout | Fetch open issues (`api/issues/search`), drop ones already in the ledger | none | tool step |
| Triage | Deterministic safety filter (rule allowlist, file size, test proximity) then LLM ranks top N and writes a one-line fix intent | small | agent step, `tools: []` |
| Fixer | Runs Tirion headless on one issue in an isolated git worktree; Vortex analyzes + self-fixes | Tirion (Copilot) | `CommandSubagentRunner` / `SubagentSupervisor` with a shell profile |
| Verifier | `npm test`, diff guard (≤ 2 files, ≤ 60 changed lines, no forbidden paths), push branch, open PR, poll PR quality gate | none | tool steps with retry |
| Night Manager | Outer shift loop, budgets, cooldowns, watch mode, writes morning report | small (report prose) | owns the runner; agent step for report |

Handoffs are explicit: each agent's output is a typed record stored in the step output and written to the log
as `{"from":"triage","to":"fixer","issue":"…"}`.

### Per-issue workflow (Omega `defineWorkflow`, sequential supersteps)

1. `input` — issue record from Triage.
2. `claim` — ledger: `queued → in_progress` (idempotent: already in_progress/finished → no-op).
3. `prepare_worktree` — `git worktree add .work/<key> -B nightcrew/<key> origin/main` (re-run safe: removes stale worktree first).
4. `fix` — Tirion: `tirion --prompt @task.md --cd .work/<key> --format result-json --timeout 900 --prompt-permission-mode fail-on-ask`, Vortex via `TIRION_VORTEX_*` env. Output: `{outcome, final_text, usage, changedFiles}`; then commit with message `fix(sonar): <rule> in <file> [nightcrew <key>]`. Commit SHA stored in output.
5. `verify_local` — tests + diff guard. Fail → `decide` routes to `rejected` (worktree discarded).
6. `push_pr` — `git push -u origin nightcrew/<key>`; `gh pr list --head` first, create only if absent.
7. `await_gate` — poll `api/qualitygates/project_status?pullRequest=<n>` (retry/backoff up to 20 min). Pending at timeout → `needs_you`.
8. `decide` — gate OK + tests OK + issue's rule in auto-merge allowlist → `gh pr merge --squash` (skip if already merged). Else label `needs-human`.
9. `record` — ledger final status, metrics, cleanup worktree.

### Shift loop (Night Manager)

```
on start:
  resume every in-flight checkpoint first (state/checkpoints/*.json with status != finished)
  loop until shift end (default 7 h) or STOP file:
    if fix budget left and queue empty → Scout + Triage refill (max every 30 min)
    if fix budget left and queue has items → run next issue workflow
    else → watch mode: poll pending PR gates, re-scan Sonar every 30 min, heartbeat every 5 min
    cooldown between issues (default 4 min) to respect rate limits
  write morning report
```

Watch mode is real work (gate polling, re-scans), so the 6-hour log stays honest when the queue runs dry.

## 4. Durability (pull-the-plug)

- **Checkpoints:** `AgentWorkflowRunner` `onEvent` saver writes `workflow.checkpointed` synchronously to
  `state/checkpoints/<key>.json` via tmp-file + rename; history in `checkpoints.jsonl`. Resume uses
  `runner.resume(workflow, {input}, {checkpoint})`.
- **Ledger:** `state/ledger.json` (tmp+rename) is the source of truth for issue status; Scout never re-queues finished keys.
- **Shift state:** `state/shift.json` — shift id, start time, budgets used; a restart continues the same shift.
- **Idempotent side effects:** deterministic branch names; PR existence check before create; merge checks merged state;
  commit step checks `git log --grep "[nightcrew <key>]"` before running Tirion again (so a crash after Tirion finished
  but before the checkpoint does not re-run the fix).
- **Crash log:** on start, if a previous process left an unfinished shift, log `crash_detected` and `resumed_from` with the step id → feeds the report line "03:12 process stopped, 03:13 resumed from step 4 of 9".

## 5. Guardrails (trust)

- Rule allowlist for triage + a stricter allowlist for auto-merge; vulnerabilities/hotspots never auto-merge.
- Caps: fixes per shift (default 25), Tirion timeout 15 min, LLM calls per shift, diff size.
- Forbidden paths: `.env*`, `.github/`, lockfiles, `package.json` deps.
- Tirion sandbox: `inheritEnv: false`, pass only the `TIRION_*`, Windows profile vars it needs, and `PATH`.
- Secrets only in `.env` (git-ignored); `.env.example` committed.
- `STOP` file for a graceful stop; never force-push; never touch `main` except via squash-merge of a passing PR.

## 6. Observability & morning report

- `runs/<date>/log.jsonl`: `{ts, shift, agent, event, issue?, step?, detail}`; human-readable `runs/<date>/log.md` mirror.
- Report (07:00 or shift end): `reports/<date>.md`, static HTML dashboard `reports/<date>.html`, and a GitHub issue
  on `night-crew` titled "Morning report — <date>". Sections: headline numbers, merged PRs (links), needs-you list,
  crashes/resumes, SonarQube before/after issue count, cost/requests used, **what went wrong**.
- Stretch: a short voice note via Windows SAPI TTS.

## 7. Models

- Tirion: GitHub Copilot sign-in (Student Pack Copilot Pro).
- Omega agents: `openai-compatible:<model>` via GitHub Models (`https://models.github.ai/inference`, GitHub token
  with models scope). Every LLM step has a deterministic fallback (rule-order triage, template report) so a rate
  limit degrades quality, never stops the shift.

## 8. Testing

- Unit tests (vitest): ledger, checkpoint saver, diff guard, triage filter, report rendering, Sonar client (mocked HTTP).
- Workflow test with fake Tirion (a stub CLI) and fake Sonar: full issue path + crash/resume asserting no step repeats.
- `scripts/crash-test.mjs`: starts the crew on a fixture, kills it mid-`fix`/mid-`await_gate`, restarts, asserts
  ledger + effects counts. Used in CI and in the demo.
- Coverage ≥ 80% on new code for our own gate.

## 9. Open risks

| Risk | Mitigation |
|------|-----------|
| `@future-agi/omega-core` API differs from docs' `@omega/core` | Day-1 spike before building on it |
| Tirion headless on Windows / Copilot auth in sandboxed env | Day-1 spike; pass-through env list configurable |
| GitHub Models rate limits | Low LLM usage by design + deterministic fallbacks |
| Laptop sleeps during the 6 h run | Power plan set to never sleep on AC; heartbeat makes gaps visible |
| SonarQube PR analysis slow | `await_gate` backoff; pending → needs-you, not a failure |
