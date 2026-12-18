# Brief 01 — project scaffold, config loader, run logger

Read `AGENTS.md` first and follow it.

## 1. Scaffold
Create a Node 24 TypeScript ESM project in this folder (it already has README.md, LICENSE, AGENTS.md, docs/ — keep them).

- `package.json`: name `night-crew`, version `0.1.0`, `"type": "module"`, `"private": true`, `"engines": {"node": ">=22.18"}`, license MIT.
  - dependencies: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`, `dotenv`
  - devDependencies: `typescript`, `tsx`, `vitest`, `@vitest/coverage-v8`, `eslint`, `@eslint/js`, `typescript-eslint`, `@types/node`
  - scripts: `"start": "tsx src/index.ts"`, `"test": "vitest run --coverage"`, `"lint": "eslint ."`, `"typecheck": "tsc --noEmit"`
- `tsconfig.json`: target ES2023, module/moduleResolution `NodeNext`, `strict: true`, `noUncheckedIndexedAccess: true`, `noEmit: true`, `skipLibCheck: true`, include `src`, `tests`, `scripts`.
- `vitest.config.ts`: tests `tests/**/*.test.ts`, coverage provider v8, reporters `text` + `lcov`, reportsDirectory `coverage`, include `src/**`, exclude `src/index.ts`.
- `eslint.config.js` (flat): `@eslint/js` recommended + `typescript-eslint` recommended; ignore `coverage`, `node_modules`, `.work`, `state`, `runs`, `reports`. Rule: `@typescript-eslint/no-unused-vars` error (args starting `_` allowed).
- `.gitignore`: `node_modules/`, `coverage/`, `.env`, `state/`, `.work/`, `*.tmp`. (Keep `runs/` and `reports/` tracked.)
- `.env.example` with these names and empty or example values:
  `SONAR_TOKEN=`, `SONAR_ORG=`, `SONAR_PROJECT_KEY=`, `SONAR_BASE_URL=https://sonarcloud.io`, `TARGET_REPO=owner/name`, `TARGET_DIR=`, `TARGET_DEFAULT_BRANCH=master`, `TARGET_SETUP_COMMAND=`, `TARGET_TEST_COMMAND=npm test`, `GITHUB_MODELS_TOKEN=`, `OMEGA_MODEL=openai/gpt-4.1-mini`, `OMEGA_MODEL_BASE_URL=https://models.github.ai/inference`, `TIRION_BIN=tirion`, `TIRION_MODEL=gpt-4.1`, `SHIFT_HOURS=7`, `FIXES_PER_SHIFT=25`, `COOLDOWN_SEC=240`.
- `sonar-project.properties`: `sonar.projectKey=roshan62varma-bot_night-crew`, `sonar.organization=roshan62varma-bot`, `sonar.sources=src`, `sonar.tests=tests`, `sonar.javascript.lcov.reportPaths=coverage/lcov.info`, `sonar.coverage.exclusions=src/index.ts,scripts/**`. Do not exclude anything else.
- `.github/workflows/ci.yml`: on push to `main` and on pull_request. Job `build` on ubuntu-latest: checkout with `fetch-depth: 0`, setup-node 24 with npm cache, `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, then `SonarSource/sonarqube-scan-action@v6` with env `SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}`.
- `src/index.ts`: placeholder `main()` that loads config and prints `night-crew ready` (it will be replaced later). Must not run on import in tests — only when executed directly.

## 2. `src/config.ts`
```ts
export interface Config {
  sonar: { token: string; org: string; projectKey: string; baseUrl: string };
  target: { repo: string; dir: string; defaultBranch: string; setupCommand: string; testCommand: string };
  limits: { shiftHours: number; fixesPerShift: number; tirionTimeoutSec: number; cooldownSec: number;
            maxFiles: number; maxChangedLines: number; llmCallsPerShift: number; gateTimeoutMin: number };
  model: { id: string; baseUrl: string; token: string };
  tirion: { bin: string; model: string };
  paths: { root: string; state: string; runs: string; reports: string; work: string };
}
export class ConfigError extends Error {}
export function loadConfig(env: NodeJS.ProcessEnv = process.env, root: string = process.cwd()): Config
```
- Required: `SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT_KEY, TARGET_REPO, TARGET_DIR, GITHUB_MODELS_TOKEN`. When any are missing, throw ONE `ConfigError` whose message names every missing variable.
- Defaults: baseUrl `https://sonarcloud.io`, defaultBranch `master`, setupCommand `''`, testCommand `npm test`, shiftHours 7, fixesPerShift 25, tirionTimeoutSec 900, cooldownSec 240, maxFiles 2, maxChangedLines 60, llmCallsPerShift 60, gateTimeoutMin 20, model id `openai/gpt-4.1-mini`, model baseUrl `https://models.github.ai/inference`, tirion bin `tirion`, tirion model `gpt-4.1`.
- Optional numeric env overrides: `SHIFT_HOURS, FIXES_PER_SHIFT, TIRION_TIMEOUT_SEC, COOLDOWN_SEC, MAX_FILES, MAX_CHANGED_LINES, LLM_CALLS_PER_SHIFT, GATE_TIMEOUT_MIN`; a non-numeric or non-positive value throws `ConfigError` naming the variable. (`SHIFT_HOURS` may be fractional, e.g. `0.05`.)
- Paths: `state = <root>/state`, `runs = <root>/runs`, `reports = <root>/reports`, `work = <root>/.work`, all via `node:path`.
- Do NOT call `dotenv` inside `loadConfig` (keep it pure); `src/index.ts` does `import 'dotenv/config'`.

## 3. `src/log.ts`
```ts
export type AgentName = 'scout' | 'triage' | 'fixer' | 'verifier' | 'manager';
export interface LogEvent { ts: string; shift: string; agent: AgentName; event: string;
  issue?: string; step?: string; detail?: Record<string, unknown> }
export interface Logger {
  log(e: Omit<LogEvent, 'ts' | 'shift'>): void;
  handoff(from: AgentName, to: AgentName, issue: string, detail?: Record<string, unknown>): void;
  readonly dir: string;
}
export function createLogger(opts: { runsDir: string; shiftId: string; shiftDate: string; now?: () => Date;
  echo?: (line: string) => void }): Logger
```
- Directory is `<runsDir>/<shiftDate>/` (create it). The date comes ONLY from `shiftDate`, never from `now()` — a shift that started on 2026-12-20 keeps writing to `runs/2026-12-20/` after midnight.
- Each `log` call appends exactly one JSON line to `log.jsonl` (`ts` = `now().toISOString()`) and one readable line to `log.md`, format: `` - `HH:MM:SS` **agent** event · issue · step — key=value, key=value `` (omit missing parts). Use `appendFileSync`.
- `echo` (default: `console.log`) receives the readable line, so the terminal shows progress.
- `handoff(from, to, issue)` logs `{ agent: from, event: 'handoff', issue, detail: { from, to, ...detail } }`.

## 4. Tests (write first, then implement)
- `tests/config.test.ts`: all required vars → defaults above; two missing → message contains both names; `FIXES_PER_SHIFT=abc` → ConfigError naming it; `SHIFT_HOURS=0.05` accepted; paths under root.
- `tests/log.test.ts` (use a temp dir from `fs.mkdtempSync(os.tmpdir())`): one JSON line per call with ts and shift; md line written; **shiftDate `2026-12-20` with `now` = `2026-12-21T01:00:00Z` writes into `runs/2026-12-20/`**; `handoff` writes `event: 'handoff'` with `detail.from`/`detail.to`; echo receives the line.
- `tests/smoke.test.ts`: importing `src/config.ts` works.

## 5. Finish
Run `npm install`, then `npm run lint`, `npm run typecheck`, `npm test`. All must pass with no warnings you introduced. Fix anything that fails. Do not commit.
