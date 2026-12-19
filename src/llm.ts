import { agent, chatCompletionsModel, runAgent } from '@future-agi/omega-core';

export interface Llm {
  complete(system: string, user: string): Promise<string>;
}

export interface Budget {
  /** Returns false when the budget is exhausted. */
  take(): boolean;
}

export class LlmUnavailableError extends Error {}

export function createBudget(limit: number, onTake?: () => void): Budget {
  let used = 0;
  return {
    take(): boolean {
      if (used >= limit) return false;
      used += 1;
      onTake?.();
      return true;
    },
  };
}

type RunFn = (system: string, user: string) => Promise<string>;

const DEFAULT_TIMEOUT_MS = 600_000;

function createOmegaRun(cfg: { id: string; baseUrl: string; token: string }): RunFn {
  return async (system, user) => {
    // firstByteTimeoutMs is accepted at runtime but missing from the installed typings' option type.
    const options = {
      id: 'local',
      baseUrl: cfg.baseUrl,
      apiKey: cfg.token,
      model: cfg.id,
      firstByteTimeoutMs: 300000,
    };
    const provider = chatCompletionsModel(options);
    const out = await runAgent(
      agent({ name: 'night-crew', instructions: system, model: 'local', tools: [] }),
      user,
      { providers: [provider] },
    );
    return String(out.content);
  };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function withTimeout(work: Promise<string>, timeoutMs: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new LlmUnavailableError(`LLM call timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createOmegaLlm(
  cfg: { id: string; baseUrl: string; token: string },
  budget: Budget,
  deps: { run?: RunFn; timeoutMs?: number } = {},
): Llm {
  const run = deps.run ?? createOmegaRun(cfg);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    async complete(system, user): Promise<string> {
      if (!budget.take()) throw new LlmUnavailableError('LLM budget exhausted');
      try {
        return await withTimeout(Promise.resolve().then(() => run(system, user)), timeoutMs);
      } catch (e) {
        if (e instanceof LlmUnavailableError) throw e;
        throw new LlmUnavailableError(errorMessage(e));
      }
    },
  };
}
