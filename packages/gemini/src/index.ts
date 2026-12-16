/**
 * @agentiny/gemini - Google Gemini adapter for @agentiny/core
 *
 * Provides integration with Google's Gemini API.
 *
 * @example
 * ```typescript
 * import { createGeminiAction } from '@agentiny/gemini';
 * import { Agent } from '@agentiny/core';
 *
 * const agent = new Agent({
 *   initialState: { data: '' }
 * });
 *
 * const analyzeAction = createGeminiAction({
 *   prompt: (state) => `Analyze: ${state.data}`,
 *   onResponse: (result, state) => {
 *     state.analysis = result.text;
 *   },
 * });
 *
 * agent.addTrigger({
 *   id: 'analyze',
 *   check: (state) => !!state.data && !state.analysis,
 *   actions: [analyzeAction],
 * });
 * ```
 */

export { createGeminiAction } from './adapter';
export { defineGeminiTool } from './tools';
export type {
  GeminiActionOptions,
  GeminiActionResult,
  GeminiCompatibleClient,
  GeminiContent,
  GeminiGenerateContentConfig,
  GeminiGenerateContentRequest,
  GeminiMessage,
  GeminiMessageContent,
  GeminiPart,
  GeminiRole,
  GeminiThinkingConfig,
  GeminiThinkingLevel,
  GeminiTool,
  GeminiToolCall,
  GeminiUsage,
  ZodLikeSchema,
} from './types';
