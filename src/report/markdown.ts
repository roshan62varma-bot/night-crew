import type { LedgerEntry } from '../state/ledger.js';
import type { ReportData } from './collect.js';
import { crashLines, headline, oneLine, plainReason, prLabel } from './format.js';

const NONE = 'None.';

function where(e: LedgerEntry): string {
  return `${e.rule} in ${e.file}`;
}

function prLink(e: LedgerEntry): string {
  return e.prUrl === undefined ? prLabel(e) : `[${prLabel(e)}](${e.prUrl})`;
}

function section(title: string, lines: string[]): string {
  return [`## ${title}`, '', ...(lines.length > 0 ? lines : [NONE]), ''].join('\n');
}

function bullets(items: string[]): string[] {
  return items.map((i) => `- ${i}`);
}

function rejectedLines(d: ReportData): string[] {
  return [
    ...d.rejected.map((e) => `${e.key}: ${where(e)} — rejected: ${plainReason(e.reason)}.`),
    ...d.noChange.map((e) => `${e.key}: ${where(e)} — Tirion made no change.`),
  ];
}

function sonarLines(d: ReportData): string[] {
  if (d.sonarBefore !== undefined && d.sonarAfter !== undefined) {
    return [`Open issues: ${d.sonarBefore} → ${d.sonarAfter}.`];
  }
  if (d.sonarBefore !== undefined) return [`Open issues before: ${d.sonarBefore} (the count afterwards is unknown).`];
  if (d.sonarAfter !== undefined) return [`Open issues after: ${d.sonarAfter} (the count before is unknown).`];
  return [];
}

export function modelSummary(byModel: Record<string, number>): string {
  const parts = Object.entries(byModel).map(([model, runs]) => `${model} ×${runs}`);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

function costLines(d: ReportData): string[] {
  return [
    `Tirion ran ${d.tirion.runs} time${d.tirion.runs === 1 ? '' : 's'} (${modelSummary(d.tirion.byModel)}); rate-limited ${d.tirion.rateLimits} time${d.tirion.rateLimits === 1 ? '' : 's'}.`,
    `LLM calls: ${d.llm.calls}.`,
  ];
}

export function renderMarkdown(d: ReportData, intro?: string): string {
  const head = headline(d);
  const parts = [`# ${head}`, ''];
  if (intro !== undefined && intro.trim() !== '' && intro.trim() !== head) parts.push(intro.trim(), '');
  parts.push(
    section('Merged', bullets(d.merged.map((e) => `${prLink(e)} — ${where(e)}`))),
    section('Needs you', bullets(d.needsYou.map((e) => `${prLink(e)} — ${where(e)}: ${plainReason(e.reason)}.`))),
    section('Rejected / no change', bullets(rejectedLines(d))),
    section('Deferred', bullets(d.deferred.map((e) => `${e.key}: ${where(e)} — ${plainReason(e.reason)}.`))),
    section('Crashes and resumes', bullets(crashLines(d))),
  );
  const sonar = sonarLines(d);
  if (sonar.length > 0) parts.push(section('SonarQube', sonar));
  parts.push(section('Cost', costLines(d)), section('What went wrong', bullets(d.wentWrong.map(oneLine))));
  return `${parts.join('\n').trimEnd()}\n`;
}
