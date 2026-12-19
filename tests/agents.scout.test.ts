import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scout } from '../src/agents/scout.js';
import { Ledger, type LedgerEntry } from '../src/state/ledger.js';
import type { SonarIssue } from '../src/sonar/client.js';

const issue = (key: string): SonarIssue => ({
  key,
  rule: 'typescript:S1481',
  severity: 'MAJOR',
  type: 'CODE_SMELL',
  component: `p:src/${key}.ts`,
  file: `src/${key}.ts`,
  message: 'm',
});

const entry = (key: string, status: LedgerEntry['status']): Omit<LedgerEntry, 'updatedAt'> => ({
  key,
  rule: 'typescript:S1481',
  file: `src/${key}.ts`,
  message: 'm',
  status,
  attempts: 0,
});

describe('scout', () => {
  it('drops done and in_progress issues, keeps deferred and unknown', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-scout-'));
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    ledger.upsert(entry('merged', 'merged'));
    ledger.upsert(entry('needs', 'needs_you'));
    ledger.upsert(entry('busy', 'in_progress'));
    ledger.upsert(entry('later', 'deferred'));
    const source = { openIssues: async () => ['merged', 'needs', 'busy', 'later', 'fresh'].map(issue) };
    const result = await scout(source, ledger);
    expect(result.map((i) => i.key)).toEqual(['later', 'fresh']);
  });
});
