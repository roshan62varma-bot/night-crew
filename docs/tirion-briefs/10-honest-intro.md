# Brief 10 — honest report intro, readable log times

Read `AGENTS.md`. Small change with tests. The first real report's LLM intro exaggerated ("significantly reducing", for 48 → 47) and claimed things the data does not show.

- **`src/report/publish.ts` / `src/report/format.ts`: no LLM in the intro.** Remove `chooseIntro`, `inventsNumber`, `allowedNumbers` and the `llm` dependency of `publishReport` (update `src/index.ts`). Add `factualIntro(d: ReportData): string` in `format.ts`, 2 to 4 plain sentences built only from the data: (1) SonarQube open issues before → after when both are known; (2) crashes: "The process stopped N time(s) and resumed where it left off." only when there is a matching resume, otherwise "The process stopped N time(s)."; (3) how many PRs need a human, when > 0; (4) if issues were rejected or deferred, "N attempts did not work out; the reasons are under What went wrong.". Omit sentences that do not apply; return '' when none apply. No adjectives, no praise. The renderers already skip an empty intro.
- **Headline:** keep the format, but say "issue" or "issues" and "needs"/"need" correctly for 1. When nothing was merged it must not say "I fixed N": say `I fixed no SonarQube issues` followed by the same counts. "fixed" counts merged issues plus PRs waiting for a human, as now.
- **`src/log.ts`, `log.md` lines:** start with `- YYYY-MM-DD HH:MM:SS ` in LOCAL time (no leading space), so the log matches the report's local times. `log.jsonl` keeps UTC ISO timestamps. Write the line `Times are local (UTC+05:30). log.jsonl has UTC.` (offset computed) once, when `log.md` is created.
- Handoffs with an empty issue must not log an empty `issue` field.

Keep commands short: lint, typecheck and only the test files you touched (`npx.cmd vitest run <files>`), each in the foreground. Do not commit. Do not touch README.md.
