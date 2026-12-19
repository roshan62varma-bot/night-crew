import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Llm } from '../src/llm.js';
import type { LogEvent } from '../src/log.js';
import { Ledger, type LedgerEntry } from '../src/state/ledger.js';
import type { ShiftState } from '../src/state/shift.js';
import { collectReport, readLog, type ReportData } from '../src/report/collect.js';
import { hhmm, plainReason } from '../src/report/format.js';
import { escapeHtml, renderHtml } from '../src/report/html.js';
import { renderMarkdown } from '../src/report/markdown.js';
import { inventsNumber, publishReport } from '../src/report/publish.js';

// Local times, so the expected HH:MM text does not depend on the machine's time zone.
const at = (day: number, h: number, m = 0): Date => new Date(2026, 11, day, h, m);
const iso = (day: number, h: number, m = 0): string => at(day, h, m).toISOString();

const HEADLINE =
  'Good morning. Last night (22:00–05:00, 7.0 h) I fixed 3 SonarQube issues — 1 merged after passing tests and the quality gate, 2 need you, 1 rejected by my own checks.';
const EVIL = '<script>alert(1)</script>';

function ev(ts: string, event: string, extra: Partial<LogEvent> = {}, shift = 's1'): LogEvent {
  return { ts, shift, agent: 'manager', event, ...extra };
}

function fixtureEvents(): LogEvent[] {
  return [
    ev(iso(18, 22, 0), 'shift_started'),
    ev(iso(18, 22, 5), 'heartbeat'),
    ev(iso(18, 22, 10), 'queue_refilled', { agent: 'triage', detail: { size: 4, usedFallback: false } }),
    ev(iso(18, 22, 12), 'tirion_started', { agent: 'fixer', issue: 'A1', detail: { model: 'gpt-4.1' } }),
    ev(iso(18, 22, 20), 'tirion_finished', { agent: 'fixer', issue: 'A1', detail: { status: 'changed' } }),
    ev(iso(18, 22, 30), 'queue_refilled', { agent: 'triage', detail: { size: 2, usedFallback: true } }),
    ev(iso(18, 22, 35), 'tirion_started', { agent: 'fixer', issue: 'A3', detail: { model: 'gpt-4.1' } }),
    ev(iso(18, 22, 36), 'tirion_finished', { agent: 'fixer', issue: 'A3', detail: { status: 'rate_limited' } }),
    ev(iso(18, 22, 40), 'tirion_started', { agent: 'fixer', issue: 'A4', detail: { model: 'qwen2.5-coder:7b' } }),
    ev(iso(18, 22, 50), 'scout_failed', { agent: 'scout', detail: { error: 'Sonar\nunreachable' } }),
    ev(iso(18, 23, 0), 'heartbeat'),
    ev(iso(19, 3, 10), 'heartbeat'),
    ev(iso(19, 3, 13), 'crash_detected'),
    ev(iso(19, 3, 13), 'resumed_from', { issue: 'A2', step: 'fix', detail: { stepIndex: 3, total: 8 } }),
    ev(iso(19, 4, 0), 'tirion_started', { agent: 'fixer', issue: 'Z9', detail: { model: 'other' } }, 'other-shift'),
    ev(iso(19, 5, 0), 'shift_finished'),
  ];
}

function state(overrides: Partial<ShiftState> = {}): ShiftState {
  return {
    id: 's1',
    date: '2026-12-18',
    startedAt: iso(18, 22, 0),
    endsAt: iso(19, 5, 0),
    fixesUsed: 5,
    llmCallsUsed: 7,
    lastHeartbeat: iso(19, 4, 0),
    finished: true,
    crashes: [{ detectedAt: iso(19, 3, 13), lastHeartbeat: iso(19, 3, 10) }],
    sonarBefore: 40,
    ...overrides,
  };
}

describe('report', () => {
  let dir: string;
  let ledger: Ledger;
  let clock: Date;

  const put = (e: Partial<LedgerEntry> & Pick<LedgerEntry, 'key' | 'status'>, when: Date): void => {
    clock = when;
    ledger.upsert({ rule: 'ts:S1', file: `src/${e.key}.ts`, message: 'm', attempts: 1, ...e });
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-report-'));
    clock = at(18, 23);
    ledger = new Ledger(path.join(dir, 'ledger.json'), () => clock);
    put({ key: 'OLD', status: 'merged' }, at(17, 12));
    put({ key: 'A1', status: 'merged', prUrl: 'https://github.com/o/r/pull/11', prNumber: 11 }, at(18, 22, 30));
    put(
      { key: 'A2', status: 'needs_you', reason: 'quality_gate_failed', prUrl: 'https://github.com/o/r/pull/12', prNumber: 12 },
      at(18, 23, 30),
    );
    put({ key: 'A3', status: 'deferred', reason: 'tirion_rate_limited' }, at(18, 22, 36));
    put({ key: 'A4', status: 'rejected', reason: `tests failed ${EVIL}` }, at(19, 1));
    put({ key: 'A5', status: 'no_change' }, at(19, 2));
    put(
      { key: 'A6', status: 'needs_you', reason: 'rule_needs_review', prUrl: 'https://github.com/o/r/pull/13', prNumber: 13 },
      at(19, 4),
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const collect = (events = fixtureEvents(), sonarAfter?: number): ReportData =>
    collectReport(state(), ledger, events, sonarAfter);

  describe('collect', () => {
    it('counts only this shift: ledger window, log events and statuses', () => {
      const d = collect(fixtureEvents(), 31);
      expect(d).toMatchObject({ date: '2026-12-18', shiftId: 's1', hours: 7, sonarBefore: 40, sonarAfter: 31 });
      expect(d.endedAt).toBe(iso(19, 5, 0));
      expect(d.merged.map((e) => e.key)).toEqual(['A1']);
      expect(d.needsYou.map((e) => e.key)).toEqual(['A2', 'A6']);
      expect(d.rejected.map((e) => e.key)).toEqual(['A4']);
      expect(d.noChange.map((e) => e.key)).toEqual(['A5']);
      expect(d.deferred.map((e) => e.key)).toEqual(['A3']);
      expect(d.heartbeats).toBe(3);
      expect(d.llm).toEqual({ calls: 7, fallbacks: 1 });
    });

    it('derives Tirion runs, models, rate limits, resumes and the longest log gap', () => {
      const d = collect();
      expect(d.tirion).toEqual({ runs: 3, byModel: { 'gpt-4.1': 2, 'qwen2.5-coder:7b': 1 }, rateLimits: 1 });
      expect(d.resumes).toEqual([{ at: iso(19, 3, 13), key: 'A2', step: 'fix', stepIndex: 3, total: 8 }]);
      expect(d.longestGapMin).toBe(250);
      expect(d.crashes).toHaveLength(1);
    });

    it('leaves the Sonar counts out when unknown', () => {
      const d = collectReport(state({ sonarBefore: undefined }), ledger, fixtureEvents());
      expect(d).not.toHaveProperty('sonarBefore');
      expect(d).not.toHaveProperty('sonarAfter');
    });

    it('lists every rejected and deferred item, the crash and the other problems', () => {
      const w = collect().wentWrong;
      expect(w).toContain(`A4 (ts:S1 in src/A4.ts) was rejected: tests failed ${EVIL}.`);
      expect(w).toContain('A3 (ts:S1 in src/A3.ts) was deferred: Tirion was rate-limited.');
      expect(w).toContain('Process stopped after 03:10 (last heartbeat), resumed at 03:13.');
      expect(w).toContain('Tirion was rate-limited 1 time; switched to qwen2.5-coder:7b.');
      expect(w).toContain('Triage used its fallback ranking 1 time because the LLM gave no usable answer.');
      expect(w).toContain('Scout failed at 22:50: Sonar unreachable.');
      expect(w).toContain('The log has a gap of 250 minutes (23:00 to 03:10); the machine may have been asleep.');
      expect(w).toContain('A2 (ts:S1 in src/A2.ts) failed the SonarQube quality gate, so it needs you.');
      expect(w).toHaveLength(8);
    });

    it('does not claim a model switch when the log shows no run on another model', () => {
      const events = fixtureEvents().filter((e) => e.issue !== 'A4');
      const w = collect(events).wentWrong;
      expect(w).toContain('Tirion was rate-limited 1 time; the log shows no run on a fallback model afterwards.');
      expect(w.some((l) => l.includes('switched to'))).toBe(false);
    });

    it('reports plain "nothing went wrong" for a quiet shift', () => {
      const quiet = new Ledger(path.join(dir, 'quiet.json'));
      const events = [ev(iso(18, 22, 0), 'shift_started'), ev(iso(18, 22, 5), 'heartbeat'), ev(iso(18, 22, 15), 'shift_finished')];
      const d = collectReport(state({ crashes: [] }), quiet, events);
      expect(d.wentWrong).toEqual(['Nothing went wrong that I could detect.']);
      expect(d.longestGapMin).toBe(10);
    });

    it('falls back to the last heartbeat without any log events', () => {
      const d = collectReport(state({ crashes: [] }), ledger, []);
      expect(d.endedAt).toBe(iso(19, 4, 0));
      expect(d.tirion.runs).toBe(0);
      expect(d.longestGapMin).toBe(0);
    });

    it('readLog skips unreadable lines and returns [] for a missing file', () => {
      const file = path.join(dir, 'log.jsonl');
      fs.writeFileSync(file, `${JSON.stringify(ev(iso(18, 22), 'a'))}\n\nnot json\n{"x":1}\n${JSON.stringify(ev(iso(18, 23), 'b'))}\n{"ts":`);
      expect(readLog(file).map((e) => e.event)).toEqual(['a', 'b']);
      expect(readLog(path.join(dir, 'missing.jsonl'))).toEqual([]);
    });

    it('readLog rethrows errors other than a missing file', () => {
      expect(() => readLog(dir)).toThrow();
    });
  });

  describe('format', () => {
    it('hhmm tolerates a bad timestamp and plainReason explains codes', () => {
      expect(hhmm('nope')).toBe('??:??');
      expect(plainReason('merge_conflict')).toBe('the pull request has a merge conflict');
      expect(plainReason(undefined)).toBe('no reason was recorded');
      expect(plainReason('custom\n  reason')).toBe('custom reason');
    });
  });

  describe('markdown', () => {
    it('starts with the exact headline', () => {
      const md = renderMarkdown(collect());
      expect(md.split('\n')[0]).toBe(`# ${HEADLINE}`);
    });

    it('says "issue" for exactly one fix', () => {
      const d = { ...collect(), needsYou: [] };
      expect(renderMarkdown(d)).toContain('I fixed 1 SonarQube issue — 1 merged');
    });

    it('has every section with links, reasons, crash line, counts and bullets', () => {
      const md = renderMarkdown(collect(fixtureEvents(), 31), 'Custom intro.');
      for (const title of ['Merged', 'Needs you', 'Rejected / no change', 'Deferred', 'Crashes and resumes', 'SonarQube', 'Cost', 'What went wrong']) {
        expect(md).toContain(`## ${title}`);
      }
      expect(md).toContain('Custom intro.');
      expect(md).toContain('- [PR #11](https://github.com/o/r/pull/11) — ts:S1 in src/A1.ts');
      expect(md).toContain('- [PR #12](https://github.com/o/r/pull/12) — ts:S1 in src/A2.ts: the SonarQube quality gate failed.');
      expect(md).toContain('- [PR #13](https://github.com/o/r/pull/13) — ts:S1 in src/A6.ts: fixes for this rule always need a human look.');
      expect(md).toContain('A5: ts:S1 in src/A5.ts — Tirion made no change.');
      expect(md).toContain('A3: ts:S1 in src/A3.ts — Tirion was rate-limited.');
      expect(md).toContain('03:10 process stopped · 03:13 resumed from step 3 of 8 (fix) for A2');
      expect(md).toContain('Open issues: 40 → 31.');
      expect(md).toContain('Tirion ran 3 times (gpt-4.1 ×2, qwen2.5-coder:7b ×1); rate-limited 1 time.');
      expect(md).toContain('LLM calls: 7.');
    });

    it('does not repeat an intro that equals the headline and writes "None." for empty sections', () => {
      const quiet = new Ledger(path.join(dir, 'quiet.json'));
      const d = collectReport(state({ crashes: [], sonarBefore: undefined }), quiet, []);
      const md = renderMarkdown(d, `  ${HEADLINE.replace('7.0', '5.0')}  `);
      expect(md).not.toContain('## SonarQube');
      expect(md).toContain('## Merged\n\nNone.');
      expect(md).toContain('- Nothing went wrong that I could detect.');
    });

    it('handles a half-known Sonar count and a restart with nothing to resume', () => {
      const d = { ...collect(), resumes: [], sonarBefore: undefined, sonarAfter: 12 };
      const md = renderMarkdown(d);
      expect(md).toContain('Open issues after: 12 (the count before is unknown).');
      expect(md).toContain('03:10 process stopped · 03:13 restarted, nothing to resume');
      expect(renderMarkdown({ ...d, sonarAfter: undefined, sonarBefore: 9 })).toContain('Open issues before: 9');
    });
  });

  describe('html', () => {
    it('is self-contained: no http assets, no scripts, dark mode aware', () => {
      const html = renderHtml(collect(fixtureEvents(), 31));
      expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?https?:/i);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<link/i);
      expect(html).not.toContain('@import');
      expect(html).toContain('prefers-color-scheme: dark');
      expect(html).toContain(`<h1>${HEADLINE}</h1>`);
      expect(html).toContain('Open issues: 40 → 31.');
      for (const label of ['merged', 'need you', 'rejected', 'crashes']) expect(html).toContain(`<span>${label}</span>`);
      for (const title of ['What went wrong', 'Merged', 'Needs you', 'Rejected / no change', 'Deferred', 'Crashes and resumes', 'Cost']) {
        expect(html).toContain(`<h2>${title}</h2>`);
      }
      expect(html.indexOf('What went wrong')).toBeLessThan(html.indexOf('<h2>Merged</h2>'));
    });

    it('escapes <script> coming from a reason and from the intro', () => {
      const html = renderHtml(collect(), `intro ${EVIL}`);
      expect(html).not.toContain(EVIL);
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).not.toMatch(/<script/i);
    });

    it('escapeHtml escapes the five special characters', () => {
      expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    });

    it('shows None for empty tables and omits SonarQube when unknown', () => {
      const quiet = new Ledger(path.join(dir, 'quiet.json'));
      const d = collectReport(state({ crashes: [], sonarBefore: undefined }), quiet, []);
      const html = renderHtml(d);
      expect(html).toContain('<p class="none">None.</p>');
      expect(html).not.toContain('<h2>SonarQube</h2>');
    });
  });

  describe('publish', () => {
    const llm = (reply: string | Error): Llm => ({
      complete: () => (reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)),
    });

    it('uses the LLM intro when it only uses numbers from the data', async () => {
      const reply = 'Good morning. I fixed 3 issues and 1 merged. A crash and a rate limit slowed things down.';
      const out = await publishReport(collect(), { llm: llm(reply), reportsDir: path.join(dir, 'reports') });
      expect(out.intro).toBe(reply);
      expect(fs.readFileSync(out.mdPath, 'utf8')).toContain(reply);
      expect(fs.readFileSync(out.htmlPath, 'utf8')).toContain(reply);
    });

    it('sends the data as JSON and an instruction not to add facts', async () => {
      const calls: { system: string; user: string }[] = [];
      const spy: Llm = {
        complete: (system, user) => {
          calls.push({ system, user });
          return Promise.resolve('Good morning.');
        },
      };
      const d = collect();
      await publishReport(d, { llm: spy, reportsDir: path.join(dir, 'reports') });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.user).toBe(JSON.stringify(d));
      expect(calls[0]?.system).toContain('do not add any fact');
      expect(calls[0]?.system).toContain('State failures plainly');
    });

    it('uses the template intro when the LLM throws', async () => {
      const out = await publishReport(collect(), { llm: llm(new Error('down')), reportsDir: path.join(dir, 'reports') });
      expect(out.intro).toBe(HEADLINE);
    });

    it('uses the template intro when the LLM invents a number', async () => {
      const out = await publishReport(collect(), {
        llm: llm('Good morning. I fixed 99 issues overnight.'),
        reportsDir: path.join(dir, 'reports'),
      });
      expect(out.intro).toBe(HEADLINE);
      expect(fs.readFileSync(out.mdPath, 'utf8')).not.toContain('99');
    });

    it('uses the template intro for an empty reply', async () => {
      const out = await publishReport(collect(), { llm: llm('   '), reportsDir: path.join(dir, 'reports') });
      expect(out.intro).toBe(HEADLINE);
    });

    it('inventsNumber accepts counts and data numbers and rejects others', () => {
      const d = collect();
      expect(inventsNumber('2 need you, 1 rejected, 0 other, run took 7.0 h', d)).toBe(false);
      expect(inventsNumber('There were 250 minutes of silence', d)).toBe(false);
      expect(inventsNumber('There were 42 fixes', d)).toBe(true);
    });

    it('writes both files atomically under reports/<date>', async () => {
      const reportsDir = path.join(dir, 'reports');
      const out = await publishReport(collect(), { llm: llm(new Error('x')), reportsDir });
      expect(out.mdPath).toBe(path.join(reportsDir, '2026-12-18.md'));
      expect(out.htmlPath).toBe(path.join(reportsDir, '2026-12-18.html'));
      expect(fs.readFileSync(out.mdPath, 'utf8').startsWith(`# ${HEADLINE}`)).toBe(true);
      expect(fs.readFileSync(out.htmlPath, 'utf8').startsWith('<!doctype html>')).toBe(true);
      expect(fs.readdirSync(reportsDir).sort()).toEqual(['2026-12-18.html', '2026-12-18.md']);
      expect(out.issueUrl).toBeUndefined();
    });

    it('creates the issue with the dated title and the markdown body', async () => {
      const calls: { title: string; body: string }[] = [];
      const out = await publishReport(collect(), {
        llm: llm(new Error('x')),
        reportsDir: path.join(dir, 'reports'),
        writeIssue: (title, body) => {
          calls.push({ title, body });
          return Promise.resolve('https://github.com/o/r/issues/5');
        },
      });
      expect(out.issueUrl).toBe('https://github.com/o/r/issues/5');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.title).toBe('Morning report — 2026-12-18');
      expect(calls[0]?.body).toBe(fs.readFileSync(out.mdPath, 'utf8'));
    });

    it('does not throw when the issue cannot be created', async () => {
      const out = await publishReport(collect(), {
        llm: llm(new Error('x')),
        reportsDir: path.join(dir, 'reports'),
        writeIssue: () => Promise.reject(new Error('gh down')),
      });
      expect(out.issueUrl).toBeUndefined();
      expect(fs.existsSync(out.mdPath)).toBe(true);
    });
  });
});
