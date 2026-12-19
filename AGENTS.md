# Night Crew — instructions for coding agents

Night Crew is an overnight team of Omega agents that fixes SonarQube issues in a target repo.
Each issue's fix is made by Tirion, and nothing merges until the tests and the SonarQube quality gate pass.
Design: `docs/superpowers/specs/2026-12-16-night-crew-design.md`. Plan: `docs/superpowers/plans/2026-12-16-night-crew.md`.
Omega API facts (verified): `docs/omega-api-notes.md`. Read it before touching Omega code.

## Stack and conventions
- Node 24, TypeScript `strict`, **ESM only** (`"type": "module"`, `.js` suffix in relative imports), run with `tsx`.
- Omega: import only from `@future-agi/omega-core` (and `-sdk`, `-memory`). **Never install or import anything from the `@omega` scope.**
- Tests: vitest in `tests/**/*.test.ts`, coverage via `@vitest/coverage-v8` (lcov at `coverage/lcov.info`). Every module ships with tests; keep coverage of `src/` ≥ 85%.
- Lint: ESLint flat config with `typescript-eslint` recommended. Code must pass `npm run lint`, `npm run typecheck`, `npm test`.
- SonarQube must stay clean: no unused variables/imports, no `any` unless unavoidable, prefer `Number.parseInt`, `node:` imports, optional chaining, `readonly` where natural, no nested ternaries, small functions (cognitive complexity < 15).
- Side effects (fs, git, gh, network, child processes) go through injectable dependencies (`Exec`, `fetchImpl`, `now`, `sleep`) so tests never touch the network or real repos except temp dirs.
- All state files are written atomically: write `<file>.tmp`, then `renameSync`.
- Never log or write secrets. Config comes from environment variables (`.env` loaded by `dotenv`); `.env` is git-ignored, `.env.example` lists the names.
- **In your shell on this machine, always run `npm.cmd` and `npx.cmd`** (not `npm`/`npx`): PowerShell blocks the `npm.ps1` shim. Example: `npm.cmd install`, `npm.cmd test`.
- Windows is the main runtime: use `node:path`, never hard-code `/`; spawn with `shell: false` unless a command string is explicitly a shell command.

## Working mode
- You run unattended: **never stop to ask for confirmation or offer options.** Make the fix, re-run the checks, repeat until `npm.cmd run lint`, `npm.cmd run typecheck` and `npm.cmd test` all pass, then report.

## Do not
- Do not edit `docs/`, `.env`, `AGENTS.md` unless the task says so.
- Do not weaken lint rules, tsconfig strictness, coverage settings or the SonarQube configuration to make checks pass.
- Do not add dependencies beyond the ones a task names.
- Never run `git checkout`, `git restore`, `git reset`, `git stash`, `git clean` or `git commit`: the build driver owns git. Never edit `scripts/build/` or `BUILD_STATUS.md`.
