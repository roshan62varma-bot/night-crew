# Brief 04 — LLM wrapper (Omega), Scout and Triage agents

Read `AGENTS.md` and `docs/omega-api-notes.md` ("One-shot LLM call through Omega"). Tests first, then implement. Run checks with `npm.cmd`.

## 1. Config addition
Add `target.fixPaths: string[]` from `TARGET_FIX_PATHS` (comma-separated, trimmed, default `['src/']`). Add it to `.env.example` and the config tests.

## 2. `src/agents/rules.ts`
```ts
export const TRIAGE_ALLOW: ReadonlyMap<string, number>   // rule → priority (lower runs first)
export const AUTO_MERGE_ALLOW: ReadonlySet<string>        // strict subset of TRIAGE_ALLOW keys
```
TRIAGE_ALLOW, in this priority order (both `typescript:` and `javascript:` prefixes for each):
`S7773` (prefer Number.parseInt etc.), `S7767` (Math.trunc), `S2201` (map→forEach when result unused), `S1481` (unused local), `S1128` (unused import),
`S1854` (dead store), `S4325` (unnecessary assertion), `S6582` (optional chain), `S6606` (??=), `S7764` (globalThis), `S7737` (object literal default param),
`S3863` (duplicate import), `S9383` (floating promise), `S8786` (regex simplify).
AUTO_MERGE_ALLOW: `S7773, S7767, S2201, S1481, S1128, S1854, S4325, S3863, S6606, S7764` (both prefixes). Everything else that passes still needs a human: PR labelled `needs-human`.

## 3. `src/llm.ts`
```ts
export interface Llm { complete(system: string, user: string): Promise<string> }
export interface Budget { take(): boolean }                         // false when exhausted
export function createBudget(limit: number, onTake?: () => void): Budget
export function createOmegaLlm(cfg: { id: string; baseUrl: string; token: string }, budget: Budget,
  deps?: { run?: (system: string, user: string) => Promise<string>; timeoutMs?: number }): Llm
export class LlmUnavailableError extends Error {}
```
- Default `run` uses Omega exactly as in `docs/omega-api-notes.md`: `chatCompletionsModel({ id: 'local', baseUrl, apiKey: token, model: id, firstByteTimeoutMs: 300000 })`, `runAgent(agent({ name: 'night-crew', instructions: system, model: 'local', tools: [] }), user, { providers: [provider] })` (NOT `providerFromModel`), returns `String(out.content)`.
- `complete`: if `!budget.take()` → throw `LlmUnavailableError('LLM budget exhausted')`. Race `run` against `timeoutMs` (default 600 000 — the local model on CPU is slow) → on timeout throw `LlmUnavailableError`. Any error from `run` is rethrown as `LlmUnavailableError` with the original message.
- Tests inject `run`; never call a real model.

## 4. `src/agents/scout.ts`
```ts
export interface IssueSource { openIssues(): Promise<SonarIssue[]> }
export async function scout(source: IssueSource, ledger: Ledger): Promise<SonarIssue[]>
```
Returns open issues whose key is not done in the ledger and not `in_progress` (deferred and unknown keys come back).

## 5. `src/agents/triage.ts`
```ts
export interface TriagedIssue extends SonarIssue { intent: string; autoMergeEligible: boolean; rank: number }
export interface SafetyOptions { fixPaths: string[]; forbidden: string[]; maxFileLines: number; lineCount: (file: string) => number | undefined; perFileLimit: number }
export const DEFAULT_FORBIDDEN: readonly string[]  // '.env', '.github/', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '__tests__/', '.test.', '.spec.'
export function safetyFilter(issues: SonarIssue[], opts: SafetyOptions): { kept: SonarIssue[]; dropped: { key: string; reason: string }[] }
export async function triage(issues: SonarIssue[], llm: Llm, max: number): Promise<{ issues: TriagedIssue[]; usedFallback: boolean }>
```
safetyFilter drops, with a reason string: rule not in TRIAGE_ALLOW (`rule_not_allowed`), type VULNERABILITY (`vulnerability`), file not under any `fixPaths` prefix (`outside_fix_paths`), file path containing a forbidden fragment (`forbidden_path`), file longer than `maxFileLines` (`file_too_large`; unknown length → keep), and more than `perFileLimit` issues for the same file (`per_file_limit`, keep the highest-priority ones). Use forward slashes when comparing paths.

triage: sort kept issues by rule priority, then severity (BLOCKER, CRITICAL, MAJOR, MINOR, INFO), then file, then line. Then ask the LLM once:
system = "You are the triage agent of a night crew that fixes SonarQube issues. Reply with JSON only."
user = the top `max * 2` issues as JSON `[{key, rule, file, line, message}]` and the instruction: return a JSON array `[{"key": string, "intent": string}]` in the order you would fix them, `intent` = one short sentence describing the exact code change.
Parse the first JSON array found in the reply. Keep only known keys, in the LLM's order, then append any remaining issues in the deterministic order. Missing/empty intent → `"Fix: " + message`. On LlmUnavailableError, invalid JSON, or a non-array → deterministic order with fallback intents and `usedFallback: true`. Return at most `max`. `rank` = 1-based position. `autoMergeEligible` = rule in AUTO_MERGE_ALLOW.

## 6. Tests
- rules: AUTO_MERGE_ALLOW ⊂ TRIAGE_ALLOW keys.
- llm: budget exhausted throws without calling run; timeout → LlmUnavailableError (use a tiny timeoutMs); run error wrapped; success returns text; createBudget counts and calls onTake.
- scout: filters done and in_progress, keeps deferred.
- triage/safetyFilter: one test per drop reason; per-file limit keeps highest priority; triage with valid LLM JSON (reordered, includes an unknown key that is ignored, one missing intent); fallback when llm throws; fallback on garbage text; never more than `max`; rank and autoMergeEligible set.

Finish when lint, typecheck and tests pass. Do not commit.
