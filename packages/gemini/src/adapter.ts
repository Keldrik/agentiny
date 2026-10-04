import { GoogleGenAI } from '@google/genai';
import type { ActionContext, ActionFn } from '@agentiny/core';
import { assertPromptSource, buildContents, resolveSystem } from './messages';
import { buildResponseConfig, isZodLike, jsonSchemaFromZod, parseStructured } from './schema';
import type {
  GeminiActionOptions,
  GeminiActionResult,
  GeminiCompatibleClient,
  GeminiGenerateContentConfig,
  GeminiGenerateContentRequest,
  GeminiUsage,
} from './types';

const DEFAULT_MODEL = 'gemini-flash-latest';

type ActionClient = GoogleGenAI | GeminiCompatibleClient;

/**
 * Creates a Gemini action for an agenTiny agent.
 *
 * The Gemini client is created once (or taken from `options.client`) and reused
 * on every invocation. When the agent passes an `ActionContext`, its abort
 * signal is forwarded as `config.abortSignal`.
 */
export function createGeminiAction<TState = unknown, TParsed = string>(
  options: GeminiActionOptions<TState, TParsed>,
): ActionFn<TState> {
  assertPromptSource(options);

  const client: ActionClient = options.client ?? createClient(options.apiKey, options.baseURL);

  return async (state: TState, ctx?: ActionContext): Promise<void> => {
    const model = options.model ?? DEFAULT_MODEL;
    const request = await buildRequest(options, state, model, ctx);

    if (options.onDelta !== undefined) {
      const streamResult = await completeStream(client, request, options.onDelta, state, model);
      const result = toActionResult<TParsed>(
        streamResult.text,
        options.schema,
        streamResult.usage,
        streamResult.finishReason,
        streamResult.model,
        streamResult.raw,
      );
      await options.onResponse(result, state);
      return;
    }

    const response = await callGenerate(client, request);
    const extracted = extractResponse(response, model);
    const result = toActionResult<TParsed>(
      extracted.text,
      options.schema,
      extracted.usage,
      extracted.finishReason,
      extracted.model,
      response,
    );
    await options.onResponse(result, state);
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

async function buildRequest<TState, TParsed>(
  options: GeminiActionOptions<TState, TParsed>,
  state: TState,
  model: string,
  ctx: ActionContext | undefined,
): Promise<GeminiGenerateContentRequest> {
  const request: GeminiGenerateContentRequest = {
    model,
    contents: buildContents(options, state),
  };

  const config: GeminiGenerateContentConfig = {};

  const system = resolveSystem(options, state);
  if (system !== undefined) {
    config.systemInstruction = system;
  }

  if (options.maxTokens !== undefined) {
    config.maxOutputTokens = options.maxTokens;
  }

  if (options.temperature !== undefined) {
    config.temperature = options.temperature;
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
      const converted = await jsonSchemaFromZod(options.schema);
      if (converted !== undefined) {
        config.responseJsonSchema = converted;
      }
    }
  }

  if (hasConfig(config)) {
    request.config = config;
  }

  return request;
}

function hasConfig(config: GeminiGenerateContentConfig): boolean {
  return (
    config.systemInstruction !== undefined ||
    config.maxOutputTokens !== undefined ||
    config.temperature !== undefined ||
    config.abortSignal !== undefined ||
    config.responseMimeType !== undefined ||
    config.responseJsonSchema !== undefined
  );
}

function toActionResult<TParsed>(
  text: string,
  schema: unknown,
  usage: GeminiUsage | undefined,
  finishReason: string | null,
  model: string,
  raw: unknown,
): GeminiActionResult<TParsed> {
  const data = resolveData<TParsed>(text, schema);
  const result: GeminiActionResult<TParsed> = {
    text,
    data,
    finishReason,
    model,
    raw,
  };

  if (usage !== undefined) {
    result.usage = usage;
  }

  return result;
}

function resolveData<TParsed>(text: string, schema: unknown): TParsed {
  if (schema === undefined) {
    return text as TParsed;
  }

  return parseStructured<TParsed>(text, schema);
}

interface ExtractedResponse {
  text: string;
  usage?: GeminiUsage;
  finishReason: string | null;
  model: string;
  raw: unknown;
}

function extractResponse(response: unknown, fallbackModel: string): ExtractedResponse {
  const record = asRecord(response);
  const candidate = firstCandidate(record);
  const finishReason =
    typeof candidate?.['finishReason'] === 'string' ? candidate['finishReason'] : null;
  const model =
    typeof record?.['modelVersion'] === 'string' ? record['modelVersion'] : fallbackModel;
  const extracted: ExtractedResponse = {
    text: extractText(record),
    finishReason,
    model,
    raw: response,
  };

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

async function completeStream<TState>(
  client: ActionClient,
  request: GeminiGenerateContentRequest,
  onDelta: (delta: string, state: TState) => void | Promise<void>,
  state: TState,
  fallbackModel: string,
): Promise<ExtractedResponse> {
  const response = await callStream(client, request);
  const stream = asAsyncIterable(response);

  let text = '';
  let finishReason: string | null = null;
  let model = fallbackModel;
  let usage: GeminiUsage | undefined;
  let lastChunk: unknown = response;

  for await (const chunk of stream) {
    lastChunk = chunk;
    const extracted = extractResponse(chunk, model);

    if (extracted.text.length > 0) {
      text += extracted.text;
      await onDelta(extracted.text, state);
    }

    if (extracted.finishReason !== null) {
      finishReason = extracted.finishReason;
    }

    model = extracted.model;

    if (extracted.usage !== undefined) {
      usage = extracted.usage;
    }
  }

  const extracted: ExtractedResponse = {
    text,
    finishReason,
    model,
    raw: lastChunk,
  };

  if (usage !== undefined) {
    extracted.usage = usage;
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
  if (typeof record['totalTokenCount'] === 'number') {
    usage.totalTokens = record['totalTokenCount'];
  } else if (usage.promptTokens !== undefined || usage.completionTokens !== undefined) {
    usage.totalTokens = (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
  }

  if (
    usage.promptTokens === undefined &&
    usage.completionTokens === undefined &&
    usage.totalTokens === undefined
  ) {
    return undefined;
  }

  return usage;
}
