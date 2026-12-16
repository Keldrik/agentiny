# Changelog

All notable changes to the `agentiny` workspace packages are documented here.

## `@agentiny/core` 0.11.0

### Added
- **Richer `ActionContext` helpers**: `Agent` now populates `getState()`, `setState()`, `updateState()`, and `emitEvent()` on `ctx` so reusable actions (including LLM adapters) can schedule follow-up evaluation passes and emit events without closing over the `agent` instance.
- **Functional `updateState`**: `agent.updateState((prev) => partial)` alongside plain partial objects.
- **Reactivity & rate-control primitives on triggers**:
  - `fireOn: 'edge' | 'level'` (default `'level'`; `'edge'` fires only on `false -> true` transitions).
  - `debounce` (trailing-edge debounce; mutually exclusive with `delay`; honored by `settle()`).
  - `cooldown` (minimum gap in milliseconds between consecutive fires).
- **TypeScript overloads & options bags** on `when()`, `once()`, `on()`, `at()`, and `every()`, including custom `id`, `priority`, `delay`, `debounce`, `cooldown`, `maxFires`, and `fireOn`.
- **Observability**: optional `hooks` (`onStateChange`, `onTriggerCheck`, `onConditionFail`, `onTriggerFire`, `onActionStart`, `onActionEnd`) on `AgentConfig`, plus `agent.getTriggerStats(id)` and `agent.inspect()`.
- **Bounded event queues**: optional `maxEventQueueSize` and `onEventQueueOverflow` on `AgentConfig`.
- **Safe long scheduling**: `setLongTimeout()` chunks delays exceeding Node's 32-bit `setTimeout` limit (`MAX_TIMEOUT_MS`), and `parseInterval()` now also accepts `'d'` (days).
- Included missing `LICENSE` file in `@agentiny/core` and the repository root.

---

## `@agentiny/gemini` 0.3.0

### Added
- **Automatic Zod type inference**: `createGeminiAction` now infers `result.data` (`TParsed`) directly from Zod schemas without manual generic parameters.
- **`ActionContext` forwarding & async prompt builders**: `ctx` is forwarded to `prompt`, `messages`, `system`, `onDelta`, `onToolCall`, `onToolResult`, and `onResponse`, and `prompt`/`messages`/`system` may be async.
- **Tool / function calling**: `tools` (JSON Schema or Zod `parameters`), `defineGeminiTool`, single-turn `result.toolCalls`, and bounded multi-round automatic execution (`maxToolRounds`, `toolErrorBehavior`, `onToolCall`, `onToolResult`) with raw `thoughtSignature` preservation across rounds and aggregated token usage.
- **Multimodal inputs**: `prompt` and `messages` accept `GeminiPart[]` (`inlineData`, `fileData`, `text`, etc.) in addition to strings.
- **Gemini-native options**: `thinking` (`budget`, `level`, `includeThoughts` + `result.thoughts` + `thoughtsTokens`/`cachedTokens` usage), `googleSearch: true` (+ `result.groundingMetadata`), `config` passthrough for all `@google/genai` `GenerateContentConfig` fields, and `result.blockReason`.

### Improved
- Memoized `zod.toJSONSchema` conversion once per action factory instead of re-importing on every invocation.
- Improved schema validation error messages (includes formatted Zod issues + `cause`) and JSON parse error messages (includes `finishReason` such as `MAX_TOKENS`).
- Mid-stream abort checks inside `completeStream`.
- Tightened `@agentiny/core` peer dependency to `>=0.10.0 <1.0.0`.

---

## `@agentiny/utils` 0.2.0

### Fixed & Improved
- Forwarded `ActionContext` (`ctx`) through `withRetry`, `withTimeout`, `withValidation`, and `withSchema`, restoring `AbortSignal` cancellation and `ctx.payload` inside wrapped actions.
- Made `withRetry` abort-aware during backoff sleep and added `retryIf`, `maxDelay`, `jitter`, and `onRetry`.
- Made `withTimeout` clear timers in `finally`, throw typed `TimeoutError`, and pass a derived `AbortSignal` (`AbortSignal.any`) so timed-out actions cancel underlying requests.
- Fixed `withSchema` for Zod v4 (`error.issues` alongside Zod v3 `error.errors`) and stopped wrapping runtime errors thrown by the wrapped action inside `ValidationError`.
- Moved `zod` to optional `peerDependencies` and tightened `@agentiny/core` peer dependency to `>=0.10.0 <1.0.0`.
- Added a Vitest test suite for `@agentiny/utils`.
