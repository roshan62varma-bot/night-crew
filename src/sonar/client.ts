export type SonarIssueType = 'BUG' | 'CODE_SMELL' | 'VULNERABILITY';
export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: SonarIssueType;
  component: string;
  file: string;
  line?: number;
  message: string;
  effort?: string;
}
export type GateStatus = 'OK' | 'ERROR' | 'PENDING';

export class SonarUnavailableError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SonarUnavailableError';
  }
}

export interface RetryOptions {
  tries?: number;
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_RETRY_AFTER_SECONDS = 120;

/** Transient failure (network error, 5xx, 429) that withRetry may retry. */
class TransientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'TransientError';
  }
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function failure(err: unknown): { status?: number; retryAfterMs?: number } {
  return err instanceof TransientError ? { status: err.status, retryAfterMs: err.retryAfterMs } : {};
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const tries = opts.tries ?? 3;
  const baseMs = opts.baseMs ?? 2000;
  const sleep = opts.sleep ?? realSleep;
  let last: { status?: number } = {};
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SonarUnavailableError) throw err;
      const info = failure(err);
      last = info;
      if (attempt < tries - 1) {
        await sleep(info.retryAfterMs ?? baseMs * 2 ** attempt);
      }
    }
  }
  const detail = last.status === undefined ? 'network error' : `HTTP ${last.status}`;
  throw new SonarUnavailableError(`SonarQube unavailable after ${tries} tries (${detail})`, last.status);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number.parseInt(header, 10);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000;
}

interface RawIssue {
  key: string;
  rule: string;
  severity: string;
  type: SonarIssueType;
  component: string;
  line?: number;
  message: string;
  effort?: string;
}

interface IssuesResponse {
  paging?: { total?: number };
  issues?: RawIssue[];
}

function mapIssue(raw: RawIssue): SonarIssue {
  const colon = raw.component.indexOf(':');
  const issue: SonarIssue = {
    key: raw.key,
    rule: raw.rule,
    severity: raw.severity,
    type: raw.type,
    component: raw.component,
    file: colon === -1 ? raw.component : raw.component.slice(colon + 1),
    message: raw.message,
  };
  if (raw.line !== undefined) issue.line = raw.line;
  if (raw.effort !== undefined) issue.effort = raw.effort;
  return issue;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.endsWith('/', end)) end--;
  return url.slice(0, end);
}

export interface SonarConfig {
  token: string;
  baseUrl: string;
  projectKey: string;
  org: string;
}

export class SonarClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retry: RetryOptions;

  constructor(
    private readonly cfg: SonarConfig,
    deps: { fetchImpl?: typeof fetch; retry?: RetryOptions } = {},
  ) {
    this.baseUrl = stripTrailingSlashes(cfg.baseUrl);
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
    this.retry = deps.retry ?? {};
  }

  async openIssues(
    opts: { types?: SonarIssueType[]; pageSize?: number; maxPages?: number } = {},
  ): Promise<SonarIssue[]> {
    const types = (opts.types ?? ['BUG', 'CODE_SMELL']).join(',');
    const pageSize = opts.pageSize ?? 100;
    const maxPages = opts.maxPages ?? 10;
    const out: SonarIssue[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const body = await this.searchIssues({ types, ps: String(pageSize), p: String(page) });
      const issues = body.issues ?? [];
      out.push(...issues.map(mapIssue));
      if (issues.length === 0 || page * pageSize >= (body.paging?.total ?? 0)) break;
    }
    return out;
  }

  async issueCount(): Promise<number> {
    const body = await this.searchIssues({ ps: '1' });
    return body.paging?.total ?? 0;
  }

  async prGate(pr: number): Promise<GateStatus> {
    const res = await this.get(
      '/api/qualitygates/project_status',
      { projectKey: this.cfg.projectKey, pullRequest: String(pr) },
      true,
    );
    if (res === null) return 'PENDING';
    const body = (await res.json()) as { projectStatus?: { status?: string } };
    const status = body.projectStatus?.status;
    if (status === 'OK' || status === 'ERROR') return status;
    return 'PENDING';
  }

  private async searchIssues(extra: Record<string, string>): Promise<IssuesResponse> {
    const res = await this.get('/api/issues/search', {
      componentKeys: this.cfg.projectKey,
      resolved: 'false',
      ...extra,
    });
    return (await res!.json()) as IssuesResponse;
  }

  /** GET with retry. Returns null for a 404 when allowNotFound is set. */
  private get(
    path: string,
    params: Record<string, string>,
    allowNotFound = false,
  ): Promise<Response | null> {
    const url = `${this.baseUrl}${path}?${new URLSearchParams(params).toString()}`;
    return withRetry(() => this.attempt(url, allowNotFound), this.retry);
  }

  private async attempt(url: string, allowNotFound: boolean): Promise<Response | null> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.cfg.token}` } });
    } catch {
      // Original message is dropped on purpose: it could echo request details.
      throw new TransientError('network error');
    }
    if (res.ok) return res;
    if (res.status === 404 && allowNotFound) return null;
    if (res.status === 429) {
      throw new TransientError('HTTP 429', 429, parseRetryAfter(res.headers.get('Retry-After')));
    }
    if (res.status >= 500) throw new TransientError(`HTTP ${res.status}`, res.status);
    throw new SonarUnavailableError(`SonarQube request failed (HTTP ${res.status})`, res.status);
  }
}
