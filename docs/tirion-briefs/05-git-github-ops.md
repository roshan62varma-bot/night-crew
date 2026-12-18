# Brief 05 — idempotent git and GitHub operations

Read `AGENTS.md`. Tests first, then implement. Run checks with `npm.cmd`.

## 1. `src/ops/exec.ts`
```ts
export interface ExecResult { code: number; stdout: string; stderr: string; timedOut: boolean }
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>
export const realExec: Exec            // child_process.spawn with shell: false, windowsHide: true; collects output; never rejects for a non-zero exit (code returned); kills the process tree on timeout (on win32 run `taskkill /F /T /PID <pid>`), timedOut: true, code -1
export function shellExec(command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<ExecResult>  // runs a command STRING through the platform shell (cmd.exe /d /s /c on win32, /bin/sh -c elsewhere); same result shape
export class ExecError extends Error { constructor(message: string, readonly result: ExecResult) }
export async function mustExec(exec: Exec, cmd: string, args: string[], opts?: Parameters<Exec>[2]): Promise<ExecResult>  // throws ExecError (message = cmd + args + last 500 chars of stderr) when code !== 0
```

## 2. `src/ops/git.ts`
```ts
export function branchFor(issueKey: string): string        // 'nightcrew/' + key with every char outside [A-Za-z0-9._-] replaced by '-'
export function commitTag(issueKey: string): string        // `[nightcrew ${issueKey}]`
export async function prepareWorktree(exec: Exec, o: { repoDir: string; workDir: string; key: string; base: string; nodeModulesFrom?: string }): Promise<string>
export async function findNightcrewCommit(exec: Exec, worktree: string, key: string, base: string): Promise<string | undefined>
export async function commitAll(exec: Exec, worktree: string, message: string): Promise<string | undefined>
export async function diffStats(exec: Exec, worktree: string, base: string): Promise<{ files: string[]; changedLines: number }>
export async function changedFiles(exec: Exec, worktree: string): Promise<string[]>   // `git status --porcelain` paths (uncommitted)
export async function removeWorktree(exec: Exec, repoDir: string, worktree: string): Promise<void>
export async function pushBranch(exec: Exec, worktree: string, branch: string): Promise<void>
```
- `prepareWorktree`: worktree path = `join(workDir, sanitizedKey)`. Steps: `git -C repoDir fetch origin base`; if the path exists → `git -C repoDir worktree remove --force <path>` (ignore failure) and `rmSync(path, {recursive, force})`; `git -C repoDir worktree prune`; `git -C repoDir worktree add -B <branch> <path> origin/<base>`. If `nodeModulesFrom` is given and `<path>/node_modules` is missing, create a directory junction (`fs.symlinkSync(nodeModulesFrom, target, 'junction')`). Add `.nightcrew-task.md` and `node_modules` to `<path>/.git` exclude: resolve the real exclude file with `git -C <path> rev-parse --git-path info/exclude` and append the lines if absent. Returns the path. Re-running it for the same key must succeed (stale worktree replaced).
- `findNightcrewCommit`: `git -C wt log --format=%H --fixed-strings --grep <commitTag(key)> origin/<base>..HEAD` → first SHA or undefined.
- `commitAll`: `git add -A`; if `git diff --cached --quiet` exits 0 → undefined; else `git -c user.name="Night Crew" -c user.email="night-crew@users.noreply.github.com" commit -m <message>` and return `git rev-parse HEAD`.
- `diffStats`: `git diff --numstat origin/<base>...HEAD`; sum added+deleted (binary `-` counts 0); files list.
- `removeWorktree`: `git worktree remove --force`, then rmSync, then `worktree prune`; never throws.
- `pushBranch`: `git -C wt push --force-with-lease -u origin <branch>` (only our own `nightcrew/*` branch is ever pushed; never main).

## 3. `src/ops/github.ts` (uses the `gh` CLI through `Exec`)
```ts
export interface PrRef { number: number; url: string; created: boolean }
export async function ensurePr(exec: Exec, o: { repo: string; branch: string; base: string; title: string; body: string }): Promise<PrRef>
export async function prState(exec: Exec, repo: string, pr: number): Promise<{ merged: boolean; state: string; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' }>
export async function mergePr(exec: Exec, repo: string, pr: number): Promise<'merged' | 'already_merged' | 'conflict'>
export async function labelPr(exec: Exec, repo: string, pr: number, label: string): Promise<void>
export async function createIssue(exec: Exec, repo: string, title: string, body: string): Promise<string>   // returns issue URL
```
- `ensurePr`: first `gh pr list --repo R --head <branch> --state open --json number,url` → if one exists return it with `created: false`. Else `gh pr create --repo R --base <base> --head <branch> --title T --body B` (parse the URL from stdout; number = last path segment) → `created: true`.
- `prState`: `gh pr view N --repo R --json state,mergeable,mergedAt` → merged = state === 'MERGED'.
- `mergePr`: prState; merged → `already_merged`; CONFLICTING → `conflict`; else `gh pr merge N --repo R --squash --delete-branch`; non-zero exit whose stderr mentions "not mergeable" or "conflict" → `conflict`; other failures throw ExecError.
- `labelPr`: `gh label create <label> --repo R --color B60205 --force` (ignore failure), then `gh pr edit N --repo R --add-label <label>`.
- `createIssue`: write the body to a temp file, run `gh issue create --repo R --title T --body-file <file>`, delete the file, return the URL from stdout.

## 4. Tests
- `tests/ops.git.test.ts` with REAL git in temp dirs: make a bare "origin" repo with branch `main` and one commit, clone it as repoDir, then: `prepareWorktree` creates a branch at origin/main; calling it twice works; after a new commit is pushed to origin by another clone, a fresh `prepareWorktree` contains that commit (fetched); `commitAll` with no change → undefined, with a change → SHA; `findNightcrewCommit` finds a commit whose message contains the tag and ignores others; `diffStats` counts lines; `changedFiles`; `removeWorktree` leaves no folder; node_modules junction created when `nodeModulesFrom` given. Use `git -c init.defaultBranch=main` and set user.name/email in the test repos.
- `tests/ops.github.test.ts` with a fake `Exec` recording calls: ensurePr existing vs created; prState parsing; mergePr merged / conflict / success / CONFLICTING-from-stderr; labelPr calls; createIssue returns URL.
- `tests/ops.exec.test.ts`: realExec returns code and stdout of `node -e`; non-zero exit does not reject; timeout kills a `node -e "setInterval(()=>{},1000)"` within the limit and sets timedOut; mustExec throws ExecError; shellExec runs `echo hi`.

Finish when lint, typecheck and tests pass. Do not commit.
