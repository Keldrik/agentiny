# muse-ideas — where agenTiny goes next

> Status: ideas only. Nothing here is implemented yet.
> Source: full read-through of `packages/core`, `packages/utils`,
> `packages/openai`, `packages/anthropic`, `packages/gemini`, `examples/`, and all READMEs.

## What this project actually is right now

A well-built, zero-dependency, in-process **reactive rules engine**: state +
`when`/`once`/`on`/`every`/`at` + conditions + sequential actions, with
`settle()`/`waitFor()`, priorities, delays, `maxFires`, pause/resume, cascade
guard, and abort signals.

Engineering quality is genuinely good: strict TS, structured `AgentError`
codes, thorough tests, and solid adapter work in OpenAI/Anthropic (streaming,
structured output, Zod, usage, abort forwarding).

The problem isn't engineering. The project sits in an awkward middle: too
simple to compete as an "agent framework" (vs. LangGraph, Mastra, CrewAI), too
generic to win as a rules engine, and the README claims "workflow
orchestration" without the features that phrase implies.

## Highest-leverage changes, in order

### 1. Fix the three footguns before adding anything

- **Level-triggered by default.** `when(s => s.count > 5)` refires *every
  cycle* while true until the user mutates state. Almost every newcomer will
  write an infinite loop here. Options: edge-triggering
  (`fireOn: 'edge' | 'level'`, default edge), or at minimum
  `debounce`/`throttle`/`cooldown` options plus a loud docs warning. The
  cascade-depth guard is a safety net, not a semantic.
- **Events carry no payload.** `emitEvent('login')` is a bare wake signal,
  coalesced (N emits = 1 fire). Anyone coming from EventEmitter will be bitten
  twice. `emitEvent(name, payload)` with per-listener delivery (or at least
  last-payload) is probably the single biggest DX gap in core.
- **`utils` wrappers drop `ActionContext`.** `withRetry`/`withTimeout` call
  `action(state)` without `ctx`, so abort signals die inside them — exactly
  where long-running actions need them most. `withTimeout` also doesn't cancel
  the underlying work (racy `Promise.race` with a leaked timer). Small fixes,
  correctness-critical.

### 2. Unify the adapters; Gemini is dragging us down

OpenAI and Anthropic are mature and consistent. Gemini v0.1 is a different API
entirely (`config` + `options` vs. single `options`, prompt-only, no
`messages`/`system`/`streaming`/`schema`/`usage`/`abort`, and it constructs a
client per call). Anyone evaluating "which providers are supported?" will open
Gemini first and conclude the project is unfinished.

- Bring Gemini to parity with one shared shape:
  `prompt` / `messages` / `system` / `onResponse` / `onDelta` / `schema` /
  `model` / `client`.
- After that, the missing capability is **tool/function calling** — without
  it, "AI-assisted actions" is just "call an LLM and stash the text." Tools +
  a small conversation-history helper would unlock the actual agent demos.

### 3. You can't debug a silent rule engine

Today there's only `onError`. There's no way to answer "why didn't my trigger
fire?" Ideas:

- Lifecycle hooks (`onTriggerFire`, `onActionStart`/`onActionEnd`, state diff
  on change).
- An inspector — e.g. `agent.explain()` / dry-run listing which checks passed,
  which conditions failed, and fire counts.

Cheap to build, disproportionately builds trust.

### 4. Decide what "orchestration" means or stop claiming it

State is in-memory only, `reset()` reuses the mutated reference (documented,
but still a trap), `stop()` discards everything: no snapshots, no event log,
no replay. That's fine for in-process automation — but then say that loudly
and add the cheap half: `snapshot()`/`restore()`, a structured state-cloning
option, and persistence hooks.

Full durable execution (survive restarts) is a much bigger project; don't
drift into it without intent. Similarly, scheduling needs cron expressions and
timezone support before it can carry the "orchestration" label —
`setTimeout`-based `at`/`every` with local-time-only is automation, not
scheduling.

### 5. Popularity is a packaging problem now, not a code problem

- The demo is a terminal script that *waits ~a minute* for `at()` to fire.
  Nobody runs it twice. Needed: 3 copy-paste real-world examples, each under
  ~60 lines:
  1. file-watcher → summarize-with-LLM → write back;
  2. polling an API with retry + timeout + edge trigger;
  3. one multi-step form/validation flow.
- Missing table stakes: a comparison table (vs. XState, RxJS,
  Inngest/Trigger.dev, LangGraph — "use us when you want in-process, zero-dep,
  zero-server reactivity"), a docs site, a changelog, benchmarks ("10k
  triggers, X ms/cycle"), and a 90-second GIF/video.
- The core is small and good — that's the story: "the 5-minute reactive
  agent, no server, no queue, no 400MB dependency."

### 6. Keep core tiny on purpose

Everything heavy (persistence adapters, framework integrations, Ollama/local
model support, multi-agent messaging) belongs in plugins. "Core stays zero-dep
forever" is itself a selling point — make it a promise.

## Suggested one-week slice

Event payloads + edge-trigger option + context-preserving `utils` fixes +
Gemini parity + `explain()`/lifecycle hooks + two real examples replacing the
current demo's role. All additive, matches the existing architecture, and
converts the project from "impressive engine, unclear use" to "I can ship
something with this tonight."
