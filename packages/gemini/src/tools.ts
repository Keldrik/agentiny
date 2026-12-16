import type { ActionContext } from '@agentiny/core';
import { isZodLike, jsonSchemaFromZod } from './schema';
import type { GeminiContent, GeminiPart, GeminiTool, GeminiToolCall, GeminiUsage } from './types';

export interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parametersJsonSchema?: unknown;
}

/**
 * Identity helper that infers `args` from a Zod `parameters` schema when defining a tool.
 */
export function defineGeminiTool<
  TArgs = Record<string, unknown>,
  TState = unknown,
  TPayload = unknown,
>(tool: GeminiTool<TArgs, TState, TPayload>): GeminiTool<TArgs, TState, TPayload> {
  return tool;
}

/**
 * Convert `GeminiTool[]` and `googleSearch` flag into `@google/genai` `config.tools`.
 */
export async function buildGeminiTools<TState, TPayload>(
  tools: readonly GeminiTool<any, TState, TPayload>[] | undefined,
  googleSearch: boolean | undefined,
  existingConfigTools: unknown[] | undefined,
): Promise<unknown[] | undefined> {
  const result: unknown[] = existingConfigTools ? [...existingConfigTools] : [];

  if (tools && tools.length > 0) {
    const declarations: GeminiFunctionDeclaration[] = [];
    for (const tool of tools) {
      const decl: GeminiFunctionDeclaration = { name: tool.name };
      if (tool.description !== undefined) {
        decl.description = tool.description;
      }
      if (tool.parameters !== undefined) {
        if (isZodLike(tool.parameters)) {
          const converted = await jsonSchemaFromZod(tool.parameters);
          if (converted !== undefined) {
            decl.parametersJsonSchema = converted;
          }
        } else {
          decl.parametersJsonSchema = tool.parameters;
        }
      }
      declarations.push(decl);
    }
    result.push({ functionDeclarations: declarations });
  }

  if (googleSearch === true) {
    result.push({ googleSearch: {} });
  }

  return result.length > 0 ? result : undefined;
}

/**
 * Extract predicted `functionCall` entries from a `generateContent` response record.
 */
export function extractFunctionCalls(
  record: Record<string, unknown> | undefined,
): GeminiToolCall[] {
  const calls: GeminiToolCall[] = [];
  const candidates = record?.['candidates'];
  const first =
    Array.isArray(candidates) && candidates.length > 0 ? asRecord(candidates[0]) : undefined;
  const content = asRecord(first?.['content']);
  const parts = content?.['parts'];

  if (Array.isArray(parts)) {
    for (const part of parts) {
      const partRecord = asRecord(part);
      const fc = asRecord(partRecord?.['functionCall']);
      if (fc && typeof fc['name'] === 'string') {
        const call: GeminiToolCall = {
          name: fc['name'],
          args: isPlainRecord(fc['args']) ? fc['args'] : {},
        };
        if (typeof fc['id'] === 'string') {
          call.id = fc['id'];
        }
        calls.push(call);
      }
    }
    return calls;
  }

  // Fallback for SDK responses exposing a top-level `functionCalls` getter/array
  const topLevel = record?.['functionCalls'];
  if (Array.isArray(topLevel)) {
    for (const item of topLevel) {
      const fc = asRecord(item);
      if (fc && typeof fc['name'] === 'string') {
        const call: GeminiToolCall = {
          name: fc['name'],
          args: isPlainRecord(fc['args']) ? fc['args'] : {},
        };
        if (typeof fc['id'] === 'string') {
          call.id = fc['id'];
        }
        calls.push(call);
      }
    }
  }

  return calls;
}

/**
 * Preserve the raw model `content` turn (including `thought` parts and `thoughtSignature`)
 * so Gemini 2.5/3 thinking models accept subsequent `functionResponse` turns.
 */
export function extractRawModelContent(
  record: Record<string, unknown> | undefined,
  fallbackParts?: GeminiPart[],
): GeminiContent {
  const candidates = record?.['candidates'];
  const first =
    Array.isArray(candidates) && candidates.length > 0 ? asRecord(candidates[0]) : undefined;
  const content = asRecord(first?.['content']);
  const parts = content?.['parts'];

  if (Array.isArray(parts) && parts.length > 0) {
    return {
      role: 'model',
      parts: parts as GeminiPart[],
    };
  }

  return {
    role: 'model',
    parts: fallbackParts ?? [],
  };
}

export interface ExecuteToolCallsOptions<TState, TPayload> {
  toolMap: ReadonlyMap<string, GeminiTool<any, TState, TPayload>>;
  toolErrorBehavior: 'return' | 'throw';
  onToolCall?: (
    call: GeminiToolCall,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
  onToolResult?: (
    call: GeminiToolCall,
    output: unknown,
    state: TState,
    ctx?: ActionContext<TPayload, TState>,
  ) => void | Promise<void>;
}

/**
 * Execute a batch of model-requested tool calls and build the corresponding
 * `user` turn containing `functionResponse` parts.
 */
export async function executeToolCalls<TState, TPayload>(
  calls: readonly GeminiToolCall[],
  state: TState,
  ctx: ActionContext<TPayload, TState> | undefined,
  options: ExecuteToolCallsOptions<TState, TPayload>,
): Promise<GeminiContent> {
  const parts: GeminiPart[] = [];

  for (const call of calls) {
    if (ctx?.signal.aborted) {
      throw toAbortError(ctx.signal);
    }

    const tool = options.toolMap.get(call.name);
    if (!tool || typeof tool.execute !== 'function') {
      const errorPayload = { error: `Tool "${call.name}" is not executable` };
      if (options.toolErrorBehavior === 'throw') {
        throw new Error(`createGeminiAction: tool "${call.name}" has no execute handler`);
      }
      parts.push(makeFunctionResponsePart(call, errorPayload));
      continue;
    }

    if (options.onToolCall) {
      await (ctx !== undefined
        ? options.onToolCall(call, state, ctx)
        : options.onToolCall(call, state));
    }

    let validatedArgs: unknown = call.args;
    if (tool.parameters !== undefined && isZodLike(tool.parameters)) {
      const parsed = tool.parameters.safeParse(call.args);
      if (!parsed.success) {
        if (options.toolErrorBehavior === 'throw') {
          const err = new Error(
            `createGeminiAction: invalid arguments for tool "${call.name}"`,
          ) as Error & { cause?: unknown };
          if (parsed.error !== undefined) {
            err.cause = parsed.error;
          }
          throw err;
        }
        const errorPayload = {
          error: `Invalid arguments for tool "${call.name}"`,
        };
        parts.push(makeFunctionResponsePart(call, errorPayload));
        if (options.onToolResult) {
          await (ctx !== undefined
            ? options.onToolResult(call, errorPayload, state, ctx)
            : options.onToolResult(call, errorPayload, state));
        }
        continue;
      }
      validatedArgs = parsed.data;
    }

    let output: unknown;
    try {
      output = await (ctx !== undefined
        ? tool.execute(validatedArgs, state, ctx)
        : tool.execute(validatedArgs, state));
    } catch (error) {
      if (ctx?.signal.aborted || isAbortError(error)) {
        throw error;
      }
      if (options.toolErrorBehavior === 'throw') {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      output = { error: message };
    }

    if (options.onToolResult) {
      await (ctx !== undefined
        ? options.onToolResult(call, output, state, ctx)
        : options.onToolResult(call, output, state));
    }

    parts.push(makeFunctionResponsePart(call, normalizeToolResponse(output)));
  }

  return {
    role: 'user',
    parts,
  };
}

/**
 * Sum token usage across multiple rounds of a tool-calling loop.
 */
export function sumUsage(
  current: GeminiUsage | undefined,
  next: GeminiUsage | undefined,
): GeminiUsage | undefined {
  if (current === undefined) {
    return next;
  }
  if (next === undefined) {
    return current;
  }
  const merged: GeminiUsage = {};
  const add = (a?: number, b?: number): number | undefined => {
    if (a === undefined && b === undefined) {
      return undefined;
    }
    return (a ?? 0) + (b ?? 0);
  };
  const promptTokens = add(current.promptTokens, next.promptTokens);
  const completionTokens = add(current.completionTokens, next.completionTokens);
  const totalTokens = add(current.totalTokens, next.totalTokens);
  const thoughtsTokens = add(current.thoughtsTokens, next.thoughtsTokens);
  const cachedTokens = add(current.cachedTokens, next.cachedTokens);
  const toolUsePromptTokens = add(current.toolUsePromptTokens, next.toolUsePromptTokens);

  if (promptTokens !== undefined) merged.promptTokens = promptTokens;
  if (completionTokens !== undefined) merged.completionTokens = completionTokens;
  if (totalTokens !== undefined) merged.totalTokens = totalTokens;
  if (thoughtsTokens !== undefined) merged.thoughtsTokens = thoughtsTokens;
  if (cachedTokens !== undefined) merged.cachedTokens = cachedTokens;
  if (toolUsePromptTokens !== undefined) merged.toolUsePromptTokens = toolUsePromptTokens;
  return merged;
}

function makeFunctionResponsePart(
  call: GeminiToolCall,
  response: Record<string, unknown>,
): GeminiPart {
  const fnResponse: { id?: string; name: string; response: Record<string, unknown> } = {
    name: call.name,
    response,
  };
  if (call.id !== undefined) {
    fnResponse.id = call.id;
  }
  return { functionResponse: fnResponse };
}

function normalizeToolResponse(output: unknown): Record<string, unknown> {
  if (isPlainRecord(output)) {
    return output;
  }
  return { output: output === undefined ? null : output };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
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
