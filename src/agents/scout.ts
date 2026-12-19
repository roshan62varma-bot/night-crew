import type { SonarIssue } from '../sonar/client.js';
import type { Ledger } from '../state/ledger.js';

export interface IssueSource {
  openIssues(): Promise<SonarIssue[]>;
}

/** Open issues that are neither done nor in progress in the ledger. */
export async function scout(source: IssueSource, ledger: Ledger): Promise<SonarIssue[]> {
  const issues = await source.openIssues();
  return issues.filter((i) => !ledger.isDone(i.key) && ledger.get(i.key)?.status !== 'in_progress');
}
