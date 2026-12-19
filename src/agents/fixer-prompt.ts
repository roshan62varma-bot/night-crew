import type { TriagedIssue } from './triage.js';

export function renderFixPrompt(issue: TriagedIssue): string {
  const location = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
  return [
    `# Fix SonarQube issue ${issue.key}`,
    '',
    `- Rule: ${issue.rule}`,
    `- Severity: ${issue.severity}`,
    `- Message: ${issue.message}`,
    `- Location: ${location}`,
    `File: \`${issue.file}\``,
    `- Intent: ${issue.intent}`,
    '',
    '## Rules',
    '',
    `- Fix only this issue, in \`${issue.file}\` only. Keep behaviour identical. Make the smallest change that resolves the issue.`,
    '- Do not touch tests, configs, lockfiles, package.json or any other file.',
    '- Do not run installs, builds, git commands or network commands. Do not commit.',
    '- If the issue cannot be fixed safely, change nothing and explain why in one sentence.',
    '',
  ].join('\n');
}
