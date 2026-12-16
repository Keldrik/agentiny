/**
 * Partial object or functional updater accepted by `agent.updateState()` and `ctx.updateState()`.
 */
export type StateUpdater<TState> = Partial<TState> | ((prev: TState) => Partial<TState>);

/**
 * Controls whether a trigger fires on every cycle while its check is true (`'level'`, default)
 * or only on a `false -> true` transition (`'edge'`).
 */
export type TriggerFireMode = 'level' | 'edge';

/**
 * Function type for trigger checks
 *
 * @template TState - The type of the state object
 * @template TPayload - Payload carried by a message-channel event, when this check is an event listener
 * @param state - Current state
 * @param ctx - Optional execution context. Message deliveries include `payload`.
 * @returns Boolean or promise resolving to boolean indicating if trigger should fire
 */
export type TriggerFn<TState = unknown, TPayload = unknown> = (
  state: TState,
  ctx?: ActionContext<TPayload, TState>,
) => boolean | Promise<boolean>;

/**
 * Function type for condition checks
 *
 * @template TState - The type of the state object
 * @template TPayload - Payload carried by a message-channel event, when this condition is on an event listener
 * @param state - Current state
 * @param ctx - Optional execution context. Message deliveries include `payload`.
 * @returns Boolean or promise resolving to boolean indicating if condition is met
 */
export type ConditionFn<TState = unknown, TPayload = unknown> = (
  state: TState,
  ctx?: ActionContext<TPayload, TState>,
) => boolean | Promise<boolean>;

/**
 * Function type for `waitFor()` predicates
 *
 * Evaluated synchronously against the current state each time the state changes
 * (and on every execution-loop cycle while running). Must return a boolean.
 *
 * @template TState - The type of the state object
 * @param state - Current state
 * @returns True when the awaited condition is satisfied
 */
export type WaitForPredicate<TState = unknown> = (state: TState) => boolean;

/**
 * Context passed as the optional second argument to checks, conditions, and actions.
 *
 * Callbacks may ignore this argument. Long-running actions should observe
 * `signal` and abort when the agent is stopped or paused.
 *
 * When invoked by `Agent`, the state and event helpers (`getState`, `setState`,
 * `updateState`, `emitEvent`) are always populated so actions do not need to
 * close over the agent instance. They are optional on the interface so standalone
 * callers of `executeActions()` / `evaluateConditions()` do not need to supply them.
 *
 * @template TPayload - Payload type for a message-channel delivery
 * @template TState - State type of the owning agent
 */
export interface ActionContext<TPayload = unknown, TState = unknown> {
  /**
   * Aborted when the agent is stopped or paused.
   */
  signal: AbortSignal;
  /**
   * Id of the trigger that invoked this callback.
   */
  triggerId: string;
  /**
   * Present only for a message-channel delivery.
   * Absent on signal events and on triggers that are not event listeners.
   * The value may itself be `undefined`.
   */
  payload?: TPayload;
  /**
   * Read the agent's current state. Always populated by `Agent`.
   */
  getState?(): TState;
  /**
   * Replace the agent's state and schedule a re-evaluation pass. Always populated by `Agent`.
   */
  setState?(newState: TState): void;
  /**
   * Shallow-merge a partial object or functional updater into the agent's state
   * and schedule a re-evaluation pass. Always populated by `Agent`.
   */
  updateState?(update: StateUpdater<TState>): void;
  /**
   * Emit a named event on the owning agent. Always populated by `Agent`.
   */
  emitEvent?<TEventPayload = unknown>(event: string, ...args: [TEventPayload] | []): void;
}

/**
 * Function type for actions to execute
 *
 * @template TState - The type of the state object
 * @template TPayload - Payload type for a message-channel delivery
 * @param state - Current state (may be mutated)
 * @param ctx - Optional execution context (signal, triggerId, helpers, and payload for message events)
 * @returns Void or promise
 */
export type ActionFn<TState = unknown, TPayload = unknown> = (
  state: TState,
  ctx?: ActionContext<TPayload, TState>,
) => void | Promise<void>;

/**
 * Logger function type for error reporting
 *
 * @param error - The error to log
 */
export type LoggerFn = (error: unknown) => void;

/**
 * Optional lifecycle and execution observability hooks for debugging and metrics.
 *
 * Errors thrown by hooks are caught and forwarded to `onError` (or `logger`)
 * so observability never crashes the execution loop.
 */
export interface AgentHooks<TState = unknown> {
  /** Called whenever state changes via `setState`, `updateState`, or `reset`. */
  onStateChange?: (next: TState, prev: TState) => void;
  /** Called after each trigger check evaluates. */
  onTriggerCheck?: (info: { triggerId: string; matched: boolean }) => void;
  /** Called when a trigger's conditions fail or throw. */
  onConditionFail?: (info: { triggerId: string; errors: readonly Error[] }) => void;
  /** Called right before a trigger's actions start executing. */
  onTriggerFire?: (info: { triggerId: string; fireCount: number }) => void;
  /** Called immediately before each individual action in a trigger runs. */
  onActionStart?: (info: { triggerId: string; actionIndex: number }) => void;
  /** Called immediately after each individual action finishes or throws. */
  onActionEnd?: (info: {
    triggerId: string;
    actionIndex: number;
    durationMs: number;
    error?: Error;
  }) => void;
}

/**
 * Runtime statistics for a single registered trigger.
 */
export interface TriggerStats {
  id: string;
  disabled: boolean;
  fireCount: number;
  lastFiredAt: number | null;
  pendingDelay: boolean;
  pendingDebounce: boolean;
  cooldownRemainingMs: number;
}

/**
 * Runtime inspection snapshot returned by `agent.inspect()`.
 */
export interface AgentInspection {
  status: AgentStatus;
  triggerCount: number;
  triggers: TriggerStats[];
  eventChannels: Record<
    string,
    {
      mode: 'signal' | 'message' | 'unassigned';
      listeners: number;
      queueLength: number;
    }
  >;
}

/**
 * Shared options bag accepted by convenience trigger registration methods
 * (`when`, `once`, `on`).
 */
export interface TriggerOptions {
  /** Custom trigger id. Auto-generated when omitted. */
  id?: string;
  /** Whether the trigger repeats after firing. */
  repeat?: boolean;
  /** Non-blocking delay in milliseconds before running actions. Mutually exclusive with `debounce`. */
  delay?: number;
  /** Trailing-edge debounce in milliseconds. Resets while the trigger keeps matching. Mutually exclusive with `delay`. */
  debounce?: number;
  /** Minimum interval in milliseconds between consecutive fires of this trigger. */
  cooldown?: number;
  /** Maximum number of fires before auto-removal. */
  maxFires?: number;
  /** Evaluation priority. Higher values run first. */
  priority?: number;
  /** `'level'` (default) fires while check stays true; `'edge'` fires only on `false -> true` transitions. */
  fireOn?: TriggerFireMode;
}

/**
 * Configuration for creating an Agent
 *
 * @template TState - The type of the agent's state
 */
export interface AgentConfig<TState = unknown> {
  /**
   * Initial state of the agent
   */
  initialState?: TState;
  /**
   * Initial triggers to register
   */
  triggers?: Trigger<TState>[];
  /**
   * Error handler callback
   */
  onError?: (error: Error) => void;
  /**
   * Idle timeout in milliseconds between trigger checks when no settle() is pending.
   * Lower values = more responsive but higher CPU usage.
   * @default 100
   */
  idleTimeout?: number;
  /**
   * Max consecutive evaluation passes driven by state changes within one cascade.
   * When exceeded, the agent clears the dirty flag, reports via onError with code
   * `CASCADE_LIMIT_EXCEEDED`, and continues running.
   * @default 1000
   */
  maxCascadeDepth?: number;
  /**
   * Custom logger for state subscriber errors
   * @default console.error
   */
  logger?: LoggerFn;
  /**
   * Optional lifecycle observability hooks for tracing and metrics.
   */
  hooks?: AgentHooks<TState>;
  /**
   * Maximum number of queued payloads retained per message-channel event.
   * When exceeded, the oldest payload(s) are dropped and `onEventQueueOverflow` is called.
   * Unbounded when omitted.
   */
  maxEventQueueSize?: number;
  /**
   * Called when a message-channel event drops an oldest payload due to `maxEventQueueSize`.
   */
  onEventQueueOverflow?: (event: string, droppedPayload: unknown) => void;
}

/**
 * Trigger definition
 *
 * @template TState - The type of the agent's state
 */
export interface Trigger<TState = unknown> {
  /**
   * Unique identifier for this trigger
   */
  id: string;
  /**
   * Function to check if trigger should fire
   */
  check: TriggerFn<TState>;
  /**
   * Optional conditions that must all be true to execute actions
   */
  conditions?: readonly ConditionFn<TState>[];
  /**
   * Actions to execute when trigger fires and conditions pass
   */
  actions: readonly ActionFn<TState>[];
  /**
   * Whether this trigger should repeat or fire only once
   * @default true
   */
  repeat?: boolean;
  /**
   * Delay in milliseconds before executing actions.
   *
   * Delays are non-blocking: other triggers continue to evaluate while a
   * delayed trigger waits. Actions always receive a fresh state snapshot
   * taken immediately before execution (not the pre-delay state).
   * At most one delay may be pending per trigger at a time.
   * Mutually exclusive with `debounce`.
   */
  delay?: number;
  /**
   * Trailing-edge debounce in milliseconds.
   *
   * Each time the trigger matches while a debounce timer is pending, the timer
   * resets. If the trigger check turns false before the timer expires, the
   * pending execution is cancelled. Mutually exclusive with `delay`.
   */
  debounce?: number;
  /**
   * Minimum gap in milliseconds between consecutive fires of this trigger.
   * Checks that pass while on cooldown are skipped until the cooldown elapses.
   */
  cooldown?: number;
  /**
   * Controls when a state trigger fires:
   * - `'level'` (default): fires on any evaluation pass where `check` returns true.
   * - `'edge'`: fires only on a `false -> true` transition of `check`.
   * @default 'level'
   */
  fireOn?: TriggerFireMode;
  /**
   * Maximum number of times this trigger may fire before being automatically removed.
   * When both maxFires and repeat: false are set, the trigger is removed after the first fire.
   * @example maxFires: 3 — fires at most 3 times, then is auto-removed
   */
  maxFires?: number;
  /**
   * Evaluation priority. Higher values are evaluated first within each pass.
   * Triggers with equal priority retain their insertion order (stable sort).
   * @default 0
   */
  priority?: number;
}

/**
 * Agent status enumeration
 *
 * Represents the current state of an agent's execution:
 * - 'idle': Agent is initialized but not running
 * - 'running': Agent is actively monitoring triggers and executing actions
 * - 'paused': Agent execution is temporarily suspended; triggers are not evaluated
 * - 'stopped': Agent has been stopped and will not process triggers
 */
export enum AgentStatus {
  /**
   * Agent is initialized but not actively running
   */
  Idle = 'idle',
  /**
   * Agent is actively running and monitoring triggers
   */
  Running = 'running',
  /**
   * Agent execution is temporarily suspended
   */
  Paused = 'paused',
  /**
   * Agent has been stopped
   */
  Stopped = 'stopped',
}
