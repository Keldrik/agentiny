import type { GenerateContentConfig, GoogleGenAI } from '@google/genai';
import type { ActionContext } from '@agentiny/core';

/**
 * Structural Zod-like schema accepted for structured outputs and tool parameters.
 * Compatible with both Zod v3 (`errors`) and Zod v4 (`issues`).
 */
export interface ZodLikeSchema<T = unknown> {
  safeParse: (data: unknown) => { success: true; data: T } | { success: false; error?: unknown };
}

/**
 * Roles accepted on `messages`. `assistant` is sent to the API as `model`.
 */
export type GeminiRole = 'user' | 'model' | 'assistant';

/**
 * A single part inside a Gemini content turn (text, inline media, File API URI,
 * function call/response, or any raw `@google/genai` `Part` object).
 */
export type GeminiPart =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { mimeType?: string; fileUri: string } }
  | { functionCall: { id?: string; name: string; args?: Record<string, unknown> } }
  | {
      functionResponse: {
        id?: string;
        name: string;
        response: Record<string, unknown>;
      };
    }
  | Record<string, unknown>;

/**
 * Message content accepted in `prompt` return values and `GeminiMessage.content`.
 */
export type GeminiMessageContent = string | GeminiPart[];

export interface GeminiMessage {
  role: GeminiRole;
  content: GeminiMessageContent;
}

/**
 * One turn in a `generateContent` `contents` array. `assistant` has already been mapped to `model`.
 */
export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export type GeminiThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * Thinking / reasoning configuration mapped to `@google/genai` `config.thinkingConfig`.
 */
export interface GeminiThinkingConfig {
  /** Token budget for thoughts (`0` disables thinking, `-1` is automatic). */
  budget?: number;
  /** Coarse thinking level (`MINIMAL`, `LOW`, `MEDIUM`, `HIGH`). */
  level?: GeminiThinkingLevel;
  /** When true, thought text is returned on `result.thoughts`. */
  includeThoughts?: boolean;
}

export interface GeminiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  thoughtsTokens?: number;
  cachedTokens?: number;
  toolUsePromptTokens?: number;
}

/**
 * A function/tool call predicted by Gemini.
 */
export interface GeminiToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Tool declaration for Gemini function calling.
 *
 * When `execute` is provided, `createGeminiAction` runs a bounded tool loop
 * automatically (up to `maxToolRounds`), feeding `functionResponse` turns back
 * to Gemini until a final response is produced. When `execute` is omitted,
 * predicted calls are returned on `result.toolCalls` for reactive handling.
 */
export interface GeminiTool<TArgs = Record<string, unknown>, TState = unknown, TPayload = unknown> {
  name: string;
  description?: string;
  /** JSON Schema object or Zod schema (validated before `execute`). */
  parameters?: ZodLikeSchema<TArgs> | Record<string, unknown>;
  /** Optional executor invoked automatically in managed tool-loop mode. */
  execute?: (
    args: TArgs,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => unknown | Promise<unknown>;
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
  /** Concatenated thought text when `thinking.includeThoughts` is true and thoughts were returned. */
  thoughts?: string;
  /** Tool/function calls observed or executed during this action. */
  toolCalls?: GeminiToolCall[];
  /** Grounding metadata returned by Google Search or other grounding tools. */
  groundingMetadata?: unknown;
  /** Set when `promptFeedback.blockReason` indicates the prompt was blocked. */
  blockReason?: string;
}

export interface GeminiGenerateContentConfig {
  systemInstruction?: GenerateContentConfig['systemInstruction'];
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
  responseMimeType?: string;
  responseJsonSchema?: unknown;
  thinkingConfig?: {
    thinkingBudget?: number;
    thinkingLevel?: string;
    includeThoughts?: boolean;
  };
  tools?: unknown[];
  [key: string]: unknown;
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

export interface GeminiActionOptions<TState = unknown, TParsed = string, TPayload = unknown> {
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
   * Build a single user turn (string or multimodal `GeminiPart[]`) from state.
   * Provide either `prompt` or `messages`. May be async.
   */
  prompt?: (
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => GeminiMessageContent | Promise<GeminiMessageContent>;
  /**
   * Build a message list from state. Provide either `prompt` or `messages`.
   * Roles are `user`, `model`, or `assistant` (`assistant` is sent as `model`). May be async.
   */
  messages?: (
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => GeminiMessage[] | Promise<GeminiMessage[]>;
  /**
   * System prompt. Sent as `config.systemInstruction`, not as a message role. May be async.
   */
  system?:
    | string
    | ((state: TState, ctx?: ActionContext<TPayload, TState>) => string | Promise<string>);
  /**
   * Called once with the final result after the model returns.
   */
  onResponse: (
    result: GeminiActionResult<TParsed>,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
  /**
   * Called with each text delta when streaming. Uses `models.generateContentStream`.
   */
  onDelta?: (
    delta: string,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
  /**
   * JSON Schema object or a Zod-like object with `safeParse`.
   */
  schema?: ZodLikeSchema<TParsed> | Record<string, unknown> | unknown;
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
  /**
   * Thinking / reasoning controls mapped to `config.thinkingConfig`.
   */
  thinking?: GeminiThinkingConfig;
  /**
   * Enable built-in Google Search grounding (`tools: [{ googleSearch: {} }]`).
   */
  googleSearch?: boolean;
  /**
   * Function/tool declarations. Provide `execute` on tools for an automatic
   * bounded multi-round tool loop, or omit `execute` to handle `result.toolCalls`
   * yourself inside `onResponse`.
   */
  tools?: readonly GeminiTool<any, TState, TPayload>[];
  /**
   * Maximum tool-execution rounds before throwing. Only applies when tools define `execute`.
   * @default 5
   */
  maxToolRounds?: number;
  /**
   * How errors thrown by tool `execute` handlers are handled inside a managed tool loop:
   * - `'return'` (default): returns `{ error: message }` to Gemini so the model can recover.
   * - `'throw'`: rethrows immediately and aborts the action.
   * Abort errors are always rethrown regardless of this setting.
   * @default 'return'
   */
  toolErrorBehavior?: 'return' | 'throw';
  /**
   * Optional hook invoked right before executing each tool call.
   */
  onToolCall?: (
    call: GeminiToolCall,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
  /**
   * Optional hook invoked after each tool call finishes with its output.
   */
  onToolResult?: (
    call: GeminiToolCall,
    output: unknown,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
  /**
   * Escape hatch merged into `@google/genai`'s `request.config` (for `topP`, `topK`,
   * `stopSequences`, `seed`, `safetySettings`, `cachedContent`, `labels`, etc.).
   * Explicit adapter options take precedence over overlapping keys.
   */
  config?: Partial<GenerateContentConfig> & Record<string, unknown>;
}
