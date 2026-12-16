import type { ActionContext, ActionFn } from '@agentiny/core';

type ZodParseError = {
  issues?: unknown[];
  errors?: unknown[];
};

type ZodParseResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error?: ZodParseError };

export interface ZodLikeSchema<T = unknown> {
  safeParse: (state: unknown) => ZodParseResult<T>;
}

/**
 * Validation error class
 *
 * Thrown when state validation fails
 */
export class ValidationError extends Error {
  /**
   * Create a new ValidationError instance
   *
   * @param message - Error message
   * @param errors - Validation issues/errors
   */
  constructor(
    message: string,
    public readonly errors?: unknown[],
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * Validation options
 */
export interface ValidationOptions<T = unknown> {
  /**
   * Validation function
   */
  validate: (state: unknown) => state is T;
}

/**
 * Wraps an action with validation using a type guard function.
 * Forwards `ActionContext` (`ctx`) to the wrapped action.
 */
export function withValidation<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  options: ValidationOptions<TState>,
): ActionFn<unknown, TPayload> {
  return async (state: unknown, ctx?: ActionContext<TPayload, unknown>): Promise<void> => {
    if (!options.validate(state)) {
      throw new ValidationError('State validation failed');
    }
    await Promise.resolve(
      ctx !== undefined ? action(state, ctx as ActionContext<TPayload, TState>) : action(state),
    );
  };
}

/**
 * Wraps an action with Zod schema validation (compatible with Zod v3 and v4).
 *
 * Forwards `ActionContext` (`ctx`) to the wrapped action. Runtime errors thrown
 * by the wrapped action propagate directly without being wrapped in `ValidationError`.
 */
export function withSchema<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  schema: ZodLikeSchema<TState>,
): ActionFn<unknown, TPayload>;
export function withSchema<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  schema: unknown,
): ActionFn<unknown, TPayload>;
export function withSchema<TState = unknown, TPayload = unknown>(
  action: ActionFn<TState, TPayload>,
  schema: unknown,
): ActionFn<unknown, TPayload> {
  return async (state: unknown, ctx?: ActionContext<TPayload, unknown>): Promise<void> => {
    let parsed: TState;
    try {
      if (
        !schema ||
        typeof schema !== 'object' ||
        !('safeParse' in schema) ||
        typeof (schema as ZodLikeSchema).safeParse !== 'function'
      ) {
        throw new ValidationError('Invalid schema: expected a Zod schema');
      }

      const result = (schema as ZodLikeSchema<TState>).safeParse(state);

      if (!result.success) {
        const issues = result.error?.issues ?? result.error?.errors;
        throw new ValidationError(`State validation failed: ${JSON.stringify(issues)}`, issues);
      }

      parsed = result.data;
    } catch (error) {
      if (error instanceof ValidationError) {
        throw error;
      }
      if (error instanceof Error) {
        throw new ValidationError(`Validation error: ${error.message}`);
      }
      throw new ValidationError('Unknown validation error');
    }

    await Promise.resolve(
      ctx !== undefined ? action(parsed, ctx as ActionContext<TPayload, TState>) : action(parsed),
    );
  };
}
