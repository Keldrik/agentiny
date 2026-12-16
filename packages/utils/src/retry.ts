import type { ActionContext, ActionFn } from '@agentiny/core';

/**
 * Retry options
 */
export interface RetryOptions {
  /**
   * Total number of attempts (including the initial attempt). Must be a positive integer.
   */
  attempts: number;
  /**
   * Backoff strategy: 'linear' or 'exponential'
   * @default 'exponential'
   */
  backoff?: 'linear' | 'exponential';
  /**
   * Initial delay in milliseconds
   * @default 1000
   */
  delay?: number;
  /**
   * Maximum delay cap in milliseconds
   */
  maxDelay?: number;
  /**
   * Add full jitter (`[0, computedDelay]`) to spread out retries.
   * @default false
   */
  jitter?: boolean;
  /**
   * Predicate deciding whether a failed attempt should be retried.
   * Return false to fail fast (e.g. on 4xx client errors).
   */
  retryIf?: (error: Error, attempt: number) => boolean;
  /**
   * Called before sleeping for a retry attempt.
   */
  onRetry?: (error: Error, attempt: number, delayMs: number) => void;
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException(
    signal.reason !== undefined ? String(signal.reason) : 'Aborted',
    'AbortError',
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wraps an action with automatic retry logic.
 *
 * Forwards `ActionContext` (`ctx`) to the wrapped action and honors `ctx.signal`:
 * aborted actions are never retried and backoff sleeps reject immediately on abort.
 */
export function withRetry<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  options: RetryOptions,
): ActionFn<TState, TPayload> {
  const {
    attempts,
    backoff = 'exponential',
    delay = 1000,
    maxDelay,
    jitter = false,
    retryIf,
    onRetry,
  } = options;

  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error('withRetry: attempts must be a positive integer');
  }
  if (!Number.isFinite(delay) || delay < 0) {
    throw new Error('withRetry: delay must be a non-negative finite number');
  }
  if (maxDelay !== undefined && (!Number.isFinite(maxDelay) || maxDelay < 0)) {
    throw new Error('withRetry: maxDelay must be a non-negative finite number');
  }

  return async (state: TState, ctx?: ActionContext<TPayload, TState>): Promise<void> => {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (ctx?.signal.aborted) {
        throw abortReason(ctx.signal);
      }

      try {
        await Promise.resolve(ctx !== undefined ? action(state, ctx) : action(state));
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if (ctx?.signal.aborted) {
          throw lastError;
        }

        if (attempt >= attempts - 1) {
          break;
        }

        if (retryIf && !retryIf(lastError, attempt + 1)) {
          throw lastError;
        }

        let waitTime =
          backoff === 'exponential' ? delay * Math.pow(2, attempt) : delay * (attempt + 1);
        if (maxDelay !== undefined) {
          waitTime = Math.min(waitTime, maxDelay);
        }
        if (jitter) {
          waitTime = Math.floor(Math.random() * waitTime);
        }

        onRetry?.(lastError, attempt + 1, waitTime);
        await sleepAbortable(waitTime, ctx?.signal);
      }
    }

    throw lastError ?? new Error('Retry failed');
  };
}
