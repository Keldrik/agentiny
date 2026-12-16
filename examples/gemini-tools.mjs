// Managed tool-calling agent using @agentiny/core 0.11.0 + @agentiny/gemini 0.3.0.
//
// Run (requires GOOGLE_API_KEY or GEMINI_API_KEY, and `npm run build`):
//   node examples/gemini-tools.mjs

import { Agent } from '../packages/core/dist/index.js';
import { createGeminiAction, defineGeminiTool } from '../packages/gemini/dist/index.js';

const getOrderStatus = defineGeminiTool({
  name: 'getOrderStatus',
  description: 'Fetch the current shipping status for an order ID.',
  parameters: {
    type: 'object',
    properties: {
      orderId: { type: 'string', description: 'Order identifier, e.g. ORD-42' },
    },
    required: ['orderId'],
  },
  execute: async ({ orderId }) => ({
    orderId,
    status: 'out_for_delivery',
    carrier: 'DHL',
  }),
});

const agent = new Agent({
  initialState: { question: '', answer: '' },
  onError: (err) => console.error('[error]', err.message),
});

const answerQuestion = createGeminiAction({
  system: 'You are a concise support assistant. Always use tools for order status questions.',
  prompt: (state) => state.question,
  tools: [getOrderStatus],
  maxToolRounds: 5,
  onToolCall: (call) => console.log(`[tool] calling ${call.name}(${JSON.stringify(call.args)})`),
  onResponse: (result, _state, ctx) => {
    ctx?.updateState?.({ answer: result.text });
  },
});

agent.when((state) => state.question.length > 0 && !state.answer, [answerQuestion], {
  id: 'support-responder',
  fireOn: 'edge',
});

await agent.start();
agent.updateState({ question: 'Can you check the status of order ORD-42?' });
await agent.settle();
console.log('Answer:', agent.getState().answer);
await agent.stop();
