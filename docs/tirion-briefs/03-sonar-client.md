# Brief 03 — SonarQube Cloud client with retry

Read `AGENTS.md`. Tests first (mock `fetch` — inject it, never hit the network), then implement. Run checks with `npm.cmd`.

## `src/sonar/client.ts`
```ts
export type SonarIssueType = 'BUG' | 'CODE_SMELL' | 'VULNERABILITY';
export interface SonarIssue { key: string; rule: string; severity: string; type: SonarIssueType; component: string;
  file: string; line?: number; message: string; effort?: string }
export type GateStatus = 'OK' | 'ERROR' | 'PENDING';
export class SonarUnavailableError extends Error { constructor(message: string, readonly status?: number) }
export interface RetryOptions { tries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> }
export async function withRetry<T>(fn: () => Promise<T>, opts?: RetryOptions): Promise<T>
export class SonarClient {
  constructor(cfg: { token: string; baseUrl: string; projectKey: string; org: string }, deps?: { fetchImpl?: typeof fetch; retry?: RetryOptions });
  openIssues(opts?: { types?: SonarIssueType[]; pageSize?: number; maxPages?: number }): Promise<SonarIssue[]>;
  issueCount(): Promise<number>;
  prGate(pr: number): Promise<GateStatus>;
}
```
Behavior:
- Auth header `Authorization: Bearer <token>`. Base URL without trailing slash.
- `openIssues`: GET `/api/issues/search?componentKeys=<projectKey>&resolved=false&types=<csv>&ps=<pageSize>&p=<page>` (defaults: types `BUG,CODE_SMELL`, pageSize 100, maxPages 10). Stop when `p * ps >= paging.total` or maxPages reached. Map each issue: `file` = part of `component` after the first `:`; `line` optional.
- `issueCount`: same endpoint with `ps=1`, return `paging.total` (all types).
- `prGate`: GET `/api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>`. `projectStatus.status` `OK` → `OK`; `ERROR` → `ERROR`; `NONE`, missing, or HTTP 404 → `PENDING`.
- `withRetry`: default 3 tries, baseMs 2000, exponential backoff (base, 2×base…). Retry on: network errors (fetch throws), HTTP 5xx, HTTP 429. For 429 wait `Retry-After` seconds when the header is present (capped at 120 s) instead of the backoff. Other 4xx (except the 404 handled in `prGate`) throw immediately. After the last try throw `SonarUnavailableError` with the last status. Use the injected `sleep` (default real timer) so tests run instantly.
- Never put the token in error messages.

## Tests `tests/sonar.client.test.ts`
paging across 3 pages stops at total; `file` and `line` mapping; bearer header sent; types/ps query params; 503 then 200 → succeeds with exactly 2 calls; three 503s → `SonarUnavailableError`; 429 with `Retry-After: 7` → sleep called with 7000; 401 → throws without retry (1 call); `prGate` OK / ERROR / NONE / 404; `issueCount`; error message does not contain the token.

Finish when lint, typecheck and tests pass. Do not commit.
