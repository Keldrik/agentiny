import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '@agentiny/core';
import type { ActionContext } from '@agentiny/core';
import {
  TimeoutError,
  ValidationError,
  withRetry,
  withSchema,
  withTimeout,
  withValidation,
} from './index';

describe('@agentiny/utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('withRetry', () => {
    it('validates attempts, delay, and maxDelay eagerly', () => {
      expect(() => withRetry(() => undefined, { attempts: 0 })).toThrow('positive integer');
      expect(() => withRetry(() => undefined, { attempts: 2, delay: -1 })).toThrow(
        'non-negative finite',
      );
      expect(() => withRetry(() => undefined, { attempts: 2, maxDelay: -5 })).toThrow(
        'non-negative finite',
      );
    });

    it('forwards state and ActionContext (and preserves 1-arg arity without ctx)', async () => {
      const action = vi.fn();
      const wrapped = withRetry(action, { attempts: 2, delay: 0 });
      const ctx: ActionContext<string> = {
        signal: new AbortController().signal,
        triggerId: 't1',
        payload: 'hello',
      };

      await wrapped({ x: 1 }, ctx);
      expect(action).toHaveBeenLastCalledWith({ x: 1 }, ctx);

      await wrapped({ x: 2 });
      expect(action.mock.calls[1]).toHaveLength(1);
    });

    it('retries with backoff, maxDelay, and onRetry hook until success', async () => {
      vi.useFakeTimers();
      let calls = 0;
      const retries: Array<{ attempt: number; delayMs: number }> = [];
      const wrapped = withRetry(
        async () => {
          calls += 1;
          if (calls < 3) {
            throw new Error(`fail-${calls}`);
          }
        },
        {
          attempts: 4,
          backoff: 'exponential',
          delay: 100,
          maxDelay: 150,
          onRetry: (_err, attempt, delayMs) => retries.push({ attempt, delayMs }),
        },
      );

      const done = wrapped({});
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(150);
      await done;

      expect(calls).toBe(3);
      expect(retries).toEqual([
        { attempt: 1, delayMs: 100 },
        { attempt: 2, delayMs: 150 },
      ]);
    });

    it('stops immediately when retryIf returns false', async () => {
      const action = vi.fn().mockRejectedValue(new Error('400 bad request'));
      const wrapped = withRetry(action, {
        attempts: 5,
        delay: 10,
        retryIf: (err) => !err.message.includes('400'),
      });

      await expect(wrapped({})).rejects.toThrow('400 bad request');
      expect(action).toHaveBeenCalledTimes(1);
    });

    it('cancels immediately during backoff sleep when ctx.signal aborts', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const action = vi.fn().mockRejectedValue(new Error('transient'));
      const wrapped = withRetry(action, { attempts: 5, delay: 10_000 });

      const promise = wrapped({}, { signal: controller.signal, triggerId: 't1' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(new Error('stopped'));

      await expect(promise).rejects.toThrow('stopped');
      expect(action).toHaveBeenCalledTimes(1);
    });
  });

  describe('withTimeout', () => {
    it('validates ms eagerly', () => {
      expect(() => withTimeout(() => undefined, { ms: 0 })).toThrow('positive finite');
      expect(() => withTimeout(() => undefined, { ms: Number.NaN })).toThrow('positive finite');
    });

    it('forwards derived AbortSignal that aborts on timeout and clears timer on success', async () => {
      vi.useFakeTimers();
      let receivedSignal: AbortSignal | undefined;

      const slowAction = withTimeout(
        async (_state, ctx) => {
          receivedSignal = ctx?.signal;
          await new Promise<void>((resolve) => {
            ctx?.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        },
        { ms: 50 },
      );

      const parent = new AbortController();
      const p = slowAction({}, { signal: parent.signal, triggerId: 't1' });
      const settled = Promise.resolve(p).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);

      const err = await settled;
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).ms).toBe(50);
      expect(receivedSignal?.aborted).toBe(true);
      expect(parent.signal.aborted).toBe(false);
    });

    it('propagates parent abort signal to the wrapped action', async () => {
      const parent = new AbortController();
      let seenAborted = false;

      const wrapped = withTimeout(
        async (_state, ctx) => {
          await new Promise<void>((_, reject) => {
            ctx?.signal.addEventListener(
              'abort',
              () => {
                seenAborted = true;
                reject(new Error('parent aborted'));
              },
              { once: true },
            );
          });
        },
        { ms: 10_000 },
      );

      const p = wrapped({}, { signal: parent.signal, triggerId: 't1' });
      parent.abort();
      await expect(p).rejects.toThrow('parent aborted');
      expect(seenAborted).toBe(true);
    });

    it('clears timeout timer when action finishes quickly', async () => {
      vi.useFakeTimers();
      const wrapped = withTimeout(async () => undefined, { ms: 5_000 });
      await wrapped({});
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('withValidation & withSchema', () => {
    it('forwards ctx through withValidation', async () => {
      const spy = vi.fn();
      const wrapped = withValidation(spy, {
        validate: (s): s is { ok: true } =>
          typeof s === 'object' && s !== null && (s as { ok?: unknown }).ok === true,
      });
      const ctx: ActionContext = { signal: new AbortController().signal, triggerId: 'v1' };

      await wrapped({ ok: true }, ctx);
      expect(spy).toHaveBeenCalledWith({ ok: true }, ctx);
      await expect(wrapped({ ok: false }, ctx)).rejects.toBeInstanceOf(ValidationError);
    });

    it('supports Zod v4 issues and Zod v3 errors, forwards ctx, and does not wrap action errors', async () => {
      const zodV4Fail = {
        safeParse: () => ({
          success: false as const,
          error: { issues: [{ path: ['email'], message: 'invalid' }] },
        }),
      };
      const zodV3Fail = {
        safeParse: () => ({
          success: false as const,
          error: { errors: [{ path: ['age'], message: 'too low' }] },
        }),
      };
      const zodOk = {
        safeParse: (s: unknown) => ({ success: true as const, data: s as { n: number } }),
      };

      const failV4 = withSchema(() => undefined, zodV4Fail);
      await expect(failV4({})).rejects.toMatchObject({
        name: 'ValidationError',
        errors: [{ path: ['email'], message: 'invalid' }],
      });

      const failV3 = withSchema(() => undefined, zodV3Fail);
      await expect(failV3({})).rejects.toMatchObject({
        name: 'ValidationError',
        errors: [{ path: ['age'], message: 'too low' }],
      });

      const ctx: ActionContext = { signal: new AbortController().signal, triggerId: 's1' };
      const spy = vi.fn();
      const okAction = withSchema(spy, zodOk);
      await okAction({ n: 5 }, ctx);
      expect(spy).toHaveBeenCalledWith({ n: 5 }, ctx);

      // Action runtime error must propagate as-is, NOT wrapped in ValidationError
      class CustomBoom extends Error {}
      const throwingAction = withSchema(() => {
        throw new CustomBoom('action boom');
      }, zodOk);
      await expect(throwingAction({ n: 1 })).rejects.toBeInstanceOf(CustomBoom);
    });

    it('rejects invalid schema inputs, wraps throwing safeParse, and preserves 1-arg arity', async () => {
      await expect(withSchema(() => undefined, null)({})).rejects.toBeInstanceOf(ValidationError);
      await expect(withSchema(() => undefined, {})({})).rejects.toBeInstanceOf(ValidationError);

      const brokenSchema = {
        safeParse: () => {
          throw new Error('schema exploded');
        },
      };
      await expect(withSchema(() => undefined, brokenSchema)({})).rejects.toThrow(
        'Validation error: schema exploded',
      );

      const spyVal = vi.fn();
      await withValidation(spyVal, { validate: (s): s is { a: number } => Boolean(s) })({ a: 1 });
      expect(spyVal.mock.calls[0]).toHaveLength(1);

      const spySchema = vi.fn();
      await withSchema(spySchema, { safeParse: (s: unknown) => ({ success: true, data: s }) })({
        a: 1,
      });
      expect(spySchema.mock.calls[0]).toHaveLength(1);
    });
  });

  describe('additional edge cases & Agent integration', () => {
    it('supports linear backoff, jitter, pre-aborted signals, and non-Error throws in withRetry', async () => {
      vi.useFakeTimers();
      const delays: number[] = [];
      const linearFail = vi.fn().mockRejectedValue('raw-string-error');
      const wrapped = withRetry(linearFail, {
        attempts: 3,
        backoff: 'linear',
        delay: 50,
        onRetry: (_e, _attempt, ms) => delays.push(ms),
      });

      const settled = Promise.resolve(wrapped({})).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(100);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('raw-string-error');
      expect(delays).toEqual([50, 100]);

      // Jitter stays within [0, delay]
      let jitterDelay = -1;
      const jitterAction = withRetry(
        vi.fn().mockRejectedValueOnce(new Error('once')).mockResolvedValueOnce(undefined),
        {
          attempts: 2,
          delay: 100,
          jitter: true,
          onRetry: (_e, _a, ms) => {
            jitterDelay = ms;
          },
        },
      );
      const jp = jitterAction({});
      await vi.advanceTimersByTimeAsync(100);
      await jp;
      expect(jitterDelay).toBeGreaterThanOrEqual(0);
      expect(jitterDelay).toBeLessThanOrEqual(100);

      // Pre-aborted signal never invokes action
      const pre = new AbortController();
      pre.abort(new Error('already stopped'));
      const neverRun = vi.fn();
      await expect(
        withRetry(neverRun, { attempts: 3, delay: 10 })({}, { signal: pre.signal, triggerId: 'x' }),
      ).rejects.toThrow('already stopped');
      expect(neverRun).not.toHaveBeenCalled();

      // Abort during failed attempt skips retries
      const mid = new AbortController();
      const midAction = vi.fn().mockImplementation(async () => {
        mid.abort();
        throw new Error('aborted mid-call');
      });
      await expect(
        withRetry(midAction, { attempts: 3, delay: 10 })(
          {},
          { signal: mid.signal, triggerId: 'x' },
        ),
      ).rejects.toThrow('aborted mid-call');
      expect(midAction).toHaveBeenCalledTimes(1);
    });

    it('handles pre-aborted signals, sync/async throws, and no-ctx calls in withTimeout', async () => {
      vi.useFakeTimers();
      const pre = new AbortController();
      pre.abort(new Error('pre-aborted'));
      const never = vi.fn();
      await expect(
        withTimeout(never, { ms: 100 })({}, { signal: pre.signal, triggerId: 't' }),
      ).rejects.toThrow('pre-aborted');
      expect(never).not.toHaveBeenCalled();

      // Sync throw clears timer
      await expect(
        withTimeout(
          () => {
            throw new Error('sync boom');
          },
          { ms: 5000 },
        )({}),
      ).rejects.toThrow('sync boom');
      expect(vi.getTimerCount()).toBe(0);

      // Async reject before timeout clears timer and preserves error
      await expect(
        withTimeout(
          async () => {
            throw new Error('async boom');
          },
          { ms: 5000 },
        )({}),
      ).rejects.toThrow('async boom');
      expect(vi.getTimerCount()).toBe(0);

      // Without ctx: preserves 1-arg arity and rejects with TimeoutError
      const oneArg = vi.fn(() => new Promise<void>(() => undefined));
      const p = Promise.resolve(withTimeout(oneArg, { ms: 40 })({ x: 1 })).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(40);
      expect(await p).toBeInstanceOf(TimeoutError);
      expect(oneArg.mock.calls[0]).toHaveLength(1);
    });

    it('cancels composed withTimeout(withRetry(...)) promptly on agent.stop()', async () => {
      const errors: Error[] = [];
      let attemptStarted!: () => void;
      const entered = new Promise<void>((r) => {
        attemptStarted = r;
      });
      const action = vi.fn().mockImplementation(async () => {
        attemptStarted();
        throw new Error('transient');
      });

      const agent = new Agent({
        initialState: { go: false },
        onError: (e) => errors.push(e),
      });

      agent.once(
        (s) => s.go,
        [withTimeout(withRetry(action, { attempts: 5, delay: 60_000 }), { ms: 120_000 })],
      );

      await agent.start();
      agent.updateState({ go: true });
      await entered;
      // Stop immediately while withRetry is sleeping for 60s — stop() must resolve promptly!
      await agent.stop();

      expect(action).toHaveBeenCalledTimes(1);
      expect(errors.length).toBeGreaterThanOrEqual(1);
    });
  });
});
