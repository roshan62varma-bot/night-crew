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

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Local `YYYY-MM-DD HH:MM:SS`. */
function localStamp(d: Date): string {
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Offset of the local zone from UTC, like `UTC+05:30`. */
function utcOffsetLabel(d: Date): string {
  const minutes = -d.getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `UTC${minutes < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatLine(e: LogEvent): string {
  let line = `- ${localStamp(new Date(e.ts))}`;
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
  if (!fs.existsSync(mdFile)) {
    fs.appendFileSync(mdFile, `Times are local (${utcOffsetLabel(now())}). log.jsonl has UTC.\n`);
  }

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
        ...(issue === '' ? {} : { issue }),
        detail: { from, to, ...detail },
      });
    },
  };
}
