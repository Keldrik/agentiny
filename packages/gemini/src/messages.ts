import type { ActionContext } from '@agentiny/core';
import type {
  GeminiActionOptions,
  GeminiContent,
  GeminiMessage,
  GeminiMessageContent,
  GeminiPart,
} from './types';

type PromptSource<TState, TPayload = unknown> = Pick<
  GeminiActionOptions<TState, unknown, TPayload>,
  'prompt' | 'messages' | 'system'
>;

/**
 * @throws {Error} When both or neither of `prompt` and `messages` are set.
 */
export function assertPromptSource<TState, TPayload = unknown>(
  options: PromptSource<TState, TPayload>,
): void {
  if (options.prompt !== undefined && options.messages !== undefined) {
    throw new Error('createGeminiAction: provide either `prompt` or `messages`, not both');
  }

  if (options.prompt === undefined && options.messages === undefined) {
    throw new Error('createGeminiAction: either `prompt` or `messages` is required');
  }
}

/**
 * Resolves `config.systemInstruction`. Never put this on `contents`.
 * Supports sync or async function resolvers.
 */
export function resolveSystem<TState, TPayload = unknown>(
  options: PromptSource<TState, TPayload>,
  state: TState,
  ctx?: ActionContext<TPayload, TState>,
): string | undefined | Promise<string> {
  if (options.system === undefined) {
    return undefined;
  }
  if (typeof options.system === 'function') {
    return ctx !== undefined ? options.system(state, ctx) : options.system(state);
  }
  return options.system;
}

/**
 * Builds the `generateContent` `contents` array synchronously when callbacks
 * are synchronous, or returns a Promise when a callback is async.
 *
 * `assistant` is sent as `model`, which is the role the Gemini API expects.
 *
 * @throws {Error} When both or neither of `prompt` and `messages` are set.
 */
export function buildContents<TState, TPayload = unknown>(
  options: PromptSource<TState, TPayload>,
  state: TState,
  ctx?: ActionContext<TPayload, TState>,
): GeminiContent[] | Promise<GeminiContent[]> {
  assertPromptSource(options);

  if (options.messages !== undefined) {
    const resolved = ctx !== undefined ? options.messages(state, ctx) : options.messages(state);
    if (isPromiseLike(resolved)) {
      return resolved.then((list) => list.map(toContent));
    }
    return resolved.map(toContent);
  }

  if (options.prompt === undefined) {
    throw new Error('createGeminiAction: either `prompt` or `messages` is required');
  }

  const resolved = ctx !== undefined ? options.prompt(state, ctx) : options.prompt(state);
  if (isPromiseLike(resolved)) {
    return resolved.then((content) => [toContent({ role: 'user', content })]);
  }
  return [toContent({ role: 'user', content: resolved })];
}

function normalizeParts(content: GeminiMessageContent): GeminiPart[] {
  if (typeof content === 'string') {
    return [{ text: content }];
  }
  return content;
}

function toContent(message: GeminiMessage): GeminiContent {
  return {
    role: message.role === 'assistant' ? 'model' : message.role,
    parts: normalizeParts(message.content),
  };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}
