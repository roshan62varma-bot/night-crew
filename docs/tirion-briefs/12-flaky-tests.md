# Brief 12 — flaky target tests, stale reasons

Read `AGENTS.md`. Small changes with tests. Found during the official run: two correct one-line fixes were rejected because one git-based test in the target repo timed out at 5 s, while 375 others passed.

1. **Re-run failed tests once (`src/agents/verifier.ts`, `verifyLocal`).** When the test command fails, run it once more in the same worktree. If the second run passes, verification succeeds but the result carries `flaky: true` and the first run's output tail. If it fails again, the result is `tests_failed` as now, with the second run's tail. Log an event `tests_rerun` (agent `verifier`) with `passed` true or false.
2. **A fix that only passed on the re-run is never merged automatically.** In the decide step it ends as `needs_you` with reason `tests_flaky` (even for auto-merge rules), and the PR body says in one line that the tests failed once and passed when run again. The morning report lists it under "needs you" like any other.
3. **No stale reason on a later outcome.** When an issue that was deferred earlier is tried again, the reason from the earlier attempt must not appear on the new outcome: `issue_done` / `issue_outcome` for a `merged` issue logged `reason=tirion_rate_limited` from an earlier attempt. Clear the reason when a new attempt starts, unless the new attempt sets one.

Keep the state, checkpoint and ledger formats readable by the previous version (adding optional fields is fine). Keep commands short: lint, typecheck and only the test files you touched (`npx.cmd vitest run <files>`), each in the foreground. Do not commit. Do not touch README.md.
