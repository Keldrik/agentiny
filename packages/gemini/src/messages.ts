import type { GeminiActionOptions, GeminiContent, GeminiMessage } from './types';

type PromptSource<TState> = Pick<GeminiActionOptions<TState>, 'prompt' | 'messages' | 'system'>;

/**
 * @throws {Error} When both or neither of `prompt` and `messages` are set.
 */
export function assertPromptSource<TState>(options: PromptSource<TState>): void {
  if (options.prompt !== undefined && options.messages !== undefined) {
    throw new Error('createGeminiAction: provide either `prompt` or `messages`, not both');
  }

  if (options.prompt === undefined && options.messages === undefined) {
    throw new Error('createGeminiAction: either `prompt` or `messages` is required');
  }
}

/**
 * Resolves `config.systemInstruction`. Never put this on `contents`.
 */
export function resolveSystem<TState>(
  options: PromptSource<TState>,
  state: TState,
): string | undefined {
  if (options.system === undefined) {
    return undefined;
  }
  return typeof options.system === 'function' ? options.system(state) : options.system;
}

/**
 * Builds the `generateContent` `contents` array.
 *
 * `assistant` is sent as `model`, which is the role the Gemini API expects.
 *
 * @throws {Error} When both or neither of `prompt` and `messages` are set.
 */
export function buildContents<TState>(
  options: PromptSource<TState>,
  state: TState,
): GeminiContent[] {
  assertPromptSource(options);

  if (options.messages !== undefined) {
    return options.messages(state).map(toContent);
  }

  if (options.prompt === undefined) {
    throw new Error('createGeminiAction: either `prompt` or `messages` is required');
  }

  return [toContent({ role: 'user', content: options.prompt(state) })];
}

function toContent(message: GeminiMessage): GeminiContent {
  return {
    role: message.role === 'assistant' ? 'model' : message.role,
    parts: [{ text: message.content }],
  };
}
