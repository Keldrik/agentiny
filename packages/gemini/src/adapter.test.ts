import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ActionContext } from '@agentiny/core';
import { createGeminiAction } from './adapter';
import { assertPromptSource, buildContents, resolveSystem } from './messages';
import { buildResponseConfig, isZodLike, parseStructured } from './schema';
import type { GeminiCompatibleClient, GeminiMessage } from './types';

const { MockGoogleGenAI, zodState } = vi.hoisted(() => {
  const MockGoogleGenAI = vi.fn(function MockGoogleGenAI() {
    return {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'hello' }] },
              finishReason: 'STOP',
            },
          ],
          modelVersion: 'gemini-flash-latest',
        }),
        generateContentStream: vi.fn(),
      },
    };
  });

  const zodState: { toJSONSchema?: (schema: unknown) => unknown } = {};
  return { MockGoogleGenAI, zodState };
});

vi.mock('@google/genai', () => ({
  GoogleGenAI: MockGoogleGenAI,
}));

vi.mock('zod', () => ({
  get toJSONSchema() {
    return zodState.toJSONSchema;
  },
}));

interface ResponseFixture {
  parts?: Array<Record<string, unknown>> | null;
  text?: string;
  finishReason?: string | null;
  modelVersion?: string | null;
  usageMetadata?: Record<string, number>;
}

function responseOf(fixture: ResponseFixture = {}): Record<string, unknown> {
  const response: Record<string, unknown> = {};

  if (fixture.text !== undefined) {
    response.text = fixture.text;
  }

  if (fixture.parts !== null) {
    const candidate: Record<string, unknown> = {
      content: {
        role: 'model',
        parts: fixture.parts ?? [{ text: 'hello' }],
      },
    };
    if (fixture.finishReason !== null) {
      candidate.finishReason = fixture.finishReason ?? 'STOP';
    }
    response.candidates = [candidate];
  }

  if (fixture.modelVersion === undefined) {
    response.modelVersion = 'gemini-flash-latest';
  } else if (fixture.modelVersion !== null) {
    response.modelVersion = fixture.modelVersion;
  }

  if (fixture.usageMetadata !== undefined) {
    response.usageMetadata = fixture.usageMetadata;
  }

  return response;
}

function mockClient(overrides?: {
  generateContent?: ReturnType<typeof vi.fn>;
  generateContentStream?: ReturnType<typeof vi.fn>;
}): {
  client: GeminiCompatibleClient;
  generateContent: ReturnType<typeof vi.fn>;
  generateContentStream: ReturnType<typeof vi.fn>;
} {
  const generateContent = overrides?.generateContent ?? vi.fn().mockResolvedValue(responseOf());
  const generateContentStream = overrides?.generateContentStream ?? vi.fn();
  const client: GeminiCompatibleClient = {
    models: {
      generateContent,
      generateContentStream,
    },
  };
  return { client, generateContent, generateContentStream };
}

async function* streamOf(
  chunks: Array<Record<string, unknown>>,
): AsyncGenerator<Record<string, unknown>> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe('assertPromptSource / buildContents', () => {
  it('throws when neither prompt nor messages is set', () => {
    expect(() => assertPromptSource({})).toThrow('either `prompt` or `messages` is required');
  });

  it('throws when both prompt and messages are set', () => {
    expect(() =>
      assertPromptSource({
        prompt: () => 'x',
        messages: () => [{ role: 'user', content: 'x' }],
      }),
    ).toThrow('provide either `prompt` or `messages`, not both');
  });

  it('builds a single user content from prompt', () => {
    const contents = buildContents({ prompt: (state: { q: string }) => state.q }, { q: 'hi' });
    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
  });

  it('keeps system off the contents array', () => {
    const contents = buildContents({ prompt: () => 'hi', system: 'Be brief.' }, {});
    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
    expect(resolveSystem({ prompt: () => 'hi', system: 'Be brief.' }, {})).toBe('Be brief.');
  });

  it('maps assistant to model and resolves a function system prompt', () => {
    const history: GeminiMessage[] = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
    ];
    const state = { history };
    const contents = buildContents(
      {
        messages: (current: { history: GeminiMessage[] }) => current.history,
        system: (current: { history: GeminiMessage[] }) => `count=${current.history.length}`,
      },
      state,
    );
    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'one' }] },
      { role: 'model', parts: [{ text: 'two' }] },
    ]);
    expect(
      resolveSystem(
        { system: (current: typeof state) => `count=${current.history.length}` },
        state,
      ),
    ).toBe('count=2');
  });
});

describe('schema helpers', () => {
  it('detects Zod-like schemas', () => {
    expect(isZodLike({ safeParse: () => ({ success: true, data: 1 }) })).toBe(true);
    expect(isZodLike({ type: 'object' })).toBe(false);
    expect(isZodLike(undefined)).toBe(false);
  });

  it('builds responseJsonSchema for JSON Schema objects', () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } } };
    expect(buildResponseConfig(schema)).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
    });
  });

  it('builds JSON mode without a schema for Zod-like objects', () => {
    expect(buildResponseConfig({ safeParse: () => ({ success: true, data: {} }) })).toEqual({
      responseMimeType: 'application/json',
    });
  });

  it('parses JSON Schema payloads', () => {
    expect(parseStructured<{ n: number }>('{"n":2}', { type: 'object' })).toEqual({ n: 2 });
  });

  it('validates Zod-like payloads and throws on failure', () => {
    const schema = {
      safeParse: (data: unknown) =>
        typeof data === 'object' && data !== null && 'n' in data
          ? { success: true as const, data }
          : { success: false as const, error: 'nope' },
    };
    expect(parseStructured('{"n":1}', schema)).toEqual({ n: 1 });
    expect(() => parseStructured('{}', schema)).toThrow('response failed schema validation');
  });

  it('throws when the response is not valid JSON', () => {
    expect(() => parseStructured('not-json', { type: 'object' })).toThrow(
      'response was not valid JSON',
    );
  });
});

describe('createGeminiAction', () => {
  beforeEach(() => {
    MockGoogleGenAI.mockReset();
    zodState.toJSONSchema = undefined;
  });

  it('throws at factory time when neither prompt nor messages is set', () => {
    expect(() =>
      createGeminiAction({
        client: mockClient().client,
        onResponse: () => undefined,
      }),
    ).toThrow('either `prompt` or `messages` is required');
  });

  it('throws at factory time when both prompt and messages are set', () => {
    expect(() =>
      createGeminiAction({
        client: mockClient().client,
        prompt: () => 'x',
        messages: () => [{ role: 'user', content: 'x' }],
        onResponse: () => undefined,
      }),
    ).toThrow('provide either `prompt` or `messages`, not both');
  });

  it('constructs the Gemini client once when no client is injected', async () => {
    const generateContent = vi.fn().mockResolvedValue(responseOf());
    MockGoogleGenAI.mockImplementation(function MockGoogleGenAI() {
      return {
        models: { generateContent, generateContentStream: vi.fn() },
      };
    });

    const action = createGeminiAction({
      apiKey: 'test-key',
      baseURL: 'https://example.test',
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    expect(MockGoogleGenAI).toHaveBeenCalledTimes(1);
    expect(MockGoogleGenAI).toHaveBeenCalledWith({
      apiKey: 'test-key',
      httpOptions: { baseUrl: 'https://example.test' },
    });

    await action({ input: 1 });
    await action({ input: 2 });
    expect(MockGoogleGenAI).toHaveBeenCalledTimes(1);
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it('constructs a client with no arguments when apiKey and baseURL are omitted', () => {
    createGeminiAction({
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    expect(MockGoogleGenAI).toHaveBeenCalledWith({});
  });

  it('uses an injected client and does not construct GoogleGenAI', async () => {
    const { client, generateContent } = mockClient();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    await action({});
    expect(MockGoogleGenAI).not.toHaveBeenCalled();
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('sends maxOutputTokens and omits temperature unless provided', async () => {
    const { client, generateContent } = mockClient();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      maxTokens: 64,
      onResponse: () => undefined,
    });

    await action({});

    const [body] = generateContent.mock.calls[0] ?? [];
    expect(body).toEqual({
      model: 'gemini-flash-latest',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      config: { maxOutputTokens: 64 },
    });
    expect(body.config).not.toHaveProperty('temperature');
  });

  it('omits config when no generation options are set', async () => {
    const { client, generateContent } = mockClient();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    await action({});
    expect(generateContent.mock.calls[0]?.[0]).toEqual({
      model: 'gemini-flash-latest',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
  });

  it('forwards temperature and systemInstruction when provided', async () => {
    const { client, generateContent } = mockClient();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      system: 'Be brief.',
      temperature: 0.2,
      onResponse: () => undefined,
    });

    await action({});
    expect(generateContent.mock.calls[0]?.[0].config).toEqual({
      systemInstruction: 'Be brief.',
      temperature: 0.2,
    });
  });

  it('forwards ctx.signal as config.abortSignal and omits it when ctx is missing', async () => {
    const { client, generateContent } = mockClient();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    const controller = new AbortController();
    const ctx: ActionContext = { signal: controller.signal, triggerId: 't1' };

    await action({}, ctx);
    expect(generateContent.mock.calls[0]).toHaveLength(1);
    expect(generateContent.mock.calls[0]?.[0].config).toEqual({ abortSignal: controller.signal });

    await action({});
    expect(generateContent.mock.calls[1]?.[0]).not.toHaveProperty('config');
  });

  it('maps usage, finishReason, model, and raw onto onResponse', async () => {
    const response = responseOf({
      parts: [{ text: 'done' }],
      finishReason: 'STOP',
      modelVersion: 'gemini-flash-latest',
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
    });
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(response),
    });

    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse,
    });

    const state = { out: '' };
    await action(state);

    expect(onResponse).toHaveBeenCalledWith(
      {
        text: 'done',
        data: 'done',
        usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
        finishReason: 'STOP',
        model: 'gemini-flash-latest',
        raw: response,
      },
      state,
    );
  });

  it('sums total tokens when the API omits totalTokenCount', async () => {
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(
        responseOf({
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
        }),
      ),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse,
    });

    await action({});
    expect(onResponse.mock.calls[0]?.[0].usage).toEqual({
      promptTokens: 3,
      completionTokens: 1,
      totalTokens: 4,
    });
  });

  it('skips thought parts and uses an empty string when no visible text remains', async () => {
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(
        responseOf({
          parts: [{ thought: true, text: 'secret' }, { text: 'visible' }],
        }),
      ),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse,
    });

    await action({});
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({ text: 'visible', data: 'visible' });

    const empty = mockClient({
      generateContent: vi.fn().mockResolvedValue(
        responseOf({
          parts: [{ thought: true, text: 'secret' }],
          finishReason: null,
          modelVersion: null,
        }),
      ),
    });
    const onEmpty = vi.fn();
    const emptyAction = createGeminiAction({
      client: empty.client,
      model: 'gemini-2.5-pro',
      prompt: () => 'hi',
      onResponse: onEmpty,
    });
    await emptyAction({});
    expect(onEmpty.mock.calls[0]?.[0]).toMatchObject({
      text: '',
      data: '',
      finishReason: null,
      model: 'gemini-2.5-pro',
    });
  });

  it('uses a string text field when the response has no candidate parts', async () => {
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(
        responseOf({
          parts: null,
          text: 'from-getter',
        }),
      ),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse,
    });

    await action({});
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({ text: 'from-getter' });
  });

  it('sends JSON Schema as responseJsonSchema and does not send schemaName', async () => {
    const schema = {
      type: 'object',
      properties: { tasks: { type: 'array', items: { type: 'string' } } },
    };
    const { client, generateContent } = mockClient({
      generateContent: vi
        .fn()
        .mockResolvedValue(responseOf({ parts: [{ text: '{"tasks":["a"]}' }] })),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction<{ email: string }, { tasks: string[] }>({
      client,
      prompt: (state) => state.email,
      schema,
      schemaName: 'ignored-name',
      onResponse,
    });

    await action({ email: 'do a thing' });

    expect(generateContent.mock.calls[0]?.[0].config).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
    });
    expect(JSON.stringify(generateContent.mock.calls[0]?.[0])).not.toContain('ignored-name');
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
      text: '{"tasks":["a"]}',
      data: { tasks: ['a'] },
    });
  });

  it('validates Zod-like schemas in JSON mode when toJSONSchema is unavailable', async () => {
    const schema = {
      safeParse: (data: unknown) =>
        typeof data === 'object' && data !== null && data !== undefined && 'n' in data
          ? { success: true as const, data: data as { n: number } }
          : { success: false as const },
    };
    const { client, generateContent } = mockClient({
      generateContent: vi.fn().mockResolvedValue(responseOf({ parts: [{ text: '{"n":7}' }] })),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      schema,
      onResponse,
    });

    await action({});
    expect(generateContent.mock.calls[0]?.[0].config).toEqual({
      responseMimeType: 'application/json',
    });
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({ data: { n: 7 } });
  });

  it('sends zod.toJSONSchema output as responseJsonSchema and still safeParses', async () => {
    const converted = { type: 'object', properties: { n: { type: 'number' } } };
    zodState.toJSONSchema = () => converted;
    const schema = {
      safeParse: (data: unknown) => ({ success: true as const, data }),
    };
    const { client, generateContent } = mockClient({
      generateContent: vi.fn().mockResolvedValue(responseOf({ parts: [{ text: '{"n":7}' }] })),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      schema,
      onResponse,
    });

    await action({});
    expect(generateContent.mock.calls[0]?.[0].config).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: converted,
    });
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({ data: { n: 7 } });
  });

  it('throws when a Zod-like schema rejects the response', async () => {
    const schema = {
      safeParse: () => ({ success: false as const, error: 'bad' }),
    };
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(responseOf({ parts: [{ text: '{}' }] })),
    });
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      schema,
      onResponse: () => undefined,
    });

    await expect(action({})).rejects.toThrow('response failed schema validation');
  });

  it('throws when structured output is not valid JSON', async () => {
    const { client } = mockClient({
      generateContent: vi.fn().mockResolvedValue(responseOf({ parts: [{ text: 'nope' }] })),
    });
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      schema: { type: 'object' },
      onResponse: () => undefined,
    });

    await expect(action({})).rejects.toThrow('response was not valid JSON');
  });

  it('streams deltas and concatenates the final text', async () => {
    const { client, generateContent, generateContentStream } = mockClient({
      generateContentStream: vi.fn().mockResolvedValue(
        streamOf([
          {
            candidates: [{ content: { parts: [{ text: 'Hel' }] } }],
            modelVersion: 'gemini-flash-latest',
          },
          {
            candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
          },
          {
            candidates: [{}],
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 },
          },
        ]),
      ),
    });
    const onDelta = vi.fn();
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onDelta,
      onResponse,
    });

    const controller = new AbortController();
    await action({}, { signal: controller.signal, triggerId: 'stream' });

    expect(generateContent).not.toHaveBeenCalled();
    expect(generateContentStream.mock.calls[0]?.[0]).toEqual({
      model: 'gemini-flash-latest',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      config: { abortSignal: controller.signal },
    });
    expect(onDelta.mock.calls.map((call) => call[0])).toEqual(['Hel', 'lo']);
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
      text: 'Hello',
      data: 'Hello',
      finishReason: 'STOP',
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    });
  });

  it('parses structured JSON after streaming', async () => {
    const { client } = mockClient({
      generateContentStream: vi.fn().mockResolvedValue(
        streamOf([
          { candidates: [{ content: { parts: [{ text: '{"ok":' }] } }] },
          {
            candidates: [{ content: { parts: [{ text: 'true}' }] }, finishReason: 'STOP' }],
          },
        ]),
      ),
    });
    const onResponse = vi.fn();
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      schema: { type: 'object' },
      onDelta: () => undefined,
      onResponse,
    });

    await action({});
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
      text: '{"ok":true}',
      data: { ok: true },
    });
  });

  it('throws when streaming does not return an async iterable', async () => {
    const { client } = mockClient({
      generateContentStream: vi.fn().mockResolvedValue({ not: 'a stream' }),
    });
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onDelta: () => undefined,
      onResponse: () => undefined,
    });

    await expect(action({})).rejects.toThrow('expected a streaming response');
  });

  it('propagates SDK errors', async () => {
    const { client } = mockClient({
      generateContent: vi.fn().mockRejectedValue(new Error('rate limited')),
    });
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    await expect(action({})).rejects.toThrow('rate limited');
  });

  it('propagates abort errors', async () => {
    const abortError = new DOMException('Aborted', 'AbortError');
    const { client } = mockClient({
      generateContent: vi.fn().mockRejectedValue(abortError),
    });
    const action = createGeminiAction({
      client,
      prompt: () => 'hi',
      onResponse: () => undefined,
    });

    await expect(action({}, { signal: new AbortController().signal, triggerId: 't' })).rejects.toBe(
      abortError,
    );
  });
});
