import { describe, it, expect } from 'vitest';
import { AUTO_MERGE_ALLOW, TRIAGE_ALLOW } from '../src/agents/rules.js';

describe('rules', () => {
  it('AUTO_MERGE_ALLOW is a strict subset of TRIAGE_ALLOW keys', () => {
    for (const rule of AUTO_MERGE_ALLOW) expect(TRIAGE_ALLOW.has(rule)).toBe(true);
    expect(AUTO_MERGE_ALLOW.size).toBeLessThan(TRIAGE_ALLOW.size);
  });

  it('covers both prefixes with matching priorities', () => {
    expect(TRIAGE_ALLOW.size).toBe(28);
    expect(AUTO_MERGE_ALLOW.size).toBe(20);
    expect(TRIAGE_ALLOW.get('typescript:S7773')).toBe(0);
    expect(TRIAGE_ALLOW.get('javascript:S7773')).toBe(0);
    expect(TRIAGE_ALLOW.get('typescript:S8786')).toBe(13);
  });

  it('keeps human-review rules out of auto merge', () => {
    for (const id of ['S6582', 'S7737', 'S9383', 'S8786']) {
      expect(AUTO_MERGE_ALLOW.has(`typescript:${id}`)).toBe(false);
      expect(TRIAGE_ALLOW.has(`typescript:${id}`)).toBe(true);
    }
  });
});
