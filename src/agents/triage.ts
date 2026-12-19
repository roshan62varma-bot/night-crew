import type { Llm } from '../llm.js';
import { LlmUnavailableError } from '../llm.js';
import type { SonarIssue } from '../sonar/client.js';
import { AUTO_MERGE_ALLOW, TRIAGE_ALLOW } from './rules.js';

export interface TriagedIssue extends SonarIssue {
  intent: string;
  autoMergeEligible: boolean;
  rank: number;
}

export interface SafetyOptions {
  fixPaths: string[];
  forbidden: string[];
  maxFileLines: number;
  lineCount: (file: string) => number | undefined;
  perFileLimit: number;
}

export const DEFAULT_FORBIDDEN: readonly string[] = [
  '.env',
  '.github/',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '__tests__/',
  '.test.',
  '.spec.',
];

const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];

const TRIAGE_SYSTEM =
  'You are the triage agent of a night crew that fixes SonarQube issues. Reply with JSON only.';

const TRIAGE_INSTRUCTION =
  'Return a JSON array [{"key": string, "intent": string}] in the order you would fix them. ' +
  '"intent" is one short sentence describing the exact code change.';

const toSlash = (p: string): string => p.replaceAll('\\', '/');

const rulePriority = (rule: string): number => TRIAGE_ALLOW.get(rule) ?? Number.MAX_SAFE_INTEGER;

function severityRank(severity: string): number {
  const idx = SEVERITY_ORDER.indexOf(severity);
  return idx === -1 ? SEVERITY_ORDER.length : idx;
}

function compareIssues(a: SonarIssue, b: SonarIssue): number {
  return (
    rulePriority(a.rule) - rulePriority(b.rule) ||
    severityRank(a.severity) - severityRank(b.severity) ||
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0)
  );
}

function dropReason(issue: SonarIssue, opts: SafetyOptions): string | undefined {
  const file = toSlash(issue.file);
  if (!TRIAGE_ALLOW.has(issue.rule)) return 'rule_not_allowed';
  if (issue.type === 'VULNERABILITY') return 'vulnerability';
  if (!opts.fixPaths.some((p) => file.startsWith(toSlash(p)))) return 'outside_fix_paths';
  if (opts.forbidden.some((f) => file.includes(toSlash(f)))) return 'forbidden_path';
  const lines = opts.lineCount(issue.file);
  if (lines !== undefined && lines > opts.maxFileLines) return 'file_too_large';
  return undefined;
}

export function safetyFilter(
  issues: SonarIssue[],
  opts: SafetyOptions,
): { kept: SonarIssue[]; dropped: { key: string; reason: string }[] } {
  const kept: SonarIssue[] = [];
  const dropped: { key: string; reason: string }[] = [];
  const perFile = new Map<string, number>();
  for (const issue of [...issues].sort(compareIssues)) {
    const reason = dropReason(issue, opts);
    if (reason) {
      dropped.push({ key: issue.key, reason });
      continue;
    }
    const file = toSlash(issue.file);
    const count = perFile.get(file) ?? 0;
    if (count >= opts.perFileLimit) {
      dropped.push({ key: issue.key, reason: 'per_file_limit' });
      continue;
    }
    perFile.set(file, count + 1);
    kept.push(issue);
  }
  return { kept, dropped };
}

function parseFirstArray(text: string): unknown[] | undefined {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  for (let from = start; from !== -1 && from < end; from = text.indexOf('[', from + 1)) {
    for (let to = end; to > from; to = text.lastIndexOf(']', to - 1)) {
      try {
        const parsed: unknown = JSON.parse(text.slice(from, to + 1));
        return Array.isArray(parsed) ? parsed : undefined;
      } catch {
        // try a shorter slice
      }
    }
  }
  return undefined;
}

function readSuggestions(items: unknown[]): { key: string; intent: string }[] {
  const out: { key: string; intent: string }[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const { key, intent } = item as { key?: unknown; intent?: unknown };
    if (typeof key !== 'string') continue;
    out.push({ key, intent: typeof intent === 'string' ? intent.trim() : '' });
  }
  return out;
}

function applySuggestions(
  sorted: SonarIssue[],
  suggestions: { key: string; intent: string }[],
): { issue: SonarIssue; intent: string }[] {
  const byKey = new Map(sorted.map((i) => [i.key, i]));
  const seen = new Set<string>();
  const result: { issue: SonarIssue; intent: string }[] = [];
  for (const s of suggestions) {
    const issue = byKey.get(s.key);
    if (!issue || seen.has(s.key)) continue;
    seen.add(s.key);
    result.push({ issue, intent: s.intent || `Fix: ${issue.message}` });
  }
  for (const issue of sorted) {
    if (!seen.has(issue.key)) result.push({ issue, intent: `Fix: ${issue.message}` });
  }
  return result;
}

async function askLlm(candidates: SonarIssue[], llm: Llm): Promise<{ key: string; intent: string }[] | undefined> {
  const payload = candidates.map(({ key, rule, file, line, message }) => ({ key, rule, file, line, message }));
  const user = `${JSON.stringify(payload)}\n\n${TRIAGE_INSTRUCTION}`;
  try {
    const reply = await llm.complete(TRIAGE_SYSTEM, user);
    const items = parseFirstArray(reply);
    return items ? readSuggestions(items) : undefined;
  } catch (e) {
    if (e instanceof LlmUnavailableError) return undefined;
    throw e;
  }
}

export async function triage(
  issues: SonarIssue[],
  llm: Llm,
  max: number,
): Promise<{ issues: TriagedIssue[]; usedFallback: boolean }> {
  const sorted = [...issues].sort(compareIssues);
  const suggestions = sorted.length > 0 ? await askLlm(sorted.slice(0, max * 2), llm) : undefined;
  const usedFallback = sorted.length > 0 && suggestions === undefined;
  const ordered = applySuggestions(sorted, suggestions ?? []);
  const result = ordered.slice(0, max).map(({ issue, intent }, index) => ({
    ...issue,
    intent,
    autoMergeEligible: AUTO_MERGE_ALLOW.has(issue.rule),
    rank: index + 1,
  }));
  return { issues: result, usedFallback };
}
