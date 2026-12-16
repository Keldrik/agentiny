import { GoogleGenAI } from '@google/genai';
import type { ActionContext, ActionFn } from '@agentiny/core';
import { assertPromptSource, buildContents, resolveSystem } from './messages';
import { buildResponseConfig, isZodLike, jsonSchemaFromZod, parseStructured } from './schema';
import {
  buildGeminiTools,
  executeToolCalls,
  extractFunctionCalls,
  extractRawModelContent,
  sumUsage,
} from './tools';
import type {
  GeminiActionOptions,
  GeminiActionResult,
  GeminiCompatibleClient,
  GeminiContent,
  GeminiGenerateContentConfig,
  GeminiGenerateContentRequest,
  GeminiPart,
  GeminiTool,
  GeminiToolCall,
  GeminiUsage,
  ZodLikeSchema,
} from './types';

const DEFAULT_MODEL = 'gemini-flash-latest';
const DEFAULT_MAX_TOOL_ROUNDS = 5;

type ActionClient = GoogleGenAI | GeminiCompatibleClient;

/**
 * Creates a Gemini action for an agenTiny agent.
 *
 * The Gemini client is created once (or taken from `options.client`) and reused
 * on every invocation. When the agent passes an `ActionContext`, its abort
 * signal is forwarded as `config.abortSignal` and `ctx` is forwarded to prompt,
 * message, system, delta, tool, and response callbacks.
 */
export function createGeminiAction<TState = unknown, TParsed = string, TPayload = unknown>(
  options: Omit<GeminiActionOptions<TState, TParsed, TPayload>, 'schema'> & {
    schema: ZodLikeSchema<TParsed>;
  },
): ActionFn<TState, TPayload>;
export function createGeminiAction<TState = unknown, TParsed = string, TPayload = unknown>(
  options: GeminiActionOptions<TState, TParsed, TPayload>,
): ActionFn<TState, TPayload>;
export function createGeminiAction<TState = unknown, TParsed = string, TPayload = unknown>(
  options: GeminiActionOptions<TState, TParsed, TPayload>,
): ActionFn<TState, TPayload> {
  assertPromptSource(options);

  const maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 1) {
    throw new Error('createGeminiAction: maxToolRounds must be a positive integer');
  }

  const client: ActionClient = options.client ?? createClient(options.apiKey, options.baseURL);
  const toolErrorBehavior = options.toolErrorBehavior ?? 'return';
  const toolMap = new Map<string, GeminiTool<any, TState, TPayload>>();
  let hasExecutableTools = false;
  if (options.tools) {
    for (const tool of options.tools) {
      toolMap.set(tool.name, tool);
      if (typeof tool.execute === 'function') {
        hasExecutableTools = true;
      }
    }
  }

  // Memoize expensive Zod -> JSON Schema conversion once per action factory.
  let zodSchemaResolved = false;
  let cachedZodJsonSchema: unknown | undefined;
  let cachedToolsResolved = false;
  let cachedToolsConfig: unknown[] | undefined;

  const getCachedZodSchema = async (): Promise<unknown | undefined> => {
    if (!zodSchemaResolved) {
      zodSchemaResolved = true;
      cachedZodJsonSchema = await jsonSchemaFromZod(options.schema);
    }
    return cachedZodJsonSchema;
  };

  const getCachedTools = async (
    existingConfigTools: unknown[] | undefined,
  ): Promise<unknown[] | undefined> => {
    if (!cachedToolsResolved) {
      cachedToolsResolved = true;
      cachedToolsConfig = await buildGeminiTools(
        options.tools,
        options.googleSearch,
        existingConfigTools,
      );
    }
    return cachedToolsConfig;
  };

  return async (state: TState, ctx?: ActionContext<TPayload, TState>): Promise<void> => {
    const model = options.model ?? DEFAULT_MODEL;
    const contents = await buildContents(options, state, ctx);
    const config = await buildConfig(options, state, ctx, getCachedZodSchema, getCachedTools);

    const includeThoughts = options.thinking?.includeThoughts === true;
    const allToolCalls: GeminiToolCall[] = [];
    let totalUsage: GeminiUsage | undefined;
    let round = 0;

    while (true) {
      if (ctx?.signal.aborted) {
        throw toAbortError(ctx.signal);
      }

      const request: GeminiGenerateContentRequest = { model, contents };
      if (config !== undefined) {
        request.config = config;
      }

      const extracted =
        options.onDelta !== undefined
          ? await completeStream(
              client,
              request,
              options.onDelta,
              state,
              ctx,
              model,
              includeThoughts,
            )
          : extractResponse(await callGenerate(client, request), model, includeThoughts);

      totalUsage = sumUsage(totalUsage, extracted.usage);

      if (extracted.toolCalls.length > 0) {
        allToolCalls.push(...extracted.toolCalls);
      }

      const shouldExecuteTools =
        hasExecutableTools &&
        extracted.toolCalls.length > 0 &&
        extracted.toolCalls.some((call) => typeof toolMap.get(call.name)?.execute === 'function');

      if (!shouldExecuteTools) {
        const result = toActionResult<TParsed>({
          text: extracted.text,
          schema: options.schema,
          usage: totalUsage,
          finishReason: extracted.finishReason,
          model: extracted.model,
          raw: extracted.raw,
          thoughts: extracted.thoughts,
          toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
          groundingMetadata: extracted.groundingMetadata,
          blockReason: extracted.blockReason,
        });
        await (ctx !== undefined
          ? options.onResponse(result, state, ctx)
          : options.onResponse(result, state));
        return;
      }

      round += 1;
      if (round > maxToolRounds) {
        throw new Error(`createGeminiAction: exceeded maxToolRounds (${maxToolRounds})`);
      }

      contents.push(extracted.rawModelContent);
      const responseTurn = await executeToolCalls(extracted.toolCalls, state, ctx, {
        toolMap,
        toolErrorBehavior,
        onToolCall: options.onToolCall,
        onToolResult: options.onToolResult,
      });
      contents.push(responseTurn);
    }
  };
}

function createClient(apiKey: string | undefined, baseURL: string | undefined): GoogleGenAI {
  if (apiKey !== undefined && baseURL !== undefined) {
    return new GoogleGenAI({ apiKey, httpOptions: { baseUrl: baseURL } });
  }
  if (apiKey !== undefined) {
    return new GoogleGenAI({ apiKey });
  }
  if (baseURL !== undefined) {
    return new GoogleGenAI({ httpOptions: { baseUrl: baseURL } });
  }
  return new GoogleGenAI({});
}

async function buildConfig<TState, TParsed, TPayload>(
  options: GeminiActionOptions<TState, TParsed, TPayload>,
  state: TState,
  ctx: ActionContext<TPayload, TState> | undefined,
  getCachedZodSchema: () => Promise<unknown | undefined>,
  getCachedTools: (existing: unknown[] | undefined) => Promise<unknown[] | undefined>,
): Promise<GeminiGenerateContentConfig | undefined> {
  const config: GeminiGenerateContentConfig = options.config ? { ...options.config } : {};

  const system = await resolveSystem(options, state, ctx);
  if (system !== undefined) {
    config.systemInstruction = system;
  }

  if (options.maxTokens !== undefined) {
    config.maxOutputTokens = options.maxTokens;
  }

  if (options.temperature !== undefined) {
    config.temperature = options.temperature;
  }

  if (options.thinking !== undefined) {
    const thinkingConfig: NonNullable<GeminiGenerateContentConfig['thinkingConfig']> = {
      ...config.thinkingConfig,
    };
    if (options.thinking.budget !== undefined) {
      thinkingConfig.thinkingBudget = options.thinking.budget;
    }
    if (options.thinking.level !== undefined) {
      thinkingConfig.thinkingLevel = options.thinking.level;
    }
    if (options.thinking.includeThoughts !== undefined) {
      thinkingConfig.includeThoughts = options.thinking.includeThoughts;
    }
    if (Object.keys(thinkingConfig).length > 0) {
      config.thinkingConfig = thinkingConfig;
    }
  }

  const existingTools = Array.isArray(config.tools) ? config.tools : undefined;
  const resolvedTools = await getCachedTools(existingTools);
  if (resolvedTools !== undefined) {
    config.tools = resolvedTools;
  }

  if (ctx?.signal !== undefined) {
    config.abortSignal = ctx.signal;
  }

  // `schemaName` is accepted for adapter parity and intentionally not sent.
  // `responseJsonSchema` has no name field.
  const responseConfig = buildResponseConfig(options.schema);
  if (responseConfig !== undefined) {
    config.responseMimeType = responseConfig.responseMimeType;
    if (responseConfig.responseJsonSchema !== undefined) {
      config.responseJsonSchema = responseConfig.responseJsonSchema;
    } else if (isZodLike(options.schema)) {
      const converted = await getCachedZodSchema();
      if (converted !== undefined) {
        config.responseJsonSchema = converted;
      }
    }
  }

  return Object.keys(config).length > 0 ? config : undefined;
}

interface ToActionResultInput {
  text: string;
  schema: unknown;
  usage: GeminiUsage | undefined;
  finishReason: string | null;
  model: string;
  raw: unknown;
  thoughts?: string;
  toolCalls?: GeminiToolCall[];
  groundingMetadata?: unknown;
  blockReason?: string;
}

function toActionResult<TParsed>(input: ToActionResultInput): GeminiActionResult<TParsed> {
  const data = resolveData<TParsed>(input.text, input.schema, input.finishReason);
  const result: GeminiActionResult<TParsed> = {
    text: input.text,
    data,
    finishReason: input.finishReason,
    model: input.model,
    raw: input.raw,
  };

  if (input.usage !== undefined) {
    result.usage = input.usage;
  }
  if (input.thoughts !== undefined && input.thoughts.length > 0) {
    result.thoughts = input.thoughts;
  }
  if (input.toolCalls !== undefined && input.toolCalls.length > 0) {
    result.toolCalls = input.toolCalls;
  }
  if (input.groundingMetadata !== undefined) {
    result.groundingMetadata = input.groundingMetadata;
  }
  if (input.blockReason !== undefined) {
    result.blockReason = input.blockReason;
  }

  return result;
}

function resolveData<TParsed>(text: string, schema: unknown, finishReason: string | null): TParsed {
  if (schema === undefined) {
    return text as TParsed;
  }

  return parseStructured<TParsed>(text, schema, { finishReason });
}

interface ExtractedResponse {
  text: string;
  thoughts?: string;
  usage?: GeminiUsage;
  finishReason: string | null;
  model: string;
  raw: unknown;
  toolCalls: GeminiToolCall[];
  rawModelContent: GeminiContent;
  groundingMetadata?: unknown;
  blockReason?: string;
}

function extractResponse(
  response: unknown,
  fallbackModel: string,
  includeThoughts: boolean,
): ExtractedResponse {
  const record = asRecord(response);
  const candidate = firstCandidate(record);
  const finishReason =
    typeof candidate?.['finishReason'] === 'string' ? candidate['finishReason'] : null;
  const model =
    typeof record?.['modelVersion'] === 'string' ? record['modelVersion'] : fallbackModel;
  const promptFeedback = asRecord(record?.['promptFeedback']);
  const blockReason =
    typeof promptFeedback?.['blockReason'] === 'string' ? promptFeedback['blockReason'] : undefined;
  const groundingMetadata = candidate?.['groundingMetadata'];
  const thoughts = includeThoughts ? extractThoughts(record) : undefined;

  const extracted: ExtractedResponse = {
    text: extractText(record),
    finishReason,
    model,
    raw: response,
    toolCalls: extractFunctionCalls(record),
    rawModelContent: extractRawModelContent(record),
  };

  if (thoughts !== undefined && thoughts.length > 0) {
    extracted.thoughts = thoughts;
  }
  if (groundingMetadata !== undefined) {
    extracted.groundingMetadata = groundingMetadata;
  }
  if (blockReason !== undefined) {
    extracted.blockReason = blockReason;
  }

  const usage = mapUsage(record?.['usageMetadata']);
  if (usage !== undefined) {
    extracted.usage = usage;
  }

  return extracted;
}

/**
 * Concatenates non-thought text parts. Falls back to a string `text` field when
 * the response has no candidate parts (the SDK's `text` getter does the same skip).
 */
function extractText(record: Record<string, unknown> | undefined): string {
  const candidate = firstCandidate(record);
  const content = asRecord(candidate?.['content']);
  const parts = content?.['parts'];

  if (Array.isArray(parts)) {
    let text = '';
    let anyText = false;
    for (const part of parts) {
      const partRecord = asRecord(part);
      if (partRecord === undefined || partRecord['thought'] === true) {
        continue;
      }
      if (typeof partRecord['text'] === 'string') {
        anyText = true;
        text += partRecord['text'];
      }
    }
    if (anyText || parts.length > 0) {
      return text;
    }
  }

  if (typeof record?.['text'] === 'string') {
    return record['text'];
  }

  return '';
}

function extractThoughts(record: Record<string, unknown> | undefined): string {
  const candidate = firstCandidate(record);
  const content = asRecord(candidate?.['content']);
  const parts = content?.['parts'];
  if (!Array.isArray(parts)) {
    return '';
  }

  let thoughts = '';
  for (const part of parts) {
    const partRecord = asRecord(part);
    if (partRecord?.['thought'] === true && typeof partRecord['text'] === 'string') {
      thoughts += partRecord['text'];
    }
  }
  return thoughts;
}

async function callGenerate(
  client: ActionClient,
  request: GeminiGenerateContentRequest,
): Promise<unknown> {
  return client.models.generateContent(request as never);
}

async function callStream(
  client: ActionClient,
  request: GeminiGenerateContentRequest,
): Promise<unknown> {
  return client.models.generateContentStream(request as never);
}

async function completeStream<TState, TPayload>(
  client: ActionClient,
  request: GeminiGenerateContentRequest,
  onDelta: (
    delta: string,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>,
  state: TState,
  ctx: ActionContext<TPayload, TState> | undefined,
  fallbackModel: string,
  includeThoughts: boolean,
): Promise<ExtractedResponse> {
  const response = await callStream(client, request);
  const stream = asAsyncIterable(response);

  let text = '';
  let thoughts = '';
  let finishReason: string | null = null;
  let model = fallbackModel;
  let usage: GeminiUsage | undefined;
  let lastChunk: unknown = response;
  let groundingMetadata: unknown;
  let blockReason: string | undefined;
  const toolCalls: GeminiToolCall[] = [];
  const rawParts: GeminiPart[] = [];

  for await (const chunk of stream) {
    if (ctx?.signal.aborted) {
      throw toAbortError(ctx.signal);
    }

    lastChunk = chunk;
    const record = asRecord(chunk);
    const extracted = extractResponse(chunk, model, includeThoughts);

    if (extracted.text.length > 0) {
      text += extracted.text;
      await (ctx !== undefined
        ? onDelta(extracted.text, state, ctx)
        : onDelta(extracted.text, state));
    }

    if (extracted.thoughts !== undefined && extracted.thoughts.length > 0) {
      thoughts += extracted.thoughts;
    }

    if (extracted.toolCalls.length > 0) {
      toolCalls.push(...extracted.toolCalls);
    }

    const candidate = firstCandidate(record);
    const content = asRecord(candidate?.['content']);
    if (Array.isArray(content?.['parts'])) {
      rawParts.push(...(content['parts'] as GeminiPart[]));
    }

    if (extracted.finishReason !== null) {
      finishReason = extracted.finishReason;
    }

    model = extracted.model;

    if (extracted.usage !== undefined) {
      usage = extracted.usage;
    }
    if (extracted.groundingMetadata !== undefined) {
      groundingMetadata = extracted.groundingMetadata;
    }
    if (extracted.blockReason !== undefined) {
      blockReason = extracted.blockReason;
    }
  }

  const extracted: ExtractedResponse = {
    text,
    finishReason,
    model,
    raw: lastChunk,
    toolCalls,
    rawModelContent: { role: 'model', parts: rawParts },
  };

  if (thoughts.length > 0) {
    extracted.thoughts = thoughts;
  }
  if (usage !== undefined) {
    extracted.usage = usage;
  }
  if (groundingMetadata !== undefined) {
    extracted.groundingMetadata = groundingMetadata;
  }
  if (blockReason !== undefined) {
    extracted.blockReason = blockReason;
  }

  return extracted;
}

function asAsyncIterable(value: unknown): AsyncIterable<unknown> {
  if (isAsyncIterable(value)) {
    return value;
  }

  throw new Error('createGeminiAction: expected a streaming response from the Gemini client');
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function firstCandidate(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const candidates = record?.['candidates'];
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return undefined;
  }
  return asRecord(candidates[0]);
}

function mapUsage(value: unknown): GeminiUsage | undefined {
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }

  const usage: GeminiUsage = {};
  if (typeof record['promptTokenCount'] === 'number') {
    usage.promptTokens = record['promptTokenCount'];
  }
  if (typeof record['candidatesTokenCount'] === 'number') {
    usage.completionTokens = record['candidatesTokenCount'];
  }
  if (typeof record['thoughtsTokenCount'] === 'number') {
    usage.thoughtsTokens = record['thoughtsTokenCount'];
  }
  if (typeof record['cachedContentTokenCount'] === 'number') {
    usage.cachedTokens = record['cachedContentTokenCount'];
  }
  if (typeof record['toolUsePromptTokenCount'] === 'number') {
    usage.toolUsePromptTokens = record['toolUsePromptTokenCount'];
  }
  if (typeof record['totalTokenCount'] === 'number') {
    usage.totalTokens = record['totalTokenCount'];
  } else if (usage.promptTokens !== undefined || usage.completionTokens !== undefined) {
    usage.totalTokens =
      (usage.promptTokens ?? 0) +
      (usage.completionTokens ?? 0) +
      (usage.thoughtsTokens ?? 0) +
      (usage.toolUsePromptTokens ?? 0);
  }

  if (
    usage.promptTokens === undefined &&
    usage.completionTokens === undefined &&
    usage.totalTokens === undefined &&
    usage.thoughtsTokens === undefined &&
    usage.cachedTokens === undefined &&
    usage.toolUsePromptTokens === undefined
  ) {
    return undefined;
  }

  return usage;
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException(
    signal.reason !== undefined ? String(signal.reason) : 'Aborted',
    'AbortError',
  );
}
