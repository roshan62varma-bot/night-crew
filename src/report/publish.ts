import path from 'node:path';
import type { Llm } from '../llm.js';
import { writeTextAtomic } from '../state/atomic.js';
import type { ReportData } from './collect.js';
import { fixedCount, headline } from './format.js';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';

export interface PublishDeps {
  llm: Llm;
  reportsDir: string;
  writeIssue?: (title: string, body: string) => Promise<string>;
}

export interface PublishResult {
  mdPath: string;
  htmlPath: string;
  issueUrl?: string;
  intro: string;
}

const INTRO_SYSTEM =
  'You write the opening of a morning report for a developer. Reply with exactly three plain sentences that start with "Good morning". ' +
  'State failures plainly. Use only the facts and numbers in the JSON you are given; do not add any fact or number of your own.';

const digitRuns = (text: string): string[] => (text.match(/\d+/g) ?? []).map((n) => String(Number.parseInt(n, 10)));

/** Every number the model may mention: those in the data, the list sizes and the headline figures. */
export function allowedNumbers(d: ReportData): Set<string> {
  const counts = [
    d.merged.length,
    d.needsYou.length,
    d.rejected.length,
    d.noChange.length,
    d.deferred.length,
    d.crashes.length,
    d.resumes.length,
    d.wentWrong.length,
    fixedCount(d),
  ];
  return new Set([...digitRuns(JSON.stringify(d)), ...digitRuns(counts.join(' ')), ...digitRuns(d.hours.toFixed(1)), '0']);
}

/** True when the text mentions a number that is not in the data. */
export function inventsNumber(text: string, d: ReportData): boolean {
  const allowed = allowedNumbers(d);
  return digitRuns(text).some((n) => !allowed.has(n));
}

export async function chooseIntro(d: ReportData, llm: Llm): Promise<string> {
  const template = headline(d);
  try {
    const reply = (await llm.complete(INTRO_SYSTEM, JSON.stringify(d))).trim();
    if (reply === '' || inventsNumber(reply, d)) return template;
    return reply;
  } catch {
    return template;
  }
}

async function openIssue(
  d: ReportData,
  markdown: string,
  writeIssue: PublishDeps['writeIssue'],
): Promise<string | undefined> {
  if (!writeIssue) return undefined;
  try {
    return await writeIssue(`Morning report — ${d.date}`, markdown);
  } catch {
    // the caller's writeIssue logs the failure; the report itself is already on disk
    return undefined;
  }
}

export async function publishReport(d: ReportData, deps: PublishDeps): Promise<PublishResult> {
  const intro = await chooseIntro(d, deps.llm);
  const markdown = renderMarkdown(d, intro);
  const mdPath = path.join(deps.reportsDir, `${d.date}.md`);
  const htmlPath = path.join(deps.reportsDir, `${d.date}.html`);
  writeTextAtomic(mdPath, markdown);
  writeTextAtomic(htmlPath, renderHtml(d, intro));
  const issueUrl = await openIssue(d, markdown, deps.writeIssue);
  return issueUrl === undefined ? { mdPath, htmlPath, intro } : { mdPath, htmlPath, issueUrl, intro };
}
