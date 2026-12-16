# agentiny

Build reactive agents in TypeScript with state, triggers, conditions, and actions.

Zero runtime dependencies in core. Full TypeScript support. Designed for in-process automation, event-driven pipelines, and AI-assisted actions with first-class Google Gemini, OpenAI, and Anthropic adapters.

```typescript
import { Agent } from '@agentiny/core';

const agent = new Agent({ initialState: { count: 0 } });

agent.when(
  (state) => state.count > 5,
  [(state) => console.log('Milestone reached:', state.count)],
  { fireOn: 'edge' },
);

await agent.start();
agent.setState({ count: 10 });
await agent.settle();
await agent.stop();
```

## Packages

| Package                                       | Purpose                                                      | Version |
| --------------------------------------------- | ------------------------------------------------------------ | ------- |
| **[@agentiny/core](packages/core)**           | Zero-dependency trigger-condition-action reactive engine     | 0.11.0  |
| **[@agentiny/gemini](packages/gemini)**       | Google Gemini adapter (`@google/genai`, tools, multimodal)   | 0.3.0   |
| **[@agentiny/utils](packages/utils)**         | Abort-aware retry, timeout, and Zod/guard validation helpers | 0.2.0   |
| **[@agentiny/openai](packages/openai)**       | OpenAI Chat Completions adapter                              | 0.2.0   |
| **[@agentiny/anthropic](packages/anthropic)** | Anthropic Claude Messages adapter                            | 0.2.0   |

## Why agenTiny?

- **Zero dependencies in `@agentiny/core`** — no graph DSL, no worker server, no database required.
- **In-process reactive primitives** — `when` (level or edge-triggered), `once`, `on` (signals & queued message payloads), `every`, `at`, `debounce`, `cooldown`, `settle()`, and `waitFor()`.
- **First-class Gemini support** — structured output with automatic Zod type inference, streaming, tool/function calling, multimodal parts, thinking controls, and Google Search grounding on the official `@google/genai` SDK.
- **Debuggable out of the box** — lifecycle `hooks`, `getTriggerStats()`, and `inspect()`.

## Quick Start

### Install core + Gemini

```bash
npm install @agentiny/core @agentiny/gemini @google/genai
```

### Build a reactive Gemini agent

```typescript
import { Agent } from '@agentiny/core';
import { createGeminiAction, defineGeminiTool } from '@agentiny/gemini';

interface SupportState {
  reply?: string;
}

const lookupOrder = defineGeminiTool({
  name: 'lookupOrder',
  description: 'Look up an order status by ID',
  parameters: {
    type: 'object',
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
  },
  execute: async ({ orderId }: { orderId: string }) => ({
    orderId,
    status: 'shipped',
    eta: 'tomorrow',
  }),
});

const respond = createGeminiAction<SupportState, string, { question: string }>({
  apiKey: process.env.GOOGLE_API_KEY,
  prompt: (_state, ctx) => ctx?.payload?.question ?? '',
  tools: [lookupOrder],
  onResponse: (result, _state, ctx) => {
    ctx?.updateState?.({ reply: result.text });
  },
});

const agent = new Agent<SupportState>({ initialState: {} });
agent.on<{ question: string }>('support', [respond]);

await agent.start();
agent.emitEvent('support', { question: 'Where is order #42?' });
await agent.settle();
console.log(agent.getState().reply);
await agent.stop();
```

### Schedule actions on time

`every(interval, ...)` fires repeatedly. The interval is either milliseconds or a
duration string (`ms`, `s`, `m`, `h`, `d`). `at(time, ...)` fires at a wall-clock time
in the host's local timezone — `"HH:MM"` (24h) or `"9:30pm"` / `"9:30 AM"` (12h);
repeats daily, or pass `{ once: true }` for a single-shot.

```typescript
agent.every('2h', [refreshFeed]);
agent.every('5s', [poll], { immediate: true });
agent.at('21:30', [sendDailyReport]);
agent.at('00:00', [resetCounters], { once: true });
```

## Core Concepts

- **Triggers** decide when an agent should act — state checks (`when`/`once`, level or `'edge'`), named events (`on` + `emitEvent` with optional queued payloads), or schedules (`every`/`at`), with `delay`, `debounce`, `cooldown`, `priority`, and `maxFires`.
- **Conditions** add extra guards before actions run.
- **Actions** receive `(state, ctx)` with `ctx.signal`, `ctx.payload`, `ctx.updateState`, `ctx.setState`, and `ctx.emitEvent`.
- **Observability** via `hooks`, `getTriggerStats(id)`, and `inspect()`.
- **`settle()`** waits for cascading trigger/action chains to finish.
- **`waitFor(predicate)`** resolves with the state once a specific condition is met.

## Documentation & Examples

- **[Core README](packages/core/README.md)** — Full core package documentation
- **[Gemini README](packages/gemini/README.md)** — Google Gemini adapter (tools, multimodal, thinking, grounding)
- **[Utils README](packages/utils/README.md)** — Abort-aware retry, timeout, and validation helpers
- **[OpenAI README](packages/openai/README.md)** — OpenAI integration
- **[Anthropic README](packages/anthropic/README.md)** — Anthropic integration
- **[CHANGELOG.md](CHANGELOG.md)** — Release history
- **[examples/](examples)** — Runnable demos (`triggers-demo.mjs`, `gemini-pipeline.mjs`, `gemini-tools.mjs`)

## Development

Use Node.js **22.12+** and npm **10+**. Node.js 24 is recommended (`.nvmrc`).

```bash
git clone https://github.com/keldrik/agentiny.git
cd agentiny
npm ci
npm run check
```

Common commands:

```bash
npm run typecheck
npm run lint
npm run lint:fix
npm run format
npm run format:write
npm run build
npm test
npm run test:smoke
```

Linting uses **oxlint** and formatting uses **oxfmt**. `npm run check` runs the
same lint, formatting, type, test, build, and package-export checks as CI. Tests
use mocked AI clients and do not require API keys.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workspace layout, individual
package commands, editor setup, and dependency workflow.

## License

MIT — See [LICENSE](LICENSE).
