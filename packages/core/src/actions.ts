import type { ActionContext, ActionFn, AgentHooks } from './types';

export interface ExecuteActionsHooks {
  onActionStart?: AgentHooks['onActionStart'];
  onActionEnd?: AgentHooks['onActionEnd'];
}

/**
 * Executes an array of action functions against the provided state.
 *
 * This function sequentially executes all actions, supporting both synchronous and
 * asynchronous action functions. Critically, actions continue executing even if
 * one throws an error - errors are collected and returned rather than interrupting
 * execution. This ensures partial execution of action sequences is possible and
 * errors are reported together at the end. When ctx.signal is aborted, remaining
 * actions are skipped; cancellation of the active action is cooperative.
 *
 * @template TState - The type of the state object
 * @param actions - Array of action functions to execute
 * @param state - The state object to pass to each action (may be mutated)
 * @param ctx - Optional action context (AbortSignal, triggerId, helpers) passed as the
 *   second argument to each action
 * @param hooks - Optional per-action observability hooks
 * @returns A promise that resolves to an array of errors encountered (empty if none)
 */
export async function executeActions<TState>(
  actions: readonly ActionFn<TState>[],
  state: TState,
  ctx?: ActionContext<unknown, TState>,
  hooks?: ExecuteActionsHooks,
): Promise<Error[]> {
  const errors: Error[] = [];
  const triggerId = ctx?.triggerId ?? '';

  // Execute each action sequentially
  for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
    const action = actions[actionIndex]!;
    if (ctx?.signal.aborted) {
      break;
    }
    const start = hooks?.onActionEnd ? Date.now() : 0;
    hooks?.onActionStart?.({ triggerId, actionIndex });
    let actionError: Error | undefined;
    try {
      // Use Promise.resolve() to uniformly handle both sync and async actions.
      // Only pass ctx when provided so one-arg actions / mocks keep exact arity.
      await Promise.resolve(ctx !== undefined ? action(state, ctx) : action(state));
    } catch (error) {
      // Collect the error but continue executing remaining actions
      actionError = error instanceof Error ? error : new Error(String(error));
      errors.push(actionError);
    } finally {
      if (hooks?.onActionEnd) {
        const durationMs = Math.max(0, Date.now() - start);
        if (actionError !== undefined) {
          hooks.onActionEnd({ triggerId, actionIndex, durationMs, error: actionError });
        } else {
          hooks.onActionEnd({ triggerId, actionIndex, durationMs });
        }
      }
    }
  }

  return errors;
}
