import type { GoogleGenAI } from '@google/genai';

/**
 * Roles accepted on `messages`. `assistant` is sent to the API as `model`.
 */
export type GeminiRole = 'user' | 'model' | 'assistant';

export interface GeminiMessage {
  role: GeminiRole;
  content: string;
}

/**
 * One turn in a `generateContent` `contents` array. `assistant` has already been mapped to `model`.
 */
export interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

export interface GeminiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface GeminiActionResult<TParsed = string> {
  text: string;
  /**
   * Equals `text` when no schema is set. Parsed value when `schema` is set.
   */
  data: TParsed;
  usage?: GeminiUsage;
  finishReason: string | null;
  model: string;
  raw: unknown;
}

export interface GeminiGenerateContentConfig {
  systemInstruction?: string;
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
  responseMimeType?: string;
  responseJsonSchema?: unknown;
}

export interface GeminiGenerateContentRequest {
  model: string;
  contents: GeminiContent[];
  config?: GeminiGenerateContentConfig;
}

export interface GeminiCompatibleClient {
  models: {
    generateContent: (params: GeminiGenerateContentRequest) => Promise<unknown>;
    generateContentStream: (
      params: GeminiGenerateContentRequest,
    ) => Promise<AsyncIterable<unknown>> | AsyncIterable<unknown>;
  };
}

export interface GeminiActionOptions<TState = unknown, TParsed = string> {
  /**
   * Existing `GoogleGenAI` (or compatible) client. When set, `apiKey` and `baseURL` are ignored.
   */
  client?: GoogleGenAI | GeminiCompatibleClient;
  /**
   * Gemini API key. Optional when `client` is provided or `GOOGLE_API_KEY` / `GEMINI_API_KEY` is set.
   */
  apiKey?: string;
  /**
   * Custom API endpoint. Sent as `httpOptions.baseUrl`. Optional when `client` is provided.
   */
  baseURL?: string;
  /**
   * Model to use. Default: `gemini-flash-latest`.
   */
  model?: string;
  /**
   * Build a single user message from state. Provide either `prompt` or `messages`.
   */
  prompt?: (state: TState) => string;
  /**
   * Build a message list from state. Provide either `prompt` or `messages`.
   * Roles are `user`, `model`, or `assistant` (`assistant` is sent as `model`).
   */
  messages?: (state: TState) => GeminiMessage[];
  /**
   * System prompt. Sent as `config.systemInstruction`, not as a message role.
   */
  system?: string | ((state: TState) => string);
  /**
   * Called once with the final result after the model returns.
   */
  onResponse: (result: GeminiActionResult<TParsed>, state: TState) => void | Promise<void>;
  /**
   * Called with each text delta when streaming. Uses `models.generateContentStream`.
   */
  onDelta?: (delta: string, state: TState) => void | Promise<void>;
  /**
   * JSON Schema object or a Zod-like object with `safeParse`.
   */
  schema?: unknown;
  /**
   * Kept for adapter API parity. Gemini's `responseJsonSchema` has no name field.
   */
  schemaName?: string;
  /**
   * Maximum tokens to generate. Sent as `maxOutputTokens`.
   */
  maxTokens?: number;
  /**
   * Sampling temperature.
   */
  temperature?: number;
}
