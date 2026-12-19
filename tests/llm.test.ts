import { describe, it, expect, vi } from 'vitest';
import { createBudget, createOmegaLlm, LlmUnavailableError } from '../src/llm.js';

const cfg = { id: 'm', baseUrl: 'http://localhost:1/v1', token: 'k' };

describe('createBudget', () => {
  it('counts takes, calls onTake and refuses past the limit', () => {
    const onTake = vi.fn();
    const budget = createBudget(2, onTake);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
    expect(onTake).toHaveBeenCalledTimes(2);
  });

  it('works without onTake', () => {
    expect(createBudget(1).take()).toBe(true);
  });
});

describe('createOmegaLlm', () => {
  it('returns the text from run', async () => {
    const run = vi.fn().mockResolvedValue('hello');
    const llm = createOmegaLlm(cfg, createBudget(1), { run });
    await expect(llm.complete('sys', 'usr')).resolves.toBe('hello');
    expect(run).toHaveBeenCalledWith('sys', 'usr');
  });

  it('throws without calling run when the budget is exhausted', async () => {
    const run = vi.fn();
    const llm = createOmegaLlm(cfg, createBudget(0), { run });
    await expect(llm.complete('s', 'u')).rejects.toThrow(LlmUnavailableError);
    await expect(llm.complete('s', 'u')).rejects.toThrow('LLM budget exhausted');
    expect(run).not.toHaveBeenCalled();
  });

  it('throws LlmUnavailableError on timeout', async () => {
    const run = () => new Promise<string>(() => undefined);
    const llm = createOmegaLlm(cfg, createBudget(1), { run, timeoutMs: 5 });
    await expect(llm.complete('s', 'u')).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it('wraps run errors keeping the message', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'));
    const llm = createOmegaLlm(cfg, createBudget(1), { run });
    const err = await llm.complete('s', 'u').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect((err as Error).message).toBe('boom');
  });

  it('wraps non-Error rejections and synchronous throws', async () => {
    const llm = createOmegaLlm(cfg, createBudget(2), {
      run: vi.fn().mockRejectedValueOnce('plain').mockImplementationOnce(() => {
        throw new Error('sync');
      }),
    });
    await expect(llm.complete('s', 'u')).rejects.toThrow('plain');
    await expect(llm.complete('s', 'u')).rejects.toThrow('sync');
  });
});
