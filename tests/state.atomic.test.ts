import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic, readJson, appendJsonLine } from '../src/state/atomic.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nc-atomic-'));

describe('atomic', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips JSON and creates parent dirs', () => {
    const file = path.join(tmp(), 'a', 'b', 'data.json');
    writeJsonAtomic(file, { a: 1, b: [2] });
    expect(readJson(file, null)).toEqual({ a: 1, b: [2] });
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}\n');
  });

  it('leaves no .tmp file after a write', () => {
    const file = path.join(tmp(), 'data.json');
    writeJsonAtomic(file, { ok: true });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it('returns the fallback for a missing file', () => {
    expect(readJson(path.join(tmp(), 'nope.json'), { x: 1 })).toEqual({ x: 1 });
  });

  it('throws naming the path on invalid JSON', () => {
    const file = path.join(tmp(), 'bad.json');
    fs.writeFileSync(file, '{not json');
    expect(() => readJson(file, {})).toThrow(file);
  });

  it('rethrows non-ENOENT read errors', () => {
    const dir = tmp();
    expect(() => readJson(dir, {})).toThrow();
  });

  it('keeps the old content and cleans up when rename fails', () => {
    const file = path.join(tmp(), 'data.json');
    writeJsonAtomic(file, { v: 1 });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename boom');
    });
    expect(() => writeJsonAtomic(file, { v: 2 })).toThrow('rename boom');
    vi.restoreAllMocks();
    expect(readJson(file, null)).toEqual({ v: 1 });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it('appends one JSON line per call', () => {
    const file = path.join(tmp(), 'sub', 'log.jsonl');
    appendJsonLine(file, { n: 1 });
    appendJsonLine(file, { n: 2 });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ n: 1 }, { n: 2 }]);
  });
});
