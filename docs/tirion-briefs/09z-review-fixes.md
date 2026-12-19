# Brief 09z — final review fixes

Read `AGENTS.md`. Small, focused fixes with tests. Run checks with `npm.cmd`, including `npm.cmd run crash-test`. Skip anything that is already done.

- **`scripts/crash-test.mjs` fails on Linux CI with `kill ESRCH`:** `killHard` must be a no-op when the process has already exited (check `child.exitCode !== null || child.signalCode !== null`, and ignore only the `ESRCH` error code from `process.kill`; rethrow anything else). The first kill, the real pull-the-plug, must still prove the process was alive: fail the test if the child had already exited before that kill.
- **SonarQube S8786 in `src/agents/fixer.ts` (`parseRetryAfter`):** replace the nested-quantifier regex with a linear approach: find `retry after` (case-insensitive) with `indexOf`, take the next 40 characters, and read consecutive `<number><h|m|s>` tokens with simple, non-nested matching, stopping at the first token that does not match. Keep the existing tests passing (`2h 50m 03s` → 10203) and add: `1h43m51s`, `45s`, `retry after a while` → undefined.
- **SonarQube S4036 in `src/ops/exec.ts`:** only if it is still there, start `taskkill` by absolute path (`path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')`). No NOSONAR.

Finish when lint, typecheck, tests and `npm.cmd run crash-test` pass. Do not commit.

Keep commands short: run lint, typecheck and only the test files you touched (`npx.cmd vitest run <files>`), each in the foreground, plus the crash test once. The build driver runs the full suite afterwards.
