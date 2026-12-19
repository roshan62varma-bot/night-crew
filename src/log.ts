import fs from 'node:fs';
import path from 'node:path';

export type AgentName = 'scout' | 'triage' | 'fixer' | 'verifier' | 'manager';
export interface LogEvent {
  ts: string;
  shift: string;
  agent: AgentName;
  event: string;
  issue?: string;
  step?: string;
  detail?: Record<string, unknown>;
}
export interface Logger {
  log(e: Omit<LogEvent, 'ts' | 'shift'>): void;
  handoff(from: AgentName, to: AgentName, issue: string, detail?: Record<string, unknown>): void;
  readonly dir: string;
}

function formatValue(v: unknown): string {
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

function formatLine(e: LogEvent): string {
  const d = new Date(e.ts);
  let line = ` - ${d.toISOString().slice(11, 19)}`;
  line += ` **${e.agent ?? ''}** ${e.event}`;
  if (e.issue) line += ` · ${e.issue}`;
  if (e.step) line += ` · ${e.step}`;
  if (e.detail && Object.keys(e.detail).length > 0) {
    const detailStr = Object.entries(e.detail)
      .map(([k, v]) => `${k}=${formatValue(v)}`)
      .join(', ');
    line += ` — ${detailStr}`;
  }
  return line;
}

export function createLogger({ runsDir, shiftId, shiftDate, now = () => new Date(), echo }:
  { runsDir: string; shiftId: string; shiftDate: string; now?: () => Date; echo?: (line: string) => void }): Logger {
  const realEcho: (line: string) => void = echo ?? console.log;
  const dir = path.join(runsDir, shiftDate);
  fs.mkdirSync(dir, { recursive: true });
  const jsonFile = path.join(dir, 'log.jsonl');
  const mdFile = path.join(dir, 'log.md');

  return {
    get dir() { return dir; },
    log(e) {
      const event: LogEvent = {
        ...e,
        ts: now().toISOString(),
        shift: shiftId,
      };
      fs.appendFileSync(jsonFile, JSON.stringify(event) + '\n');
      const line = formatLine(event);
      fs.appendFileSync(mdFile, line + '\n');
      realEcho(line);
    },
    handoff(from, to, issue, detail) {
      this.log({
        agent: from,
        event: 'handoff',
        issue,
        detail: { from, to, ...detail },
      });
    },
  };
}
