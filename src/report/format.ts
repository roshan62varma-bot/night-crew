import type { LedgerEntry } from '../state/ledger.js';
import type { ReportData } from './collect.js';

const MIN_DIGITS = 2;

function pad(n: number): string {
  return String(n).padStart(MIN_DIGITS, '0');
}

/** Local HH:MM of an ISO timestamp. */
export function hhmm(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '??:??';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const PLAIN_REASONS: Readonly<Record<string, string>> = {
  quality_gate_failed: 'the SonarQube quality gate failed',
  gate_timeout: 'the quality gate had not answered when I stopped waiting',
  rule_needs_review: 'fixes for this rule always need a human look',
  tests_flaky: 'the tests failed once and passed when run again',
  merge_conflict: 'the pull request has a merge conflict',
  interrupted_before_checkpoint: 'the process stopped before the fix got going',
  tirion_rate_limited: 'Tirion was rate-limited',
  tirion_failed: 'Tirion failed',
  tirion_timed_out: 'Tirion ran out of time',
};

/** Collapses whitespace so a reason (or an error message) fits on one line. */
export function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim();
}

export function plainReason(reason: string | undefined): string {
  if (reason === undefined || reason.trim() === '') return 'no reason was recorded';
  return PLAIN_REASONS[reason] ?? oneLine(reason);
}

export function prLabel(e: LedgerEntry): string {
  return e.prNumber === undefined ? e.key : `PR #${e.prNumber}`;
}

export function issueWord(n: number): string {
  return n === 1 ? 'issue' : 'issues';
}

export function fixedCount(d: ReportData): number {
  return d.merged.length + d.needsYou.length;
}

/** The one-sentence summary. */
export function headline(d: ReportData): string {
  const fixed = fixedCount(d);
  const fixedText = fixed === 0 ? 'no SonarQube issues' : `${fixed} SonarQube ${issueWord(fixed)}`;
  const needs = d.needsYou.length === 1 ? 'needs' : 'need';
  return (
    `Good morning. Last night (${hhmm(d.startedAt)}–${hhmm(d.endedAt)}, ${d.hours.toFixed(1)} h) ` +
    `I fixed ${fixedText} — ${d.merged.length} merged after passing tests and the quality gate, ` +
    `${d.needsYou.length} ${needs} you, ${d.rejected.length} rejected by my own checks.`
  );
}

function times(n: number): string {
  return n === 1 ? '1 time' : `${n} times`;
}

/** True when every crash has at least one resume logged between it and the next crash. */
function allCrashesResumed(d: Pick<ReportData, 'crashes' | 'resumes'>): boolean {
  return d.crashes.every((crash, i) => {
    const from = Date.parse(crash.detectedAt);
    const next = d.crashes[i + 1];
    const to = next ? Date.parse(next.detectedAt) : Number.POSITIVE_INFINITY;
    return d.resumes.some((r) => {
      const at = Date.parse(r.at);
      return at >= from && at < to;
    });
  });
}

function crashSentence(d: ReportData): string | undefined {
  if (d.crashes.length === 0) return undefined;
  const stopped = `The process stopped ${times(d.crashes.length)}`;
  return allCrashesResumed(d) ? `${stopped} and resumed where it left off.` : `${stopped}.`;
}

function sonarSentence(d: ReportData): string | undefined {
  if (d.sonarBefore === undefined || d.sonarAfter === undefined) return undefined;
  return `SonarQube open issues went from ${d.sonarBefore} to ${d.sonarAfter}.`;
}

function needsYouSentence(d: ReportData): string | undefined {
  const n = d.needsYou.length;
  if (n === 0) return undefined;
  return n === 1 ? '1 pull request needs a human.' : `${n} pull requests need a human.`;
}

function failedSentence(d: ReportData): string | undefined {
  const n = d.rejected.length + d.deferred.length;
  if (n === 0) return undefined;
  const attempts = n === 1 ? '1 attempt did' : `${n} attempts did`;
  return `${attempts} not work out; the reasons are under What went wrong.`;
}

/** Plain sentences built only from the report data: no adjectives, no praise. '' when none apply. */
export function factualIntro(d: ReportData): string {
  return [sonarSentence(d), crashSentence(d), needsYouSentence(d), failedSentence(d)]
    .filter((s): s is string => s !== undefined)
    .join(' ');
}

function stepText(r: ReportData['resumes'][number]): string {
  const position = r.stepIndex !== undefined && r.total !== undefined ? `step ${r.stepIndex} of ${r.total} ` : '';
  return `${hhmm(r.at)} resumed from ${position}(${r.step}) for ${r.key}`;
}

/** One line per crash: when it stopped, when it came back and which issues were resumed. */
export function crashLines(d: Pick<ReportData, 'crashes' | 'resumes'>): string[] {
  return d.crashes.map((crash, i) => {
    const from = Date.parse(crash.detectedAt);
    const next = d.crashes[i + 1];
    const to = next ? Date.parse(next.detectedAt) : Number.POSITIVE_INFINITY;
    const resumed = d.resumes.filter((r) => {
      const at = Date.parse(r.at);
      return at >= from && at < to;
    });
    const parts = [`${hhmm(crash.lastHeartbeat)} process stopped`];
    if (resumed.length === 0) parts.push(`${hhmm(crash.detectedAt)} restarted, nothing to resume`);
    else parts.push(...resumed.map(stepText));
    return parts.join(' · ');
  });
}
