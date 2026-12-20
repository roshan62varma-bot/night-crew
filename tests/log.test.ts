import { describe, it, expect, vi } from 'vitest';
import { createLogger, AgentName } from '../src/log.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('log', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nc-test-'));
  const agent: AgentName = 'scout';
  const shift = 'shift1';
  const date = '2026-12-20';
  const runsDir = () => tmp();
  const now = () => new Date('2026-12-21T01:00:00Z');

  it('writes one JSON and one MD line per log, to the correct dir', () => {
    const dir = runsDir();
    const echo = vi.fn();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo });
    logger.log({ agent, event: 'foo' });
    const logDir = path.join(dir, date);
    expect(fs.existsSync(logDir)).toBe(true);
    const jsonData = fs.readFileSync(path.join(logDir, 'log.jsonl'), 'utf8').trim().split('\n');
    expect(jsonData.length).toBe(1);
    const line = JSON.parse(jsonData[0]!) as { agent: string, event: string, ts: string, shift: string };
    expect(String(line.agent)).toBe(agent);
    expect(line.event).toBe('foo');
    expect(line.ts).toBe('2026-12-21T01:00:00.000Z');
    expect(line.shift).toBe(shift);
    const md = fs.readFileSync(path.join(logDir, 'log.md'), 'utf8');
    expect(md).toMatch('**scout** foo');
    const lines = md.trim().split('\n');
    expect(lines[0]).toMatch(/^Times are local \(UTC[+-]\d{2}:\d{2}\)\. log\.jsonl has UTC\.$/);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \*\*scout\*\* foo$/);
    expect(echo).toHaveBeenCalled();
  });

  it('does not use now for shiftDate dir, only for timestamp', () => {
    const dir = runsDir();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now });
    logger.log({ agent, event: 'event' });
    expect(fs.existsSync(path.join(dir, date))).toBe(true);
    expect(fs.existsSync(path.join(dir, '2026-12-21'))).toBe(false);
  });

  it('handoff writes expected data', () => {
    const dir = runsDir();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now });
    logger.handoff('fixer', 'verifier', 'ISSUE1', { step: 'done' });
    const jsonData = fs.readFileSync(path.join(dir, date, 'log.jsonl'), 'utf8').trim().split('\n');
    const last = JSON.parse(jsonData.pop()!) as import('../src/log.js').LogEvent;
    expect(last.event).toBe('handoff');
    expect(last.detail!.from).toBe('fixer');
    expect(last.detail!.to).toBe('verifier');
    expect(last.issue).toBe('ISSUE1');
    expect(last.detail!.step).toBe('done');
  });

  it('writes the time-zone note once, when log.md is created', () => {
    const dir = runsDir();
    createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo: vi.fn() }).log({ agent, event: 'a' });
    createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo: vi.fn() }).log({ agent, event: 'b' });
    const md = fs.readFileSync(path.join(dir, date, 'log.md'), 'utf8');
    expect(md.match(/Times are local/g)).toHaveLength(1);
  });

  it('handoff with an empty issue logs no issue field', () => {
    const dir = runsDir();
    const echo = vi.fn();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo });
    logger.handoff('scout', 'triage', '');
    const last = JSON.parse(fs.readFileSync(path.join(dir, date, 'log.jsonl'), 'utf8').trim()) as Record<string, unknown>;
    expect(last).not.toHaveProperty('issue');
    expect(echo.mock.calls[0]![0]).not.toContain(' · ');
  });

  it('prints object and array detail as JSON, not [object Object]', () => {
    const echo = vi.fn();
    const logger = createLogger({ runsDir: runsDir(), shiftId: shift, shiftDate: date, now, echo });
    logger.log({
      agent,
      event: 'e',
      issue: 'I1',
      step: 's1',
      detail: { obj: { a: 1 }, arr: [1, 2], s: 'str', n: 3, nil: null },
    });
    const line = echo.mock.calls[0]![0] as string;
    expect(line).toContain('obj={"a":1}');
    expect(line).toContain('arr=[1,2]');
    expect(line).toContain('s=str');
    expect(line).toContain('n=3');
    expect(line).toContain('nil=null');
    expect(line).toContain('· I1 · s1');
    expect(line).not.toContain('[object Object]');
  });

  it('leaves undefined detail fields out of the md line', () => {
    const dir = runsDir();
    const echo = vi.fn();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo });
    logger.log({ agent, event: 'e', detail: { status: 'merged', reason: undefined, pr: undefined } });
    logger.log({ agent, event: 'sparse', detail: { reason: undefined } });
    const first = echo.mock.calls[0]![0] as string;
    expect(first).toContain('status=merged');
    expect(first).not.toContain('undefined');
    const second = echo.mock.calls[1]![0] as string;
    expect(second).not.toContain('undefined');
    expect(second).not.toContain(' — ');
    const md = fs.readFileSync(path.join(dir, date, 'log.md'), 'utf8');
    expect(md).not.toContain('undefined');
  });

  it('merges handoff detail with from/to', () => {
    const echo = vi.fn();
    const logger = createLogger({ runsDir: runsDir(), shiftId: shift, shiftDate: date, now, echo });
    logger.handoff('scout', 'triage', 'I2', { extra: { k: 'v' } });
    const line = echo.mock.calls[0]![0] as string;
    expect(line).toContain('from=scout');
    expect(line).toContain('to=triage');
    expect(line).toContain('extra={"k":"v"}');
  });

  it('handoff works without detail', () => {
    const echo = vi.fn();
    const logger = createLogger({ runsDir: runsDir(), shiftId: shift, shiftDate: date, now, echo });
    logger.handoff('scout', 'triage', 'I3');
    expect(echo.mock.calls[0]![0]).toContain('from=scout, to=triage');
  });

  it('exposes dir and does not call console.log when echo is injected', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const dir = runsDir();
    const echo = vi.fn();
    const logger = createLogger({ runsDir: dir, shiftId: shift, shiftDate: date, now, echo });
    logger.log({ agent, event: 'quiet' });
    expect(logger.dir).toBe(path.join(dir, date));
    expect(echo).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('defaults echo to console.log', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const logger = createLogger({ runsDir: runsDir(), shiftId: shift, shiftDate: date, now });
    logger.log({ agent, event: 'loud' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
