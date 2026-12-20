# Night Crew

[![CI](https://github.com/roshan62varma-bot/night-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/roshan62varma-bot/night-crew/actions/workflows/ci.yml)
[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=roshan62varma-bot_night-crew&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=roshan62varma-bot_night-crew)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=roshan62varma-bot_night-crew&metric=coverage)](https://sonarcloud.io/summary/new_code?id=roshan62varma-bot_night-crew)

**A crew of agents that works through your SonarQube backlog while you sleep.** It picks the issues that are safe to
fix, has [Tirion](https://www.tirioncode.com/) fix each one, and merges a fix only after your tests and the SonarQube
quality gate pass. In the morning you get a report of what was fixed, what failed and what needs you.

Built for the WeMakeDevs Night Shift hackathon by team AI Beast.

**See it work:** [a pull request the crew opened, checked and merged on its own](https://github.com/roshan62varma-bot/diff2html/pull/1),
on a fork of [diff2html](https://github.com/rtfpessoa/diff2html).

## The official run: 20 Dec 2026, 7 hours unattended

The crew worked on our diff2html fork from 10:31 to 17:31 IST with nobody stepping in.

| Result | Count |
| --- | --- |
| Fixes merged after the tests and the SonarQube gate passed | 8 ([#2](https://github.com/roshan62varma-bot/diff2html/pull/2), [#3](https://github.com/roshan62varma-bot/diff2html/pull/3), [#4](https://github.com/roshan62varma-bot/diff2html/pull/4), [#5](https://github.com/roshan62varma-bot/diff2html/pull/5), [#6](https://github.com/roshan62varma-bot/diff2html/pull/6), [#8](https://github.com/roshan62varma-bot/diff2html/pull/8), [#9](https://github.com/roshan62varma-bot/diff2html/pull/9), [#10](https://github.com/roshan62varma-bot/diff2html/pull/10)) |
| Left open for a human, by rule | 1 ([#7](https://github.com/roshan62varma-bot/diff2html/pull/7)) |
| Rejected by the crew's own checks | 2 (a slow upstream test timed out) |
| Left alone on purpose | 1 (the suggested fix would have broken 32-bit hashing) |
| SonarQube open issues on the fork | 47 → 39 |
| Plug pulled mid-fix, then resumed | 1 (killed 11:20, resumed 11:22 from step 3 of 8) |

- Run log: [`runs/2026-12-20/log.md`](runs/2026-12-20/log.md), with every step as raw JSON in [`log.jsonl`](runs/2026-12-20/log.jsonl)
- Morning report: [`reports/2026-12-20.md`](reports/2026-12-20.md), also posted as [issue #3](https://github.com/roshan62varma-bot/night-crew/issues/3)

What went wrong, and what we changed afterwards:

- A slow diff2html test timed out and failed two correct fixes. The crew now re-runs failing tests once, and a fix that
  passes only on the re-run goes to a human instead of merging.
- Early in the run, a Tirion result was wrongly read as a rate limit, so the crew switched to the backup model for
  about 90 minutes. The real cause was a missing setup step before Tirion ran. Both were fixed with Tirion during the
  run and deployed when we pulled the plug.

## How it works

```
 Scout ──► Triage ──► one Omega workflow per issue, checkpoint saved after every step
 SonarQube  rules +    claim → prepare_worktree → fix → verify_local → push_pr → await_gate → decide → record
 issues     LLM rank                              Tirion  your tests    GitHub    SonarQube    merge or
                                                                                               "needs you"
 Night Manager: shift clock, budget, cooldown, heartbeat, crash recovery, morning report
```

| Agent | Job | Uses AI? |
|---|---|---|
| **Scout** | Reads open bugs and code smells from SonarQube and skips the ones already handled | No |
| **Triage** | Drops anything unsafe using fixed rules, then a small model ranks the rest and describes each fix | One small local model call per refill, through Omega |
| **Fixer** | Gives Tirion one issue at a time in an isolated git worktree | Tirion, run as an Omega subagent |
| **Verifier** | Checks the size and scope of the diff, runs the tests, waits for the SonarQube PR gate | No |
| **Night Manager** | Runs the shift, recovers from crashes, writes the report | No |

**Every code change comes from Tirion. Nothing merges until SonarQube passes the pull request.**

## Pull the plug

Kill the process at any moment and start it again. It finishes the interrupted issue from its last saved step, then
carries on with the same shift. Finished steps are not repeated, and half-written edits from the killed run are
thrown away.

```bash
npm run crash-test
```

This kills a real crew process in the middle of a fix and restarts it. It runs offline with stand-ins for SonarQube,
GitHub and Tirion, and CI runs it on every push:

```
PULL-THE-PLUG TEST: PASS — killed during "fix" (step 3 of 8), resumed from "fix", no step repeated
```

## Guardrails

- Only rules on an allowlist are touched. Vulnerabilities are always left for a human.
- A fix may change only the file the issue is in, and 60 lines at most by default. Tests, configs, lockfiles and CI files are off limits.
- Only low-risk rules merge automatically. Other fixes that pass get a `needs-human` label and wait for you.
- If the quality gate fails or never reports, the pull request waits for you.
- The crew pushes only `nightcrew/*` branches, and never force-pushes your default branch.
- Tirion runs with a restricted environment that does not include the SonarQube token.
- Each shift has a limit on fixes and model calls, and an issue is given up after 3 failed attempts.
- To stop a shift cleanly, create a file named `STOP` in the project folder.

## Run it

You need Node.js 24+, git, the [GitHub CLI](https://cli.github.com/) signed in, Tirion signed in to a model provider,
[Ollama](https://ollama.com/) with `qwen2.5-coder:7b` (or any OpenAI-compatible endpoint), and a SonarQube Cloud
project that analyses pull requests on the repo you want fixed.

```bash
git clone https://github.com/roshan62varma-bot/night-crew.git
cd night-crew
npm ci
cp .env.example .env    # then fill it in
npm run crew
```

Clone the target repo and install its dependencies first, then point `TARGET_DIR` at it. **Use a fork or a repo you
own: the crew merges into its default branch.**

| Setting | Meaning | Default |
|---|---|---|
| `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY` | SonarQube Cloud access to the target project | required |
| `TARGET_REPO`, `TARGET_DIR` | The repo on GitHub (`owner/name`) and its local clone | required |
| `TARGET_TEST_COMMAND` | Must pass before a pull request is opened | `npm test` |
| `TARGET_FIX_PATHS` | Folders the crew may change | `src/` |
| `REPORT_REPO` | Repo that gets the morning report as an issue. **Set this to your own repo.** | this repo |
| `SHIFT_HOURS`, `FIXES_PER_SHIFT`, `COOLDOWN_SEC` | Length of the shift, issue limit, pause between issues | `7`, `25`, `240` |

[`.env.example`](.env.example) lists the rest.

**What a shift leaves behind**

- `runs/<date>/log.md` and `log.jsonl`: every step and handoff, with timestamps
- `reports/<date>.md` and `.html`: the morning report, also posted as a GitHub issue
- `state/`: the ledger and checkpoints used for crash recovery

## Limitations

- It fixes small, well-understood issues. Most of a real backlog still needs people: on diff2html, 14 of 30 open bugs
  and code smells passed the safety filter.
- It has been run on one JavaScript/TypeScript repo, on Windows. CI runs its tests on Linux.
- Tests and the quality gate catch a lot, but not everything. Review what it merged.
- Tirion's Vortex analysis was not enabled for our SonarQube organization, so the pull request gate does that checking.
- Issues are fixed one at a time.

## How it was built

Tirion wrote the product code and its tests, one brief at a time. The briefs are in
[`docs/tirion-briefs`](docs/tirion-briefs), and the commits they produced are marked "built by Tirion".

Other tools used:

- **Claude Code**: design, briefs, code review, build scripts and this README
- **Omega** (`@future-agi/omega-core`): workflow, checkpoints, subagent runner and model calls
- **SonarQube Cloud**: the quality gate on this repo and on every pull request the crew opens
- **Ollama** with Qwen2.5-Coder 7B: ranking issues during a shift
- **Models behind Tirion**: Claude Sonnet 5.5, plus GPT-4.1 and GPT-5.4 nano early on

Design notes: [design spec](docs/superpowers/specs/2026-12-16-night-crew-design.md) ·
[Omega API notes](docs/omega-api-notes.md)

## License

[MIT](LICENSE)
