import { describe, it, expect, vi } from 'vitest';
import { SonarClient, SonarUnavailableError, withRetry } from '../src/sonar/client.js';

const TOKEN = 'secret-token-123';
const cfg = { token: TOKEN, baseUrl: 'https://sonar.example/', projectKey: 'proj', org: 'org' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function rawIssue(i: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `K${i}`,
    rule: 'ts:S1',
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    component: `proj:src/f${i}.ts`,
    message: `msg ${i}`,
    ...extra,
  };
}

function makeClient(fetchImpl: typeof fetch, sleep = vi.fn().mockResolvedValue(undefined)) {
  const client = new SonarClient(cfg, { fetchImpl, retry: { sleep } });
  return { client, sleep };
}

function urlOf(fetchMock: ReturnType<typeof vi.fn>, call: number): URL {
  return new URL(String(fetchMock.mock.calls[call]![0]));
}

describe('SonarClient.openIssues', () => {
  it('pages across 3 pages and stops at total', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const p = Number(new URL(String(input)).searchParams.get('p'));
      const issues = p < 3 ? [rawIssue(p * 10), rawIssue(p * 10 + 1)] : [rawIssue(30)];
      return json({ paging: { total: 5 }, issues });
    });
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    const issues = await client.openIssues({ pageSize: 2 });
    expect(issues).toHaveLength(5);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stops at maxPages', async () => {
    const fetchMock = vi.fn(async () => json({ paging: { total: 1000 }, issues: [rawIssue(1)] }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    await client.openIssues({ pageSize: 1, maxPages: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops when a page is empty', async () => {
    const fetchMock = vi.fn(async () => json({ paging: { total: 1000 }, issues: [] }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    expect(await client.openIssues()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps file and line', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        paging: { total: 2 },
        issues: [
          rawIssue(1, { line: 42, effort: '5min', component: 'proj:src/a:b.ts' }),
          rawIssue(2, { component: 'bare.ts' }),
        ],
      }),
    );
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    const [a, b] = await client.openIssues();
    expect(a).toEqual({
      key: 'K1',
      rule: 'ts:S1',
      severity: 'MAJOR',
      type: 'CODE_SMELL',
      component: 'proj:src/a:b.ts',
      file: 'src/a:b.ts',
      line: 42,
      message: 'msg 1',
      effort: '5min',
    });
    expect(b!.file).toBe('bare.ts');
    expect(b!.line).toBeUndefined();
  });

  it('sends bearer header and default query params', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => json({ paging: { total: 0 }, issues: [] }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    await client.openIssues();
    const init = fetchMock.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    const url = urlOf(fetchMock, 0);
    expect(url.origin + url.pathname).toBe('https://sonar.example/api/issues/search');
    expect(url.searchParams.get('componentKeys')).toBe('proj');
    expect(url.searchParams.get('resolved')).toBe('false');
    expect(url.searchParams.get('types')).toBe('BUG,CODE_SMELL');
    expect(url.searchParams.get('ps')).toBe('100');
    expect(url.searchParams.get('p')).toBe('1');
  });

  it('honours custom types and page size', async () => {
    const fetchMock = vi.fn(async () => json({ paging: { total: 0 }, issues: [] }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    await client.openIssues({ types: ['VULNERABILITY', 'BUG'], pageSize: 50 });
    const url = urlOf(fetchMock, 0);
    expect(url.searchParams.get('types')).toBe('VULNERABILITY,BUG');
    expect(url.searchParams.get('ps')).toBe('50');
  });
});

describe('SonarClient.issueCount', () => {
  it('returns paging.total using ps=1 and no type filter', async () => {
    const fetchMock = vi.fn(async () => json({ paging: { total: 77 }, issues: [] }));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    expect(await client.issueCount()).toBe(77);
    const url = urlOf(fetchMock, 0);
    expect(url.searchParams.get('ps')).toBe('1');
    expect(url.searchParams.has('types')).toBe(false);
  });
});

describe('SonarClient.prGate', () => {
  const gate = async (res: () => Response) => {
    const fetchMock = vi.fn(async () => res());
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    return { status: await client.prGate(12), fetchMock };
  };

  it('maps OK', async () => {
    const { status, fetchMock } = await gate(() => json({ projectStatus: { status: 'OK' } }));
    expect(status).toBe('OK');
    const url = urlOf(fetchMock, 0);
    expect(url.pathname).toBe('/api/qualitygates/project_status');
    expect(url.searchParams.get('projectKey')).toBe('proj');
    expect(url.searchParams.get('pullRequest')).toBe('12');
  });

  it('maps ERROR', async () => {
    expect((await gate(() => json({ projectStatus: { status: 'ERROR' } }))).status).toBe('ERROR');
  });

  it('maps NONE to PENDING', async () => {
    expect((await gate(() => json({ projectStatus: { status: 'NONE' } }))).status).toBe('PENDING');
  });

  it('maps missing status to PENDING', async () => {
    expect((await gate(() => json({}))).status).toBe('PENDING');
  });

  it('maps 404 to PENDING without retry', async () => {
    const { status, fetchMock } = await gate(() => json({}, 404));
    expect(status).toBe('PENDING');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('retry behaviour', () => {
  it('retries 503 then succeeds with exactly 2 calls', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ paging: { total: 3 } }));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    expect(await client.issueCount()).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('throws SonarUnavailableError after three 503s with exponential backoff', async () => {
    const fetchMock = vi.fn(async () => json({}, 503));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    const err = await client.issueCount().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SonarUnavailableError);
    expect((err as SonarUnavailableError).status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000]);
  });

  it('honours Retry-After on 429', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({}, 429, { 'Retry-After': '7' }))
      .mockResolvedValueOnce(json({ paging: { total: 1 } }));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    await client.issueCount();
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('caps Retry-After at 120 seconds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({}, 429, { 'Retry-After': '9999' }))
      .mockResolvedValueOnce(json({ paging: { total: 1 } }));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    await client.issueCount();
    expect(sleep).toHaveBeenCalledWith(120_000);
  });

  it('uses backoff on 429 without a usable Retry-After', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({}, 429))
      .mockResolvedValueOnce(json({}, 429, { 'Retry-After': 'soon' }))
      .mockResolvedValueOnce(json({ paging: { total: 1 } }));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    await client.issueCount();
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000]);
  });

  it('retries network errors and reports unavailable without leaking the token', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error(`connect failed for Bearer ${TOKEN}`);
    });
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    const err = await client.issueCount().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SonarUnavailableError);
    expect((err as SonarUnavailableError).status).toBeUndefined();
    expect((err as Error).message).not.toContain(TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('throws on 401 without retry and without leaking the token', async () => {
    const fetchMock = vi.fn(async () => json({}, 401));
    const { client, sleep } = makeClient(fetchMock as unknown as typeof fetch);
    const err = await client.issueCount().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SonarUnavailableError);
    expect((err as SonarUnavailableError).status).toBe(401);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('503 error message does not contain the token', async () => {
    const fetchMock = vi.fn(async () => json({}, 503));
    const { client } = makeClient(fetchMock as unknown as typeof fetch);
    const err = await client.prGate(1).catch((e: unknown) => e);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('uses the global fetch and real sleep by default', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => json({ paging: { total: 9 } })) as unknown as typeof fetch;
    try {
      expect(await new SonarClient(cfg).issueCount()).toBe(9);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('withRetry', () => {
  it('returns the value on first success', async () => {
    const sleep = vi.fn();
    expect(await withRetry(async () => 5, { sleep })).toBe(5);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('respects tries and baseMs options', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fn = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(withRetry(fn, { tries: 4, baseMs: 10, sleep })).rejects.toBeInstanceOf(SonarUnavailableError);
    expect(fn).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([10, 20, 40]);
  });

  it('does not retry a SonarUnavailableError thrown by fn', async () => {
    const fn = vi.fn(async () => {
      throw new SonarUnavailableError('nope', 400);
    });
    await expect(withRetry(fn, { sleep: vi.fn() })).rejects.toThrow('nope');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('really sleeps by default', async () => {
    let n = 0;
    const result = await withRetry(async () => {
      if (n++ === 0) throw new Error('once');
      return 'ok';
    }, { baseMs: 1 });
    expect(result).toBe('ok');
  });
});
