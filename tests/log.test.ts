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
});
