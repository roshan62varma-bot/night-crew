import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_FORBIDDEN, safetyFilter, triage, type SafetyOptions } from '../src/agents/triage.js';
import { LlmUnavailableError, type Llm } from '../src/llm.js';
import type { SonarIssue } from '../src/sonar/client.js';

function mk(key: string, over: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key,
    rule: 'typescript:S1481',
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    component: 'p:src/a.ts',
    file: 'src/a.ts',
    line: 1,
    message: `msg ${key}`,
    ...over,
  };
}

const opts = (over: Partial<SafetyOptions> = {}): SafetyOptions => ({
  fixPaths: ['src/'],
  forbidden: [...DEFAULT_FORBIDDEN],
  maxFileLines: 500,
  lineCount: () => undefined,
  perFileLimit: 3,
  ...over,
});

const reasonOf = (issue: SonarIssue, o: SafetyOptions = opts()) => {
  const r = safetyFilter([issue], o);
  return r.dropped[0]?.reason ?? 'kept';
};

describe('safetyFilter', () => {
  it('keeps a clean issue', () => {
    const r = safetyFilter([mk('A')], opts());
    expect(r.kept.map((i) => i.key)).toEqual(['A']);
    expect(r.dropped).toEqual([]);
  });

  it('drops rules that are not allowed', () => {
    expect(reasonOf(mk('A', { rule: 'typescript:S9999' }))).toBe('rule_not_allowed');
  });

  it('drops vulnerabilities', () => {
    expect(reasonOf(mk('A', { type: 'VULNERABILITY' }))).toBe('vulnerability');
  });

  it('drops files outside fixPaths, comparing with forward slashes', () => {
    expect(reasonOf(mk('A', { file: 'lib/a.ts' }))).toBe('outside_fix_paths');
    expect(reasonOf(mk('A', { file: 'src\\a.ts' }))).toBe('kept');
    expect(reasonOf(mk('A', { file: 'src/a.ts' }), opts({ fixPaths: ['src\\'] }))).toBe('kept');
  });

  it('drops forbidden paths', () => {
    expect(reasonOf(mk('A', { file: 'src/a.test.ts' }))).toBe('forbidden_path');
    expect(reasonOf(mk('A', { file: 'src/__tests__/a.ts' }))).toBe('forbidden_path');
  });

  it('drops files that are too large but keeps unknown length', () => {
    expect(reasonOf(mk('A'), opts({ lineCount: () => 501 }))).toBe('file_too_large');
    expect(reasonOf(mk('A'), opts({ lineCount: () => 500 }))).toBe('kept');
    expect(reasonOf(mk('A'), opts({ lineCount: () => undefined }))).toBe('kept');
  });

  it('enforces the per-file limit keeping the highest-priority issues', () => {
    const issues = [
      mk('low1', { rule: 'typescript:S8786', line: 1 }),
      mk('hi', { rule: 'typescript:S7773', line: 9 }),
      mk('low2', { rule: 'typescript:S9383', line: 2 }),
      mk('mid', { rule: 'typescript:S1481', line: 3 }),
      mk('other', { file: 'src/b.ts', rule: 'typescript:S8786' }),
    ];
    const r = safetyFilter(issues, opts({ perFileLimit: 2 }));
    expect(r.kept.map((i) => i.key).sort()).toEqual(['hi', 'mid', 'other']);
    expect(r.dropped.map((d) => d.reason)).toEqual(['per_file_limit', 'per_file_limit']);
    expect(r.dropped.map((d) => d.key).sort()).toEqual(['low1', 'low2']);
  });
});

const llmReturning = (text: string): Llm => ({ complete: vi.fn().mockResolvedValue(text) });

describe('triage', () => {
  const issues = [
    mk('A', { rule: 'typescript:S1481', line: 5 }),
    mk('B', { rule: 'typescript:S7773', line: 2 }),
    mk('C', { rule: 'typescript:S1128', line: 1 }),
  ];

  it('uses the LLM order and intents, ignoring unknown keys and filling missing intents', async () => {
    const reply = 'Sure:\n[{"key":"C","intent":"Remove import"},{"key":"ZZZ","intent":"x"},{"key":"A"}]\nDone';
    const llm = llmReturning(reply);
    const r = await triage(issues, llm, 10);
    expect(r.usedFallback).toBe(false);
    expect(r.issues.map((i) => i.key)).toEqual(['C', 'A', 'B']);
    expect(r.issues.map((i) => i.intent)).toEqual(['Remove import', 'Fix: msg A', 'Fix: msg B']);
    expect(r.issues.map((i) => i.rank)).toEqual([1, 2, 3]);
    const [system, user] = (llm.complete as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string];
    expect(system).toBe('You are the triage agent of a night crew that fixes SonarQube issues. Reply with JSON only.');
    expect(user).toContain('"key":"B"');
  });

  it('sends only the top max*2 issues to the LLM', async () => {
    const llm = llmReturning('[]');
    await triage(issues, llm, 1);
    const user = (llm.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(user).toContain('"key":"B"');
    expect(user).toContain('"key":"A"');
    expect(user).not.toContain('"key":"C"');
  });

  it('ignores duplicate keys and malformed items', async () => {
    const r = await triage(issues, llmReturning('[{"key":"A","intent":"one"},{"key":"A","intent":"two"},1,null,{"x":1}]'), 3);
    expect(r.issues[0]).toMatchObject({ key: 'A', intent: 'one' });
    expect(r.issues).toHaveLength(3);
  });

  it('falls back to deterministic order when the LLM is unavailable', async () => {
    const llm: Llm = { complete: vi.fn().mockRejectedValue(new LlmUnavailableError('down')) };
    const r = await triage(issues, llm, 10);
    expect(r.usedFallback).toBe(true);
    expect(r.issues.map((i) => i.key)).toEqual(['B', 'A', 'C']);
    expect(r.issues[0]?.intent).toBe('Fix: msg B');
  });

  it('falls back on garbage and non-array replies', async () => {
    for (const text of ['not json at all', '{"key":"A"}', '[broken', '']) {
      const r = await triage(issues, llmReturning(text), 10);
      expect(r.usedFallback).toBe(true);
      expect(r.issues.map((i) => i.key)).toEqual(['B', 'A', 'C']);
    }
  });

  it('rethrows unexpected LLM errors', async () => {
    const llm: Llm = { complete: vi.fn().mockRejectedValue(new TypeError('bug')) };
    await expect(triage(issues, llm, 3)).rejects.toThrow('bug');
  });

  it('never returns more than max', async () => {
    const many = Array.from({ length: 7 }, (_, i) => mk(`K${i}`, { line: i + 1 }));
    const r = await triage(many, llmReturning('[]'), 3);
    expect(r.issues).toHaveLength(3);
    expect(r.issues.map((i) => i.rank)).toEqual([1, 2, 3]);
  });

  it('sorts by priority, severity, file, then line', async () => {
    const set = [
      mk('d', { file: 'src/b.ts', line: 1 }),
      mk('c', { file: 'src/a.ts', line: 9 }),
      mk('b', { file: 'src/a.ts', line: 2 }),
      mk('a', { severity: 'BLOCKER', file: 'src/z.ts' }),
      mk('p', { rule: 'javascript:S7773', severity: 'INFO', file: 'src/z.ts' }),
    ];
    const r = await triage(set, llmReturning('nope'), 10);
    expect(r.issues.map((i) => i.key)).toEqual(['p', 'a', 'b', 'c', 'd']);
  });

  it('sets autoMergeEligible from the rule', async () => {
    const set = [mk('auto', { rule: 'typescript:S7773' }), mk('human', { rule: 'typescript:S6582' })];
    const r = await triage(set, llmReturning('[]'), 5);
    const byKey = Object.fromEntries(r.issues.map((i) => [i.key, i.autoMergeEligible]));
    expect(byKey).toEqual({ auto: true, human: false });
  });

  it('returns nothing, without calling the LLM, for no issues', async () => {
    const llm = llmReturning('[]');
    const r = await triage([], llm, 5);
    expect(r).toEqual({ issues: [], usedFallback: false });
    expect(llm.complete).not.toHaveBeenCalled();
  });
});
