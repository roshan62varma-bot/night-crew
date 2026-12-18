# Omega API notes (spike, 2026-12-18)

Package versions: `@future-agi/omega-core` / `-sdk` / `-memory` **1.5.0**. Never install from the `@omega` scope.

## Exports (spike step 1) — all present in `@future-agi/omega-core`

`defineWorkflow, AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, tool, toolStep, agentStep,
inputStep, outputStep, CommandSubagentRunner, SubagentSupervisor, FileSubagentSessionStore,
createShellSubagentProfile, LocalSandbox` — all `true`. (`-sdk` re-exports only `tool` of these.)

## Workflow wiring that works

```js
import { defineWorkflow, toolStep, tool, AgentWorkflowRunner, OmegaRuntime, ToolRegistry } from '@future-agi/omega-core';

const def = defineWorkflow({ name: 'issue', steps: [toolStep('claim', claimTool), toolStep('fix', fixTool)] });
// defineWorkflow returns OmegaWorkflow { workflow, agents, tools } — the runner needs def.workflow,
// and the tools must be registered on the runtime's ToolRegistry (passing def itself throws "workflow.id undefined").
const tools = new ToolRegistry({ validateInput: true });
def.tools.forEach(t => tools.register(t));
const runner = new AgentWorkflowRunner({
  runtime: new OmegaRuntime({ tools }),
  journal: false,                       // we use our own ledger + idempotent tools instead of the tool journal
  onCheckpoint: (ck) => saveAtomic(ck), // sync durability (default): awaited at every superstep boundary
});
await runner.run(def.workflow, { input: { issue: 'X1' } });
await runner.resume(def.workflow, { input: { issue: 'X1' } }, { checkpoint });
```

- Without `edges`, steps run in order; `input` and `final` (output) nodes are added automatically.
- Tool `inputSchema` must be a JSON Schema object (`{ type: 'object', additionalProperties: true }` for free-form).
- **Step input shape:** a tool step's input is the previous *tool result envelope*
  `{ id, name, ok, content, metadata, callId }`, so read the previous output from `input.content`.
  The first tool step gets the run input plus a `callId`. The workflow `output` is the last step's envelope.
  → Our tools should carry a typed `IssueContext` forward in `content` and read `input.content ?? input`.
- Checkpoint: `{ id, phase, superstep, completedNodeIds, nextNodeIds, state, createdAt }`; one per superstep,
  plus a final `phase: finished` one. "step i of N" = `completedNodeIds.length`.
- `toolStep(id, tool, { failOnError: false })` continues with the failed result as output (for routing to `record`).

## Crash-resume (spike step 2) — PASS

3-step tool workflow, `taskkill /F /T` during step 2, then `runner.resume(...)` with the saved checkpoint:

```
one started 1x, two started 2x, three started 1x
```

Completed steps are not re-run. **The step that was running when killed re-runs from its saved input**, so
every step with a side effect must be idempotent (ledger checks, `findNightcrewCommit` before Tirion, PR-exists
check before create, merged check before merge) — exactly Review Focus 3.

Spike code: `C:\nightcrew-work\spike\s2\crash.mjs` + `driver.mjs` (throwaway).

## Subagents: how Omega runs Tirion (spike, 2026-12-19) — verified

```js
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from '@future-agi/omega-core';
const profile = createShellSubagentProfile({ id: 'tirion', name: 'Tirion', command: tirionBin,
  args: ['--prompt', '@.nightcrew-task.md', '--format', 'result-json', ...], env: { PATH, ...only what Tirion needs }, timeoutMs });
const r = await new CommandSubagentRunner().run({ task, profile, sandbox: new LocalSandbox(worktree), cwd: worktree });
// r: { status, exitCode, stdout, stderr, timedOut, cancelled, durationMs, summary, ... }
```
- `task` is written to the child's **stdin**; `cwd` is honoured; args are passed verbatim.
- The child does **not** inherit the parent's environment: a parent-only secret was invisible; `env` from the
  profile was visible (plus Windows basics such as `USERPROFILE`). So SONAR/GitHub tokens never reach Tirion.

## Model endpoints (2026-12-19)
- GitHub Models (`https://models.github.ai/inference`) now answers every request with `200 text/plain "OK"` — unusable.
- Omega agent steps therefore use **local Ollama** via its OpenAI-compatible API (`http://localhost:11434/v1`).
- Tirion on GitHub Copilot (free educational plan): only `gpt-4.1` / `gpt-4o` are allowed, and they share a
  "utility models" rate limit (we hit a 429 with a ~2h50m retry-after after ~1h of building). The Fixer must
  treat a 429 as `rate_limited` (not a failed fix) and fall back to Tirion on the local Ollama provider.

## One-shot LLM call through Omega (verified with echoModel)
```js
import { runAgent, agent, chatCompletionsModel } from '@future-agi/omega-core';
const provider = chatCompletionsModel({ id: 'local', baseUrl: 'http://localhost:11434/v1', apiKey: 'ollama', model: 'qwen2.5-coder:7b', firstByteTimeoutMs: 300000 });
const out = await runAgent(agent({ name: 'triage', instructions: system, model: 'local', tools: [] }), userText,
  { providers: [provider] });   // NOT providerFromModel (that is only for vendor:model ids)
out.content // string answer
```
- Tirion on local Ollama (qwen2.5-coder:7b, CPU i5-8365U): a one-line fix did not finish in 798 s — usable only as a last-resort fallback.
