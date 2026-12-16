// Event-driven structured extraction & chained trigger pipeline using
// @agentiny/core 0.11.0 + @agentiny/gemini 0.3.0.
//
// Run (requires GOOGLE_API_KEY or GEMINI_API_KEY, and `npm run build`):
//   node examples/gemini-pipeline.mjs

import { Agent } from '../packages/core/dist/index.js';
import { createGeminiAction } from '../packages/gemini/dist/index.js';
import { withRetry, withTimeout } from '../packages/utils/dist/index.js';

const agent = new Agent({
  initialState: { tasks: [], summary: '' },
  hooks: {
    onTriggerFire: ({ triggerId, fireCount }) =>
      console.log(`[hook] trigger ${triggerId} fired (#${fireCount})`),
  },
  onError: (err) => console.error('[error]', err.message),
});

const extractTasks = withTimeout(
  withRetry(
    createGeminiAction({
      thinking: { budget: 0 },
      prompt: (_state, ctx) => `Extract concrete action items from:\n${ctx?.payload?.email ?? ''}`,
      schema: {
        type: 'object',
        properties: {
          tasks: { type: 'array', items: { type: 'string' } },
        },
        required: ['tasks'],
      },
      onResponse: (result, _state, ctx) => {
        ctx?.updateState?.({ tasks: result.data.tasks });
      },
    }),
    { attempts: 2, delay: 500 },
  ),
  { ms: 15_000 },
);

agent.on('email-received', [extractTasks], { id: 'extract-tasks' });

agent.when(
  (state) => state.tasks.length > 0 && !state.summary,
  [
    (state, ctx) => {
      ctx?.updateState?.({
        summary: `Found ${state.tasks.length} task(s): ${state.tasks.join('; ')}`,
      });
    },
  ],
  { id: 'format-summary', fireOn: 'edge' },
);

await agent.start();
agent.emitEvent('email-received', {
  email: 'Hi team, please ship the release notes by Friday and update the staging key.',
});
await agent.settle();
console.log(agent.getState().summary);
await agent.stop();
