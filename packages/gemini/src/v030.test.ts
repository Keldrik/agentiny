import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '@agentiny/core';
import type { ActionContext } from '@agentiny/core';
import { createGeminiAction, defineGeminiTool } from './index';
import type { GeminiCompatibleClient, ZodLikeSchema } from './types';

const { zodState } = vi.hoisted(() => {
  const zodState: { toJSONSchema?: ReturnType<typeof vi.fn> } = {};
  return { zodState };
});

vi.mock('zod', () => ({
  get toJSONSchema() {
    return zodState.toJSONSchema;
  },
}));

function mockClient(overrides?: {
  generateContent?: ReturnType<typeof vi.fn>;
  generateContentStream?: ReturnType<typeof vi.fn>;
}): {
  client: GeminiCompatibleClient;
  generateContent: ReturnType<typeof vi.fn>;
  generateContentStream: ReturnType<typeof vi.fn>;
} {
  const generateContent =
    overrides?.generateContent ??
    vi.fn().mockResolvedValue({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      modelVersion: 'gemini-flash-latest',
    });
  const generateContentStream = overrides?.generateContentStream ?? vi.fn();
  return {
    client: { models: { generateContent, generateContentStream } },
    generateContent,
    generateContentStream,
  };
}

async function* streamOf(
  chunks: Array<Record<string, unknown>>,
): AsyncGenerator<Record<string, unknown>> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe('@agentiny/gemini 0.3.0 features', () => {
  beforeEach(() => {
    zodState.toJSONSchema = undefined;
  });

  describe('Zod type inference, schema caching & rich error diagnostics', () => {
    it('infers TParsed from a Zod-like schema without explicit generic arguments', async () => {
      const TaskSchema: ZodLikeSchema<{ tasks: string[] }> = {
        safeParse: (data) => {
          if (typeof data === 'object' && data !== null && 'tasks' in data) {
            return { success: true, data: data as { tasks: string[] } };
          }
          return {
            success: false,
            error: { issues: [{ path: ['tasks'], message: 'Expected array' }] },
          };
        },
      };

      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: '{"tasks":["ship"]}' }] },
              finishReason: 'STOP',
            },
          ],
          modelVersion: 'gemini-flash-latest',
        }),
      });

      const state: { email: string; tasks?: string[] } = { email: 'ship it' };
      // No explicit generic parameters: result.data.tasks must type-check!
      const action = createGeminiAction({
        client,
        prompt: (s: typeof state) => s.email,
        schema: TaskSchema,
        onResponse: (result, s) => {
          const firstTask: string | undefined = result.data.tasks[0];
          s.tasks = firstTask ? [firstTask] : [];
        },
      });

      await action(state);
      expect(state.tasks).toEqual(['ship']);
    });

    it('caches zod.toJSONSchema conversion once per action factory', async () => {
      const toJSONSchema = vi
        .fn()
        .mockReturnValue({ type: 'object', properties: { n: { type: 'number' } } });
      zodState.toJSONSchema = toJSONSchema;

      const schema: ZodLikeSchema<{ n: number }> = {
        safeParse: (data) => ({ success: true, data: data as { n: number } }),
      };

      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            { content: { role: 'model', parts: [{ text: '{"n":1}' }] }, finishReason: 'STOP' },
          ],
        }),
      });

      const action = createGeminiAction({
        client,
        prompt: () => 'hi',
        schema,
        onResponse: () => undefined,
      });

      await action({});
      await action({});
      await action({});

      expect(toJSONSchema).toHaveBeenCalledTimes(1);
    });

    it('includes Zod issue details and cause on validation failure', async () => {
      const zodError = { issues: [{ path: ['tasks', 0], message: 'Expected string' }] };
      const schema: ZodLikeSchema<{ tasks: string[] }> = {
        safeParse: () => ({ success: false, error: zodError }),
      };

      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: '{"tasks":[123]}' }] },
              finishReason: 'STOP',
            },
          ],
        }),
      });

      const action = createGeminiAction({
        client,
        prompt: () => 'hi',
        schema,
        onResponse: () => undefined,
      });

      try {
        await action({});
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain('tasks.0: Expected string');
        expect((err as Error & { cause?: unknown }).cause).toBe(zodError);
      }
    });

    it('includes finishReason when truncated JSON fails to parse', async () => {
      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: '{"tasks":[' }] },
              finishReason: 'MAX_TOKENS',
            },
          ],
        }),
      });

      const action = createGeminiAction({
        client,
        prompt: () => 'hi',
        schema: { type: 'object' },
        onResponse: () => undefined,
      });

      await expect(action({})).rejects.toThrow('finishReason: MAX_TOKENS');
    });
  });

  describe('ActionContext forwarding & async prompt builders', () => {
    it('forwards ctx to prompt, system, onDelta, and onResponse and supports async builders', async () => {
      const { client, generateContentStream } = mockClient({
        generateContentStream: vi
          .fn()
          .mockResolvedValue(
            streamOf([
              { candidates: [{ content: { parts: [{ text: 'hi ' }] } }] },
              { candidates: [{ content: { parts: [{ text: 'there' }] }, finishReason: 'STOP' }] },
            ]),
          ),
      });

      const seen: string[] = [];
      const action = createGeminiAction<{ reply?: string }, string, { text: string }>({
        client,
        system: async (_s, ctx) => `trigger=${ctx?.triggerId}`,
        prompt: async (_s, ctx) => `user said: ${ctx?.payload?.text}`,
        onDelta: (delta, _s, ctx) => {
          seen.push(`delta:${delta}:${ctx?.triggerId}`);
        },
        onResponse: (result, state, ctx) => {
          seen.push(`resp:${result.text}:${ctx?.payload?.text}`);
          state.reply = result.text;
        },
      });

      const ctx: ActionContext<{ text: string }, { reply?: string }> = {
        signal: new AbortController().signal,
        triggerId: 'chat-listener',
        payload: { text: 'ping' },
      };

      const state: { reply?: string } = {};
      await action(state, ctx);

      expect(generateContentStream.mock.calls[0]?.[0]).toMatchObject({
        contents: [{ role: 'user', parts: [{ text: 'user said: ping' }] }],
        config: { systemInstruction: 'trigger=chat-listener' },
      });
      expect(seen).toEqual([
        'delta:hi :chat-listener',
        'delta:there:chat-listener',
        'resp:hi there:ping',
      ]);
      expect(state.reply).toBe('hi there');
    });
  });

  describe('Multimodal parts, thinking, Google Search, config passthrough & blockReason', () => {
    it('accepts multimodal Part[] from prompt and messages', async () => {
      const { client, generateContent } = mockClient();
      const action = createGeminiAction<{ imageBase64: string }>({
        client,
        prompt: (s) => [
          { text: 'Describe this image' },
          { inlineData: { mimeType: 'image/png', data: s.imageBase64 } },
        ],
        onResponse: () => undefined,
      });

      await action({ imageBase64: 'AAAA' });
      expect(generateContent.mock.calls[0]?.[0].contents).toEqual([
        {
          role: 'user',
          parts: [
            { text: 'Describe this image' },
            { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
          ],
        },
      ]);
    });

    it('sends thinkingConfig, returns result.thoughts, and maps thoughtsTokens & cachedTokens', async () => {
      const { client, generateContent } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'step 1... ' }, { text: 'Final answer' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            thoughtsTokenCount: 20,
            cachedContentTokenCount: 8,
            totalTokenCount: 35,
          },
          modelVersion: 'gemini-2.5-flash',
        }),
      });

      const onResponse = vi.fn();
      const action = createGeminiAction({
        client,
        prompt: () => 'solve',
        thinking: { budget: 1024, level: 'MEDIUM', includeThoughts: true },
        onResponse,
      });

      await action({});
      expect(generateContent.mock.calls[0]?.[0].config).toEqual({
        thinkingConfig: {
          thinkingBudget: 1024,
          thinkingLevel: 'MEDIUM',
          includeThoughts: true,
        },
      });
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
        text: 'Final answer',
        thoughts: 'step 1... ',
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          thoughtsTokens: 20,
          cachedTokens: 8,
          totalTokens: 35,
        },
      });
    });

    it('enables googleSearch grounding, merges config passthrough, and exposes groundingMetadata & blockReason', async () => {
      const groundingMetadata = { webSearchQueries: ['agentiny'], groundingChunks: [] };
      const { client, generateContent } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'grounded' }] },
              finishReason: 'STOP',
              groundingMetadata,
            },
          ],
          promptFeedback: { blockReason: 'SAFETY' },
        }),
      });

      const onResponse = vi.fn();
      const action = createGeminiAction({
        client,
        prompt: () => 'news',
        googleSearch: true,
        temperature: 0.4,
        config: {
          topP: 0.9,
          seed: 7,
          temperature: 0.99, // explicit adapter option takes precedence
        },
        onResponse,
      });

      await action({});
      expect(generateContent.mock.calls[0]?.[0].config).toEqual({
        topP: 0.9,
        seed: 7,
        temperature: 0.4,
        tools: [{ googleSearch: {} }],
      });
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
        text: 'grounded',
        groundingMetadata,
        blockReason: 'SAFETY',
      });
    });

    it('aborts mid-stream when ctx.signal aborts during onDelta', async () => {
      const controller = new AbortController();
      const { client } = mockClient({
        generateContentStream: vi
          .fn()
          .mockResolvedValue(
            streamOf([
              { candidates: [{ content: { parts: [{ text: 'one' }] } }] },
              { candidates: [{ content: { parts: [{ text: 'two' }] } }] },
            ]),
          ),
      });

      const deltas: string[] = [];
      const action = createGeminiAction({
        client,
        prompt: () => 'stream',
        onDelta: (d) => {
          deltas.push(d);
          controller.abort(new Error('user cancelled'));
        },
        onResponse: () => undefined,
      });

      await expect(action({}, { signal: controller.signal, triggerId: 's' })).rejects.toThrow(
        'user cancelled',
      );
      expect(deltas).toEqual(['one']);
    });
  });

  describe('Tool / function calling', () => {
    it('returns toolCalls on result when tools omit execute (single-turn reactive mode)', async () => {
      const { client, generateContent } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { id: 'c1', name: 'lookup', args: { id: 9 } } }],
              },
              finishReason: 'STOP',
            },
          ],
        }),
      });

      const onResponse = vi.fn();
      const action = createGeminiAction({
        client,
        prompt: () => 'find 9',
        tools: [
          {
            name: 'lookup',
            description: 'Look up record',
            parameters: { type: 'object', properties: { id: { type: 'number' } } },
          },
        ],
        onResponse,
      });

      await action({});
      expect(generateContent).toHaveBeenCalledTimes(1);
      expect(generateContent.mock.calls[0]?.[0].config.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: 'lookup',
              description: 'Look up record',
              parametersJsonSchema: { type: 'object', properties: { id: { type: 'number' } } },
            },
          ],
        },
      ]);
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
        text: '',
        toolCalls: [{ id: 'c1', name: 'lookup', args: { id: 9 } }],
      });
    });

    it('runs a managed multi-round tool loop, preserving thoughtSignature and aggregating usage', async () => {
      const round1ModelParts = [
        { thought: true, text: 'need weather', thoughtSignature: 'sig-abc' },
        { functionCall: { id: 'call-1', name: 'getWeather', args: { city: 'Berlin' } } },
      ];

      const generateContent = vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [
            { content: { role: 'model', parts: round1ModelParts }, finishReason: 'STOP' },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        })
        .mockResolvedValueOnce({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Berlin is 20C and sunny.' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 8, totalTokenCount: 33 },
        });

      const { client } = mockClient({ generateContent });
      const hookEvents: string[] = [];

      const weatherTool = defineGeminiTool({
        name: 'getWeather',
        description: 'Get weather by city',
        parameters: {
          safeParse: (data: unknown) => ({
            success: true as const,
            data: data as { city: string },
          }),
        },
        execute: async (args) => `${args.city}: 20C sunny`, // non-object output -> wrapped as { output }
      });

      const onResponse = vi.fn();
      const action = createGeminiAction({
        client,
        prompt: () => 'Weather in Berlin?',
        tools: [weatherTool],
        onToolCall: (call) => {
          hookEvents.push(`call:${call.name}`);
        },
        onToolResult: (call, out) => {
          hookEvents.push(`res:${call.name}:${String(out)}`);
        },
        onResponse,
      });

      await action({});

      expect(generateContent).toHaveBeenCalledTimes(2);
      // Second call must include the exact raw model content (with thoughtSignature) + user functionResponse
      const secondCallContents = generateContent.mock.calls[1]?.[0].contents;
      expect(secondCallContents).toEqual([
        { role: 'user', parts: [{ text: 'Weather in Berlin?' }] },
        { role: 'model', parts: round1ModelParts },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'getWeather',
                response: { output: 'Berlin: 20C sunny' },
              },
            },
          ],
        },
      ]);
      expect(hookEvents).toEqual(['call:getWeather', 'res:getWeather:Berlin: 20C sunny']);
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
        text: 'Berlin is 20C and sunny.',
        toolCalls: [{ id: 'call-1', name: 'getWeather', args: { city: 'Berlin' } }],
        usage: { promptTokens: 35, completionTokens: 13, totalTokens: 48 },
      });
    });

    it('returns { error } to Gemini by default on tool error, and rethrows when toolErrorBehavior is "throw"', async () => {
      const generateContent = vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'flaky', args: {} } }],
              },
              finishReason: 'STOP',
            },
          ],
        })
        .mockResolvedValueOnce({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'recovered' }] }, finishReason: 'STOP' },
          ],
        });

      const { client } = mockClient({ generateContent });
      const onResponse = vi.fn();
      const recoverAction = createGeminiAction({
        client,
        prompt: () => 'run',
        tools: [
          {
            name: 'flaky',
            execute: () => {
              throw new Error('db offline');
            },
          },
        ],
        onResponse,
      });

      await recoverAction({});
      expect(generateContent.mock.calls[1]?.[0].contents[2]).toEqual({
        role: 'user',
        parts: [{ functionResponse: { name: 'flaky', response: { error: 'db offline' } } }],
      });
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({ text: 'recovered' });

      // Now verify toolErrorBehavior: 'throw'
      const throwingClient = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ functionCall: { name: 'flaky', args: {} } }] },
              finishReason: 'STOP',
            },
          ],
        }),
      });
      const throwAction = createGeminiAction({
        client: throwingClient.client,
        prompt: () => 'run',
        toolErrorBehavior: 'throw',
        tools: [
          {
            name: 'flaky',
            execute: () => {
              throw new Error('fatal tool failure');
            },
          },
        ],
        onResponse: () => undefined,
      });

      await expect(throwAction({})).rejects.toThrow('fatal tool failure');
    });

    it('throws when maxToolRounds is exceeded', async () => {
      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: { role: 'model', parts: [{ functionCall: { name: 'loop', args: {} } }] },
              finishReason: 'STOP',
            },
          ],
        }),
      });

      const action = createGeminiAction({
        client,
        prompt: () => 'loop forever',
        maxToolRounds: 2,
        tools: [{ name: 'loop', execute: () => ({ ok: true }) }],
        onResponse: () => undefined,
      });

      await expect(action({})).rejects.toThrow('exceeded maxToolRounds (2)');
    });

    it('supports streaming with managed tool execution', async () => {
      const generateContentStream = vi
        .fn()
        .mockResolvedValueOnce(
          streamOf([
            { candidates: [{ content: { parts: [{ text: 'Checking... ' }] } }] },
            {
              candidates: [
                {
                  content: {
                    parts: [{ functionCall: { name: 'ping', args: { host: 'local' } } }],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ]),
        )
        .mockResolvedValueOnce(
          streamOf([
            { candidates: [{ content: { parts: [{ text: 'Done!' }] }, finishReason: 'STOP' }] },
          ]),
        );

      const { client } = mockClient({ generateContentStream });
      const deltas: string[] = [];
      const onResponse = vi.fn();

      const action = createGeminiAction({
        client,
        prompt: () => 'ping local',
        tools: [{ name: 'ping', execute: () => ({ up: true }) }],
        onDelta: (d) => {
          deltas.push(d);
        },
        onResponse,
      });

      await action({});
      expect(generateContentStream).toHaveBeenCalledTimes(2);
      expect(deltas).toEqual(['Checking... ', 'Done!']);
      expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
        text: 'Done!',
        toolCalls: [{ name: 'ping', args: { host: 'local' } }],
      });
    });
  });

  describe('integration with @agentiny/core Agent', () => {
    it('chains event-driven Gemini action to downstream edge trigger via ctx.updateState', async () => {
      interface ChatState {
        reply?: string;
        notified: boolean;
      }

      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Hello back!' }] }, finishReason: 'STOP' },
          ],
        }),
      });

      const agent = new Agent<ChatState>({
        initialState: { notified: false },
      });

      // Downstream trigger registered FIRST with higher priority — relies on ctx.updateState
      agent.when(
        (s) => Boolean(s.reply),
        [
          (_s, ctx) => {
            ctx?.updateState?.({ notified: true });
          },
        ],
        { fireOn: 'edge', priority: 10 },
      );

      const chatAction = createGeminiAction<ChatState, string, { text: string }>({
        client,
        prompt: (_s, ctx) => ctx?.payload?.text ?? '',
        onResponse: (result, _s, ctx) => {
          ctx?.updateState?.({ reply: result.text });
        },
      });

      agent.on<{ text: string }>('chat', [chatAction]);

      await agent.start();
      await agent.settle();
      agent.emitEvent('chat', { text: 'Hi Gemini!' });
      await agent.settle();
      await agent.stop();

      expect(agent.getState()).toEqual({
        reply: 'Hello back!',
        notified: true,
      });
    });
  });

  describe('additional edge cases & tool/multimodal coverage', () => {
    it('validates maxToolRounds eagerly at factory time', () => {
      const { client } = mockClient();
      expect(() =>
        createGeminiAction({ client, prompt: () => 'hi', maxToolRounds: 0, onResponse: () => {} }),
      ).toThrow('maxToolRounds must be a positive integer');
      expect(() =>
        createGeminiAction({
          client,
          prompt: () => 'hi',
          maxToolRounds: 1.5,
          onResponse: () => {},
        }),
      ).toThrow('maxToolRounds must be a positive integer');
    });

    it('converts Zod tool parameters via toJSONSchema and validates tool args in return and throw modes', async () => {
      zodState.toJSONSchema = vi.fn().mockReturnValue({
        type: 'object',
        properties: { count: { type: 'number' } },
        required: ['count'],
      });

      const paramSchema: ZodLikeSchema<{ count: number }> = {
        safeParse: (data) =>
          typeof data === 'object' &&
          data !== null &&
          typeof (data as { count?: unknown }).count === 'number'
            ? { success: true, data: data as { count: number } }
            : { success: false, error: { issues: [{ path: ['count'], message: 'not number' }] } },
      };

      const generateContent = vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'inc', args: { count: 'bad' } } }],
              },
              finishReason: 'STOP',
            },
          ],
        })
        .mockResolvedValueOnce({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'fixed' }] }, finishReason: 'STOP' },
          ],
        });

      const { client } = mockClient({ generateContent });
      const onToolResult = vi.fn();
      const execute = vi.fn();

      const action = createGeminiAction({
        client,
        prompt: () => 'inc',
        tools: [defineGeminiTool({ name: 'inc', parameters: paramSchema, execute })],
        onToolResult,
        onResponse: () => undefined,
      });

      await action({});
      expect(execute).not.toHaveBeenCalled();
      expect(generateContent.mock.calls[0]?.[0].config.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: 'inc',
              parametersJsonSchema: {
                type: 'object',
                properties: { count: { type: 'number' } },
                required: ['count'],
              },
            },
          ],
        },
      ]);
      expect(onToolResult).toHaveBeenCalledWith(
        { name: 'inc', args: { count: 'bad' } },
        { error: 'Invalid arguments for tool "inc"' },
        {},
      );

      // In 'throw' mode, invalid tool arguments reject immediately
      const throwClient = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'inc', args: { count: 'bad' } } }],
              },
            },
          ],
        }),
      });
      const throwAction = createGeminiAction({
        client: throwClient.client,
        prompt: () => 'inc',
        toolErrorBehavior: 'throw',
        tools: [defineGeminiTool({ name: 'inc', parameters: paramSchema, execute })],
        onResponse: () => undefined,
      });
      await expect(throwAction({})).rejects.toThrow('invalid arguments for tool "inc"');
    });

    it('always rethrows AbortError from tools even when toolErrorBehavior is "return"', async () => {
      const controller = new AbortController();
      const { client } = mockClient({
        generateContent: vi.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'slow', args: {} } }],
              },
            },
          ],
        }),
      });

      const action = createGeminiAction({
        client,
        prompt: () => 'go',
        toolErrorBehavior: 'return',
        tools: [
          {
            name: 'slow',
            execute: async (_args, _state, ctx) => {
              controller.abort();
              throw new DOMException(`aborted:${ctx?.signal.aborted}`, 'AbortError');
            },
          },
        ],
        onResponse: () => undefined,
      });

      await expect(action({}, { signal: controller.signal, triggerId: 't' })).rejects.toThrow(
        'aborted:true',
      );
    });

    it('handles unknown/unimplemented tool calls in a mixed batch and top-level functionCalls fallback', async () => {
      const generateContent = vi
        .fn()
        .mockResolvedValueOnce({
          functionCalls: [
            { name: 'known', args: {} },
            { name: 'ghost', args: {} },
          ],
        })
        .mockResolvedValueOnce({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' },
          ],
        });

      const { client } = mockClient({ generateContent });
      const action = createGeminiAction({
        client,
        prompt: () => 'run',
        tools: [{ name: 'known', execute: () => ({ ok: 1 }) }],
        onResponse: () => undefined,
      });

      await action({});
      expect(generateContent.mock.calls[1]?.[0].contents[2]).toEqual({
        role: 'user',
        parts: [
          { functionResponse: { name: 'known', response: { ok: 1 } } },
          {
            functionResponse: {
              name: 'ghost',
              response: { error: 'Tool "ghost" is not executable' },
            },
          },
        ],
      });
    });

    it('supports async multimodal messages, disables thoughts when includeThoughts is false, merges config.tools + tools + googleSearch, and sums all usage fields', async () => {
      const generateContent = vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: 'hidden thought' },
                  { functionCall: { name: 'lookup', args: {} } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 4,
            thoughtsTokenCount: 6,
            cachedContentTokenCount: 3,
            toolUsePromptTokenCount: 2,
            totalTokenCount: 22,
          },
        })
        .mockResolvedValueOnce({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'still hidden' }, { text: 'visible' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 20,
            candidatesTokenCount: 5,
            thoughtsTokenCount: 4,
            cachedContentTokenCount: 7,
            toolUsePromptTokenCount: 3,
            totalTokenCount: 32,
          },
        });

      const { client } = mockClient({ generateContent });
      const onResponse = vi.fn();

      const action = createGeminiAction({
        client,
        thinking: { budget: 0 },
        googleSearch: true,
        config: { tools: [{ codeExecution: {} }] },
        tools: [{ name: 'lookup', execute: () => ({ found: true }) }],
        messages: async () => [
          {
            role: 'user',
            content: [
              { text: 'Check file' },
              { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/doc.pdf' } },
            ],
          },
          { role: 'assistant', content: 'Checking.' },
        ],
        onResponse,
      });

      await action({});

      const firstReq = generateContent.mock.calls[0]?.[0];
      expect(firstReq.contents[0]).toEqual({
        role: 'user',
        parts: [
          { text: 'Check file' },
          { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/doc.pdf' } },
        ],
      });
      expect(firstReq.contents[1]).toEqual({ role: 'model', parts: [{ text: 'Checking.' }] });
      expect(firstReq.config.tools).toEqual([
        { codeExecution: {} },
        { functionDeclarations: [{ name: 'lookup' }] },
        { googleSearch: {} },
      ]);
      expect(firstReq.config.thinkingConfig).toEqual({ thinkingBudget: 0 });

      const result = onResponse.mock.calls[0]?.[0];
      expect(result.text).toBe('visible');
      expect(result).not.toHaveProperty('thoughts');
      expect(result.usage).toEqual({
        promptTokens: 30,
        completionTokens: 9,
        thoughtsTokens: 10,
        cachedTokens: 10,
        toolUsePromptTokens: 5,
        totalTokens: 54,
      });
    });
  });
});
