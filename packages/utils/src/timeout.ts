import type { ActionContext, ActionFn } from '@agentiny/core';

/**
 * Error thrown when an action exceeds its timeout duration.
 */
export class TimeoutError extends Error {
  constructor(public readonly ms: number) {
    super(`Action timeout after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Timeout options
 */
export interface TimeoutOptions {
  /**
   * Timeout duration in milliseconds. Must be a positive finite number.
   */
  ms: number;
}

/**
 * Wraps an action with a timeout.
 *
 * Forwards `ActionContext` (`ctx`) with a derived `AbortSignal` that aborts
 * either when the timeout fires or when the parent `ctx.signal` aborts, so
 * cooperative actions (including LLM adapters) cancel in-flight work. Always
 * clears its timer on completion.
 */
export function withTimeout<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  options: TimeoutOptions,
): ActionFn<TState, TPayload> {
  const { ms } = options;

  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error('withTimeout: ms must be a positive finite number');
  }

  return async (state: TState, ctx?: ActionContext<TPayload, TState>): Promise<void> => {
    if (ctx?.signal.aborted) {
      throw ctx.signal.reason instanceof Error
        ? ctx.signal.reason
        : new DOMException('Aborted', 'AbortError');
    }

    const timeoutController = new AbortController();
    const timeoutError = new TimeoutError(ms);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const signal = ctx?.signal
      ? AbortSignal.any([ctx.signal, timeoutController.signal])
      : timeoutController.signal;

    const derivedCtx: ActionContext<TPayload, TState> | undefined =
      ctx !== undefined ? { ...ctx, signal } : undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(timeoutError);
        reject(timeoutError);
      }, ms);
    });

    let actionPromise: Promise<void>;
    try {
      actionPromise = Promise.resolve(
        derivedCtx !== undefined ? action(state, derivedCtx) : action(state),
      );
    } catch (error) {
      actionPromise = Promise.reject(error);
    }
    // Prevent unhandled rejection if timeout settles before action finishes/aborts.
    actionPromise.catch(() => undefined);

    try {
      await Promise.race([actionPromise, timeoutPromise]);
    } catch (error) {
      if (timedOut && !ctx?.signal.aborted) {
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
}
