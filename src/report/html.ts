import type { LedgerEntry } from '../state/ledger.js';
import type { ReportData } from './collect.js';
import { crashLines, headline, plainReason, prLabel } from './format.js';
import { modelSummary } from './markdown.js';

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const e = (value: string | number): string => escapeHtml(String(value));

const CSS = `
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --text: #1b1f24; --muted: #5b6570; --line: #d9dee4; --bad: #b42318; --badbg: #fef3f2; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171b; --card: #1d2229; --text: #e6e9ed; --muted: #9aa5b1; --line: #2e3640; --bad: #ff8a80; --badbg: #2b1a1a; } }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 960px; margin: 0 auto; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px 20px; margin-bottom: 16px; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 16px; }
.tile { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px; text-align: center; }
.tile b { display: block; font-size: 2rem; }
.tile span { color: var(--muted); }
.wrong { border-color: var(--bad); background: var(--badbg); }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
h1 { font-size: 1.3rem; margin: 0 0 8px; }
h2 { font-size: 1.1rem; margin: 0 0 8px; }
.none { color: var(--muted); }
.url { color: var(--muted); font-size: 0.85rem; word-break: break-all; }
@media (max-width: 600px) { .tiles { grid-template-columns: repeat(2, 1fr); } }
`;

function prCell(entry: LedgerEntry): string {
  const url = entry.prUrl === undefined ? '' : `<div class="url">${e(entry.prUrl)}</div>`;
  return `${e(prLabel(entry))}${url}`;
}

function table(headers: string[], rows: string[][]): string {
  if (rows.length === 0) return '<p class="none">None.</p>';
  const head = headers.map((h) => `<th>${e(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

function section(title: string, content: string, cls = ''): string {
  return `<section class="card ${cls}"><h2>${e(title)}</h2>${content}</section>`;
}

function list(items: string[]): string {
  if (items.length === 0) return '<p class="none">None.</p>';
  return `<ul>${items.map((i) => `<li>${e(i)}</li>`).join('')}</ul>`;
}

function tile(label: string, value: number): string {
  return `<div class="tile"><b>${e(value)}</b><span>${e(label)}</span></div>`;
}

function sonarText(d: ReportData): string {
  if (d.sonarBefore !== undefined && d.sonarAfter !== undefined) {
    return `Open issues: ${d.sonarBefore} → ${d.sonarAfter}.`;
  }
  if (d.sonarBefore !== undefined) return `Open issues before: ${d.sonarBefore} (the count afterwards is unknown).`;
  if (d.sonarAfter !== undefined) return `Open issues after: ${d.sonarAfter} (the count before is unknown).`;
  return '';
}

function detailSections(d: ReportData): string[] {
  const where = (x: LedgerEntry): string[] => [e(x.rule), e(x.file)];
  const outcomes = [
    ...d.rejected.map((x) => [e(x.key), ...where(x), 'rejected', e(plainReason(x.reason))]),
    ...d.noChange.map((x) => [e(x.key), ...where(x), 'no change', 'Tirion made no change.']),
  ];
  return [
    section('Merged', table(['PR', 'Rule', 'File'], d.merged.map((x) => [prCell(x), ...where(x)]))),
    section(
      'Needs you',
      table(['PR', 'Rule', 'File', 'Why'], d.needsYou.map((x) => [prCell(x), ...where(x), e(plainReason(x.reason))])),
    ),
    section('Rejected / no change', table(['Issue', 'Rule', 'File', 'Outcome', 'Why'], outcomes)),
    section(
      'Deferred',
      table(['Issue', 'Rule', 'File', 'Why'], d.deferred.map((x) => [e(x.key), ...where(x), e(plainReason(x.reason))])),
    ),
    section('Crashes and resumes', list(crashLines(d))),
  ];
}

function costSection(d: ReportData): string {
  const runs = `Tirion ran ${d.tirion.runs} time(s) (${modelSummary(d.tirion.byModel)}); rate-limited ${d.tirion.rateLimits} time(s).`;
  return section('Cost', list([runs, `LLM calls: ${d.llm.calls}.`]));
}

/** One self-contained page: inline CSS, no scripts, no external assets and no links out. */
export function renderHtml(d: ReportData, intro?: string): string {
  const head = headline(d);
  const extra = intro !== undefined && intro.trim() !== '' && intro.trim() !== head ? `<p>${e(intro.trim())}</p>` : '';
  const sonar = sonarText(d);
  const crashes = d.crashes.length;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(`Morning report — ${d.date}`)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<section class="card"><h1>${e(head)}</h1>${extra}</section>
<div class="tiles">${tile('merged', d.merged.length)}${tile('need you', d.needsYou.length)}${tile('rejected', d.rejected.length)}${tile('crashes', crashes)}</div>
${section('What went wrong', list(d.wentWrong), 'wrong')}
${detailSections(d).join('\n')}
${sonar === '' ? '' : section('SonarQube', `<p>${e(sonar)}</p>`)}
${costSection(d)}
</main>
</body>
</html>
`;
}
