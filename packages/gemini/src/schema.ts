import type { ZodLikeSchema } from './types';

export type { ZodLikeSchema };

export interface GeminiResponseConfig {
  responseMimeType: 'application/json';
  responseJsonSchema?: unknown;
}

export interface ParseStructuredContext {
  finishReason?: string | null;
}

export function isZodLike(schema: unknown): schema is ZodLikeSchema {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    'safeParse' in schema &&
    typeof (schema as ZodLikeSchema).safeParse === 'function'
  );
}

/**
 * Builds `generateContent` config fields for JSON output.
 *
 * JSON Schema objects are sent as `responseJsonSchema`. Zod-like schemas stay
 * in JSON mode here; the adapter adds a converted schema when `zod.toJSONSchema` exists.
 */
export function buildResponseConfig(schema: unknown): GeminiResponseConfig | undefined {
  if (schema === undefined) {
    return undefined;
  }

  if (isZodLike(schema)) {
    return { responseMimeType: 'application/json' };
  }

  return {
    responseMimeType: 'application/json',
    responseJsonSchema: schema,
  };
}

/**
 * Converts a Zod schema with `zod.toJSONSchema` when that export exists (Zod 4).
 *
 * @returns `undefined` when `zod` is not installed or has no `toJSONSchema`.
 */
export async function jsonSchemaFromZod(schema: unknown): Promise<unknown | undefined> {
  try {
    // Indirection keeps `zod` truly optional at type-check time when not installed.
    const moduleName: string = 'zod';
    const zod = (await import(moduleName)) as { toJSONSchema?: (value: unknown) => unknown };
    if (typeof zod.toJSONSchema !== 'function') {
      return undefined;
    }
    return zod.toJSONSchema(schema);
  } catch {
    return undefined;
  }
}

function formatZodIssues(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return typeof error === 'string' && error.length > 0 ? error : undefined;
  }
  const record = error as Record<string, unknown>;
  const rawIssues = Array.isArray(record['issues'])
    ? record['issues']
    : Array.isArray(record['errors'])
      ? record['errors']
      : undefined;

  if (rawIssues && rawIssues.length > 0) {
    const formatted = rawIssues
      .slice(0, 3)
      .map((issue) => {
        if (typeof issue !== 'object' || issue === null) {
          return String(issue);
        }
        const item = issue as Record<string, unknown>;
        const path =
          Array.isArray(item['path']) && item['path'].length > 0
            ? `${item['path'].join('.')}: `
            : '';
        const message =
          typeof item['message'] === 'string' ? item['message'] : JSON.stringify(item);
        return `${path}${message}`;
      })
      .join('; ');
    return formatted.length > 0 ? formatted : undefined;
  }

  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message'];
  }

  return undefined;
}

function errorWithCause(message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { cause?: unknown };
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

/**
 * Parses model text into structured data. Zod-like schemas are validated with `safeParse`.
 *
 * @throws {Error} When the text is not valid JSON, or when `safeParse` fails.
 */
export function parseStructured<TParsed>(
  text: string,
  schema: unknown,
  context?: ParseStructuredContext,
): TParsed {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const finishNote =
      context?.finishReason && context.finishReason !== 'STOP'
        ? ` (finishReason: ${context.finishReason})`
        : '';
    throw errorWithCause(
      `createGeminiAction: response was not valid JSON${finishNote}: ${detail}`,
      error,
    );
  }

  if (isZodLike(schema)) {
    const result = schema.safeParse(json);
    if (!result.success) {
      const details = formatZodIssues(result.error);
      const message = details
        ? `createGeminiAction: response failed schema validation: ${details}`
        : 'createGeminiAction: response failed schema validation';
      throw errorWithCause(message, result.error);
    }
    return result.data as TParsed;
  }

  return json as TParsed;
}
