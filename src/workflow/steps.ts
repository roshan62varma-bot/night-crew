export const ISSUE_STEPS = [
  'claim',
  'prepare_worktree',
  'fix',
  'verify_local',
  'push_pr',
  'await_gate',
  'decide',
  'record',
] as const;
export type StepName = (typeof ISSUE_STEPS)[number];
