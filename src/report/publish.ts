import path from 'node:path';
import { writeTextAtomic } from '../state/atomic.js';
import type { ReportData } from './collect.js';
import { factualIntro } from './format.js';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';

export interface PublishDeps {
  reportsDir: string;
  writeIssue?: (title: string, body: string) => Promise<string>;
}

export interface PublishResult {
  mdPath: string;
  htmlPath: string;
  issueUrl?: string;
  intro: string;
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
  const intro = factualIntro(d);
  const markdown = renderMarkdown(d, intro);
  const mdPath = path.join(deps.reportsDir, `${d.date}.md`);
  const htmlPath = path.join(deps.reportsDir, `${d.date}.html`);
  writeTextAtomic(mdPath, markdown);
  writeTextAtomic(htmlPath, renderHtml(d, intro));
  const issueUrl = await openIssue(d, markdown, deps.writeIssue);
  return issueUrl === undefined ? { mdPath, htmlPath, intro } : { mdPath, htmlPath, issueUrl, intro };
}
