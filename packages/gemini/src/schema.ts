export interface ZodLikeSchema<T = unknown> {
  safeParse: (data: unknown) => { success: true; data: T } | { success: false; error?: unknown };
}

export interface GeminiResponseConfig {
  responseMimeType: 'application/json';
  responseJsonSchema?: unknown;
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
    const zod = (await import('zod')) as { toJSONSchema?: (value: unknown) => unknown };
    if (typeof zod.toJSONSchema !== 'function') {
      return undefined;
    }
    return zod.toJSONSchema(schema);
  } catch {
    return undefined;
  }
}

/**
 * Parses model text into structured data. Zod-like schemas are validated with `safeParse`.
 *
 * @throws {Error} When the text is not valid JSON, or when `safeParse` fails.
 */
export function parseStructured<TParsed>(text: string, schema: unknown): TParsed {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`createGeminiAction: response was not valid JSON: ${detail}`);
  }

  if (isZodLike(schema)) {
    const result = schema.safeParse(json);
    if (!result.success) {
      throw new Error('createGeminiAction: response failed schema validation');
    }
    return result.data as TParsed;
  }

  return json as TParsed;
}
