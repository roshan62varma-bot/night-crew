# Brief 01b — install and verify brief 01

Read `AGENTS.md`. Brief 01 (`docs/tirion-briefs/01-scaffold-config-log.md`) is written but was never run.
1. Run `npm.cmd install`.
2. Run `npm.cmd run lint`, `npm.cmd run typecheck`, `npm.cmd test`. Fix every error in the code you wrote (not by weakening configs).
3. Re-check brief 01 item by item and fix anything missing or different (exact interfaces, defaults, log format, the shiftDate-after-midnight test, `.env.example` names, ci.yml, sonar-project.properties).
4. Finish only when all three commands pass. Report the final test summary and coverage numbers. Do not commit.
