import { State } from './state';
import { evaluateConditions } from './conditions';
import { executeActions } from './actions';
import type { ExecuteActionsHooks } from './actions';
import { AgentError } from './errors';
import { validateTrigger } from './helpers';
import type {
  AgentConfig,
  AgentHooks,
  AgentInspection,
  Trigger,
  TriggerOptions,
  TriggerStats,
  AgentStatus,
  ActionContext,
  ActionFn,
  ConditionFn,
  LoggerFn,
  StateUpdater,
  TriggerFn,
  WaitForPredicate,
} from './types';
import { AgentStatus as AgentStatusEnum } from './types';
import type { AtOptions, EveryOptions, IntervalSpec } from './schedule';
import { msUntil, nextOccurrence, parseInterval, parseTimeOfDay, setLongTimeout } from './schedule';

export { AgentError };

/** Default max consecutive cascade evaluation passes before the agent breaks the loop. */
const DEFAULT_MAX_CASCADE_DEPTH = 1000;

/**
 * Internal interface for tracking pending settle() promises
 */
interface SettleResolver {
  quietCycles: number;
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
}

interface DelayWaiter {
  timer: ReturnType<typeof setTimeout>;
  resolve: (completed: boolean) => void;
}

/**
 * Internal interface for tracking pending waitFor() promises
 */
interface WaitForResolver<TState> {
  predicate: WaitForPredicate<TState>;
  resolve: (state: TState) => void;
  reject: (error: Error) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
}

interface ScheduleController {
  start: () => void;
  stop: (clearReady: boolean) => void;
}

type EventChannelMode = 'signal' | 'message';

/**
 * Shared queue for one message-channel event.
 * Each listener keeps its own cursor so a failed condition holds that
 * listener's head without dropping the message for anyone else.
 */
interface MessageQueue {
  /** Absolute index of `items[0]`. Advances as the consumed prefix is trimmed. */
  base: number;
  items: unknown[];
  /** Next absolute index this trigger should deliver. */
  cursors: Map<string, number>;
}

/**
 * Core agent implementation for trigger-condition-action flows
 *
 * @template TState - The type of the agent's state object
 *
 * @example
 * ```typescript
 * const agent = new Agent<{ count: number }>({
 *   initialState: { count: 0 }
 * });
 *
 * agent.addTrigger({
 *   id: 'count-watcher',
 *   check: (state) => state.count > 5,
 *   conditions: [(state) => state.count % 2 === 0],
 *   actions: [(state) => { state.count = 0; }],
 *   repeat: true
 * });
 *
 * await agent.start();
 * agent.setState({ count: 6 });
 * await agent.stop();
 * ```
 */
export class Agent<TState = unknown> {
  private _state: State<TState>;
  private _triggers: Map<string, Trigger<TState>>;
  private _status: AgentStatus;
  private _onError?: (error: Error) => void;
  private _hooks?: AgentHooks<TState>;
  private _logger?: LoggerFn;
  private _maxEventQueueSize?: number;
  private _onEventQueueOverflow?: (event: string, droppedPayload: unknown) => void;
  private _executionLoop: Promise<void> | null = null;
  private _shouldRun = false;
  /** True while a cycle is evaluating checks, conditions, or actions. */
  private _isEvaluating = false;
  private _stateChanged = true;
  private _eventEmissionCount = new Map<string, number>();
  private _eventLastSeenByTrigger = new Map<string, Map<string, number>>();
  private _eventTriggers = new Map<string, Set<string>>();
  private _eventTriggerConsumers = new Map<string, () => void>();
  private _eventTriggerPeeks = new Map<string, () => { payload: unknown } | undefined>();
  /** Locked by the first emit that finds a listener. Cleared with the last listener. */
  private _eventMode = new Map<string, EventChannelMode>();
  private _eventQueues = new Map<string, MessageQueue>();
  /** Payload consumed when a message delay was armed, delivered when the delay fires. */
  private _pendingDelayPayload = new Map<string, { payload: unknown }>();
  private _triggerIdCounter = 0;
  private _consecutiveQuietCycles = 0;
  private _cascadeDepth = 0;
  private _settleResolvers: SettleResolver[] = [];
  private _waitForResolvers: WaitForResolver<TState>[] = [];
  private _wakeResolve: (() => void) | null = null;
  private _idleTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private _idleTimeout: number;
  private _maxCascadeDepth: number;
  private _initialState: TState | undefined;
  private _disabledTriggers: Set<string> = new Set<string>();
  private _triggerFireCount: Map<string, number> = new Map<string, number>();
  private _triggerLastFiredAt: Map<string, number> = new Map<string, number>();
  private _triggerPrevCheck: Map<string, boolean> = new Map<string, boolean>();
  private _sortedTriggersCache: Trigger<TState>[] | null = null;
  private _scheduleCancels = new Map<string, () => void>();
  private _scheduleControllers = new Map<string, ScheduleController>();
  private _delayWaiters = new Map<string, Set<DelayWaiter>>();
  private _debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Trigger ids whose delay or debounce completed and are waiting to run actions on the loop. */
  private _pendingDelayedExecutions: string[] = [];
  private _abortController: AbortController | null = null;

  /**
   * Create a new Agent instance
   *
   * @param config - Configuration options
   */
  constructor(config: AgentConfig<TState> = {}) {
    const initialState = config.initialState as TState;
    this._state = new State<TState>(initialState, config.logger);
    this._triggers = new Map();
    this._status = AgentStatusEnum.Idle;
    this._onError = config.onError;
    this._hooks = config.hooks;
    this._logger = config.logger;
    this._onEventQueueOverflow = config.onEventQueueOverflow;
    if (
      config.idleTimeout !== undefined &&
      (!Number.isFinite(config.idleTimeout) || config.idleTimeout <= 0)
    ) {
      throw new AgentError('idleTimeout must be a positive finite number', 'INVALID_ARGUMENT', {
        idleTimeout: config.idleTimeout,
      });
    }
    this._idleTimeout = config.idleTimeout ?? 100;
    if (
      config.maxCascadeDepth !== undefined &&
      (!Number.isInteger(config.maxCascadeDepth) || config.maxCascadeDepth <= 0)
    ) {
      throw new AgentError('maxCascadeDepth must be a positive integer', 'INVALID_ARGUMENT', {
        maxCascadeDepth: config.maxCascadeDepth,
      });
    }
    this._maxCascadeDepth = config.maxCascadeDepth ?? DEFAULT_MAX_CASCADE_DEPTH;
    if (
      config.maxEventQueueSize !== undefined &&
      (!Number.isInteger(config.maxEventQueueSize) || config.maxEventQueueSize <= 0)
    ) {
      throw new AgentError('maxEventQueueSize must be a positive integer', 'INVALID_ARGUMENT', {
        maxEventQueueSize: config.maxEventQueueSize,
      });
    }
    this._maxEventQueueSize = config.maxEventQueueSize;
    this._initialState = config.initialState;

    // Subscribe to state changes to trigger re-evaluation of triggers
    let prevState = initialState;
    this._state.subscribe((nextState) => {
      const prev = prevState;
      prevState = nextState;
      this._stateChanged = true;
      if (this._hooks?.onStateChange) {
        this._invokeHook(() => this._hooks?.onStateChange?.(nextState, prev));
      }
      // Resolve any waitFor() predicates immediately on setState/updateState so
      // they settle with zero latency and work even while idle or paused.
      this._checkWaitForResolvers();
      this._wake();
    });

    if (config.triggers) {
      config.triggers.forEach((trigger) => this.addTrigger(trigger));
    }
  }

  /**
   * Get the current state value
   *
   * @returns Current state
   */
  getState(): TState {
    return this._state.get();
  }

  /**
   * Set the agent's state and evaluate triggers
   *
   * @param newState - New state value
   */
  setState(newState: TState): void {
    this._state.set(newState);
  }

  /**
   * Merge a partial update into the current state.
   *
   * Accepts either a partial object or a functional updater `(prev) => Partial<TState>`
   * to avoid read-modify-write races. Only meaningful when TState is a plain object
   * type — for primitive or array state, use setState() directly.
   *
   * @param partialOrUpdater - Partial state or updater function returning partial state
   */
  updateState(partialOrUpdater: StateUpdater<TState>): void {
    const current = this.getState();
    const partial =
      typeof partialOrUpdater === 'function'
        ? (partialOrUpdater as (prev: TState) => Partial<TState>)(current)
        : partialOrUpdater;
    this.setState({ ...current, ...partial });
  }

  /**
   * Subscribe to state changes
   *
   * @param callback - Function called with new state value
   * @returns Unsubscribe function
   */
  subscribe(callback: (state: TState) => void): () => void {
    return this._state.subscribe(callback);
  }

  /**
   * Get the current agent status
   *
   * @returns Current agent status (idle, running, or stopped)
   */
  getStatus(): AgentStatus {
    return this._status;
  }

  /**
   * Add a trigger to the agent
   *
   * Triggers must have unique IDs. Attempting to add a trigger with a duplicate
   * ID will throw an AgentError.
   *
   * @param trigger - Trigger configuration
   * @returns The trigger ID (useful for removing the trigger later)
   * @throws {AgentError} If a trigger with the same ID already exists
   *
   * @example
   * ```typescript
   * const triggerId = agent.addTrigger({
   *   id: 'counter-trigger',
   *   check: (state) => state.count > 10,
   *   actions: [(state) => { state.count = 0; }]
   * });
   *
   * // Later: remove the trigger
   * agent.removeTrigger(triggerId);
   * ```
   */
  addTrigger(trigger: Trigger<TState>): string {
    validateTrigger(trigger, this._triggers);
    this._triggers.set(trigger.id, trigger);
    this._invalidateSortedTriggers();
    if (this.isRunning()) {
      this._stateChanged = true;
      this._wake();
    }
    return trigger.id;
  }

  /**
   * Get a trigger by ID
   *
   * @param id - Trigger ID
   * @returns The trigger with the given ID, or undefined if not found
   */
  getTrigger(id: string): Trigger<TState> | undefined {
    return this._triggers.get(id);
  }

  /**
   * Get all triggers registered with this agent
   *
   * @returns Array of all registered triggers
   */
  getAllTriggers(): Trigger<TState>[] {
    return Array.from(this._triggers.values());
  }

  /**
   * Remove a trigger by ID
   *
   * @param id - Trigger ID
   * @throws {AgentError} If no trigger with the given ID exists
   *
   * @example
   * ```typescript
   * agent.removeTrigger('counter-trigger');
   * ```
   */
  removeTrigger(id: string): void {
    if (!this._triggers.has(id)) {
      throw new AgentError(`Trigger with id "${id}" not found`, 'TRIGGER_NOT_FOUND', {
        triggerId: id,
      });
    }
    this._triggers.delete(id);
    this._disabledTriggers.delete(id);
    this._triggerFireCount.delete(id);
    this._triggerLastFiredAt.delete(id);
    this._triggerPrevCheck.delete(id);
    this._invalidateSortedTriggers();

    this._stopScheduledTrigger(id, true);
    this._scheduleControllers.delete(id);
    this._cancelDelayWaiters(id);
    this._cancelDebounceTimer(id);
    this._pendingDelayedExecutions = this._pendingDelayedExecutions.filter(
      (pendingId) => pendingId !== id,
    );
    this._pendingDelayPayload.delete(id);

    // Clean up from event tracking maps
    this._eventLastSeenByTrigger.forEach((triggerMap) => {
      triggerMap.delete(id);
    });
    for (const [event, triggerIds] of this._eventTriggers.entries()) {
      triggerIds.delete(id);
      // When the last listener for an event is gone, drop the event's
      // bookkeeping entirely so unique event names cannot accumulate.
      if (triggerIds.size === 0) {
        this._eventTriggers.delete(event);
        this._eventEmissionCount.delete(event);
        this._eventLastSeenByTrigger.delete(event);
        this._eventMode.delete(event);
        this._eventQueues.delete(event);
      } else {
        const queue = this._eventQueues.get(event);
        if (queue) {
          queue.cursors.delete(id);
          this._trimMessageQueue(queue);
        }
      }
    }
    this._eventTriggerConsumers.delete(id);
    this._eventTriggerPeeks.delete(id);
  }

  /**
   * Clear all triggers from the agent
   *
   * @example
   * ```typescript
   * agent.clearTriggers();
   * ```
   */
  clearTriggers(): void {
    this._stopAllScheduledTriggers(true);
    this._scheduleControllers.clear();
    this._cancelAllDelayWaiters();
    this._cancelAllDebounceTimers();
    this._pendingDelayedExecutions = [];
    this._pendingDelayPayload.clear();
    this._triggers.clear();
    this._eventTriggers.clear();
    this._eventEmissionCount.clear();
    this._eventLastSeenByTrigger.clear();
    this._eventTriggerConsumers.clear();
    this._eventTriggerPeeks.clear();
    this._eventMode.clear();
    this._eventQueues.clear();
    this._disabledTriggers.clear();
    this._triggerFireCount.clear();
    this._triggerLastFiredAt.clear();
    this._triggerPrevCheck.clear();
    this._invalidateSortedTriggers();
  }

  /**
   * Temporarily disable a trigger without removing it.
   *
   * Disabled triggers are skipped during evaluation but remain registered.
   * Re-enable with enableTrigger().
   *
   * @param id - Trigger ID
   * @throws {AgentError} If no trigger with the given ID exists
   *
   * @example
   * ```typescript
   * agent.disableTrigger('my-trigger');
   * // Later:
   * agent.enableTrigger('my-trigger');
   * ```
   */
  disableTrigger(id: string): void {
    if (!this._triggers.has(id)) {
      throw new AgentError(`Trigger with id "${id}" not found`, 'TRIGGER_NOT_FOUND', {
        triggerId: id,
      });
    }
    this._disabledTriggers.add(id);
  }

  /**
   * Re-enable a previously disabled trigger.
   *
   * @param id - Trigger ID
   * @throws {AgentError} If no trigger with the given ID exists
   */
  enableTrigger(id: string): void {
    if (!this._triggers.has(id)) {
      throw new AgentError(`Trigger with id "${id}" not found`, 'TRIGGER_NOT_FOUND', {
        triggerId: id,
      });
    }
    this._disabledTriggers.delete(id);
    if (this.isRunning()) {
      this._stateChanged = true;
      this._wake();
    }
  }

  /**
   * Check if a trigger is currently disabled.
   *
   * @param id - Trigger ID
   * @returns True if the trigger exists and is disabled
   */
  isTriggerDisabled(id: string): boolean {
    return this._disabledTriggers.has(id);
  }

  /**
   * Restore state to the value passed as initialState in the constructor.
   *
   * Works whether the agent is running, paused, or stopped. If clearTriggersOnReset
   * is true, all registered triggers are also removed.
   *
   * **Limitation:** The initialState reference is stored as-is, not deep cloned.
   * If the initial state object was mutated after construction (e.g., via direct
   * action mutation), reset() will restore to that mutated object. Use a factory
   * pattern or construct a new Agent for true immutable resets.
   *
   * @param clearTriggersOnReset - If true, also clears all triggers (default: false)
   * @throws {AgentError} If no initialState was provided to the constructor
   */
  /**
   * Get runtime statistics for a registered trigger, or undefined if not found.
   */
  getTriggerStats(id: string): TriggerStats | undefined {
    const trigger = this._triggers.get(id);
    if (!trigger) {
      return undefined;
    }
    const lastFiredAt = this._triggerLastFiredAt.get(id) ?? null;
    let cooldownRemainingMs = 0;
    if (trigger.cooldown !== undefined && trigger.cooldown > 0 && lastFiredAt !== null) {
      cooldownRemainingMs = Math.max(0, trigger.cooldown - (Date.now() - lastFiredAt));
    }
    return {
      id,
      disabled: this._disabledTriggers.has(id),
      fireCount: this._triggerFireCount.get(id) ?? 0,
      lastFiredAt,
      pendingDelay: this._delayWaiters.has(id),
      pendingDebounce: this._debounceTimers.has(id),
      cooldownRemainingMs,
    };
  }

  /**
   * Return a point-in-time runtime inspection snapshot of the agent.
   */
  inspect(): AgentInspection {
    const triggers: TriggerStats[] = [];
    for (const id of this._triggers.keys()) {
      const stats = this.getTriggerStats(id);
      if (stats) {
        triggers.push(stats);
      }
    }

    const eventChannels: AgentInspection['eventChannels'] = {};
    for (const [event, listeners] of this._eventTriggers.entries()) {
      const mode = this._eventMode.get(event) ?? 'unassigned';
      const queue = this._eventQueues.get(event);
      eventChannels[event] = {
        mode,
        listeners: listeners.size,
        queueLength: queue ? queue.items.length : 0,
      };
    }

    return {
      status: this._status,
      triggerCount: this._triggers.size,
      triggers,
      eventChannels,
    };
  }

  reset(clearTriggersOnReset = false): void {
    if (this._initialState === undefined) {
      throw new AgentError(
        'Cannot reset: no initialState was provided to the constructor',
        'AGENT_NOT_INITIALIZED',
        { currentStatus: this._status },
      );
    }
    this._triggerPrevCheck.clear();
    this.setState(this._initialState);
    if (clearTriggersOnReset) {
      this.clearTriggers();
    }
  }

  /**
   * Start the agent (evaluates triggers)
   *
   * Transitions the agent from idle or stopped to running status. If the agent is already
   * running, throws an AgentError. Starts the internal execution loop that continuously
   * checks triggers and executes them when conditions are met.
   *
   * Event emissions made while idle or stopped are preserved and will be processed
   * on the first evaluation pass after start. Already-consumed events are not re-fired.
   * If a previous shutdown is still finishing, waits for that session first.
   * Call from outside checks, conditions, and actions to avoid waiting for them.
   *
   * @throws {AgentError} If agent is already running or paused
   *
   * @example
   * ```typescript
   * await agent.start();
   * ```
   */
  async start(): Promise<void> {
    try {
      if (this._status === AgentStatusEnum.Running) {
        throw new AgentError('Agent is already running', 'AGENT_ALREADY_RUNNING', {
          currentStatus: this._status,
        });
      }
      if (this._status === AgentStatusEnum.Paused) {
        throw new AgentError('Agent is paused; call resume() instead', 'AGENT_PAUSED', {
          currentStatus: this._status,
        });
      }

      // A requested stop may still have an action in flight. Never overlap
      // sessions, and revalidate after waiting in case another caller started.
      if (this._executionLoop) {
        await this._executionLoop;
        return this.start();
      }

      this._status = AgentStatusEnum.Running;
      this._shouldRun = true;
      this._stateChanged = true; // Evaluate triggers immediately on start
      this._consecutiveQuietCycles = 0; // Reset quiet cycle counter
      this._cascadeDepth = 0;
      // Preserve event emission bookkeeping so emissions made while idle/stopped
      // still fire on the first pass. Do not clear lastSeen (would re-fire consumed events).
      this._abortController = new AbortController();
      this._startScheduledTriggers();

      // Start the execution loop (fire and forget)
      this._startExecutionLoop();
    } catch (error) {
      if (this._onError && error instanceof Error) {
        this._onError(error);
      }
      throw error;
    }
  }

  /**
   * Stop the agent
   *
   * Transitions the agent from running or paused to stopped status. If the agent is not
   * currently running or paused, throws an AgentError.
   *
   * Aborts the run-session `AbortSignal` so cooperative actions can exit early.
   * Always waits for the loop and any in-flight action to finish. Actions must
   * use requestStop() instead: awaiting stop() inside an action would wait for
   * that same action to return.
   *
   * @throws {AgentError} If agent is not running or paused
   *
   * @example
   * ```typescript
   * await agent.stop();
   * ```
   */
  async stop(): Promise<void> {
    try {
      // Join an existing shutdown request while its action is still finishing.
      if (this._status !== AgentStatusEnum.Stopped || !this._executionLoop) {
        this.requestStop();
      }
      if (this._executionLoop) {
        await this._executionLoop;
      }
    } catch (error) {
      if (this._onError && error instanceof Error) {
        this._onError(error);
      }
      throw error;
    }
  }

  /**
   * Request shutdown without waiting for the current action to finish.
   * Safe to call from checks, conditions, actions, and lifecycle callbacks.
   * Aborts the session and skips remaining actions. start() waits for this
   * session to finish before starting another one.
   * @throws {AgentError} If the agent is not running or paused
   */
  requestStop(): void {
    if (this._status !== AgentStatusEnum.Running && this._status !== AgentStatusEnum.Paused) {
      throw new AgentError('Agent is not running', 'AGENT_NOT_RUNNING', {
        currentStatus: this._status,
      });
    }

    this._status = AgentStatusEnum.Stopped;
    this._shouldRun = false;
    this._abortCurrentRun();

    // Cancel any pending scheduled timers so they don't fire post-stop
    this._stopAllScheduledTriggers(true);
    this._cancelAllDelayWaiters();
    this._cancelAllDebounceTimers();
    this._pendingDelayedExecutions = [];
    this._pendingDelayPayload.clear();

    // Wake the execution loop so it can exit immediately
    this._wake();

    // Reject all pending settle promises
    const settleError = new AgentError('Agent stopped while waiting to settle', 'AGENT_STOPPED', {
      pendingSettles: this._settleResolvers.length,
    });

    for (const resolver of this._settleResolvers) {
      if (resolver.timeoutId) {
        clearTimeout(resolver.timeoutId);
      }
      resolver.reject(settleError);
    }
    this._settleResolvers = [];

    // Reject all pending waitFor promises so awaiters don't hang
    const waitStopError = new AgentError(
      'Agent stopped while waiting for predicate',
      'AGENT_STOPPED',
      { pendingWaiters: this._waitForResolvers.length },
    );
    for (const resolver of this._waitForResolvers) {
      if (resolver.timeoutId) {
        clearTimeout(resolver.timeoutId);
      }
      resolver.reject(waitStopError);
    }
    this._waitForResolvers = [];
  }

  /**
   * Check if agent is running
   *
   * @returns True if agent is running
   */
  isRunning(): boolean {
    return this._status === AgentStatusEnum.Running;
  }

  /**
   * Check if agent is paused
   *
   * @returns True if agent is paused
   */
  isPaused(): boolean {
    return this._status === AgentStatusEnum.Paused;
  }

  /**
   * Pause the agent, temporarily suspending trigger evaluation.
   *
   * The agent stops evaluating triggers but retains all registered triggers,
   * current state, and pending settle() promises. Pending settle() timeouts
   * continue to tick while paused. Resume with resume().
   *
   * Aborts the run-session `AbortSignal` and waits for the execution loop to
   * finish. Actions must use requestPause() to avoid waiting for themselves.
   *
   * @throws {AgentError} If agent is not running
   * @throws {AgentError} If agent is already paused
   *
   * @example
   * ```typescript
   * await agent.pause();
   * // ... triggers are not evaluated ...
   * await agent.resume();
   * ```
   */
  async pause(): Promise<void> {
    try {
      if (this._status !== AgentStatusEnum.Paused || !this._executionLoop) {
        this.requestPause();
      }
      if (this._executionLoop) {
        await this._executionLoop;
      }
    } catch (error) {
      if (this._onError && error instanceof Error) {
        this._onError(error);
      }
      throw error;
    }
  }

  /**
   * Request a pause without waiting for the current action to finish.
   * Safe to call from checks, conditions, and actions. resume() waits for the
   * current session to finish before starting a new one.
   * @throws {AgentError} If the agent is not running or is already paused
   */
  requestPause(): void {
    if (this._status === AgentStatusEnum.Paused) {
      throw new AgentError('Agent is already paused', 'AGENT_ALREADY_PAUSED', {
        currentStatus: this._status,
      });
    }
    if (this._status !== AgentStatusEnum.Running) {
      throw new AgentError('Agent is not running', 'AGENT_NOT_RUNNING', {
        currentStatus: this._status,
      });
    }

    this._status = AgentStatusEnum.Paused;
    this._shouldRun = false;
    this._abortCurrentRun();
    this._cancelAllDelayWaiters();
    this._cancelAllDebounceTimers();
    this._pendingDelayedExecutions = [];
    this._pendingDelayPayload.clear();

    // Wake the loop so it exits its current wait immediately
    this._wake();

    // NOTE: _settleResolvers are intentionally NOT rejected here.
    // Their timeouts keep ticking. They will be resolved/rejected when
    // resume() restarts the loop and quiet cycles are detected.
  }

  /**
   * Resume a paused agent, restarting trigger evaluation.
   *
   * Triggers are immediately re-evaluated on resume. Does not reset the
   * trigger ID counter or event emission counts.
   * Waits for any in-flight work from the paused session to finish first.
   * Call from outside checks, conditions, and actions.
   *
   * @throws {AgentError} If agent is not paused
   *
   * @example
   * ```typescript
   * await agent.pause();
   * await agent.resume();
   * ```
   */
  async resume(): Promise<void> {
    try {
      if (this._status !== AgentStatusEnum.Paused) {
        throw new AgentError('Agent is not paused', 'AGENT_NOT_PAUSED', {
          currentStatus: this._status,
        });
      }

      if (this._executionLoop) {
        await this._executionLoop;
        return this.resume();
      }

      this._status = AgentStatusEnum.Running;
      this._shouldRun = true;
      this._stateChanged = true; // Re-evaluate triggers immediately on resume
      this._consecutiveQuietCycles = 0;
      this._cascadeDepth = 0;
      this._abortController = new AbortController();

      // Restart the execution loop
      this._startExecutionLoop();

      // Wake any pending settle() waiters
      this._wake();
    } catch (error) {
      if (this._onError && error instanceof Error) {
        this._onError(error);
      }
      throw error;
    }
  }

  /**
   * Wait for all pending actions and cascading triggers to complete
   *
   * Returns a promise that resolves when the agent has been quiet for the specified
   * number of consecutive polling cycles. This is useful for waiting until all cascading
   * trigger-action flows have settled before continuing.
   *
   * The function uses a "consecutive quiet cycles" model: after each polling cycle where
   * no state changes occurred, the quiet cycle counter increments. Once it reaches the
   * requested number, all cascading effects are complete.
   *
   * @param quietCycles - Number of consecutive quiet cycles to wait for (default: 2, ~20ms)
   * @param timeout - Maximum time to wait in milliseconds (default: 10000, 10 seconds)
   * @returns Promise that resolves when settle conditions are met
   * @throws {AgentError} If agent is not running
   * @throws {Error} If timeout is exceeded before settling
   *
   * @example
   * ```typescript
   * agent.setState({ document: readFile() });
   * await agent.settle(); // Wait for all cascading actions
   * console.log('All actions complete!');
   * ```
   */
  settle(quietCycles = 2, timeout = 10000): Promise<void> {
    if (!this.isRunning()) {
      throw new AgentError('Agent must be running to settle', 'AGENT_NOT_RUNNING', {
        currentStatus: this._status,
      });
    }

    if (!Number.isInteger(quietCycles) || quietCycles <= 0) {
      throw new AgentError('quietCycles must be a positive integer', 'INVALID_ARGUMENT', {
        quietCycles,
      });
    }

    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new AgentError('timeout must be a positive finite number', 'INVALID_ARGUMENT', {
        timeout,
      });
    }

    // If already quiet enough AND no pending state changes or delayed work, resolve immediately
    if (
      !this._stateChanged &&
      !this._isEvaluating &&
      !this._hasPendingDelayedWork() &&
      this._consecutiveQuietCycles >= quietCycles
    ) {
      return Promise.resolve();
    }

    // Wake the loop to switch from idle timeout to faster settle polling
    this._wake();

    return new Promise<void>((resolve, reject) => {
      const resolver: SettleResolver = {
        quietCycles,
        resolve,
        reject,
      };

      resolver.timeoutId = setTimeout(() => {
        // Remove from resolvers
        this._settleResolvers = this._settleResolvers.filter((r) => r !== resolver);
        reject(
          new AgentError(
            `settle() timed out after ${timeout}ms waiting for ${quietCycles} quiet cycles`,
            'SETTLE_TIMEOUT',
            { timeout, quietCycles, currentQuietCycles: this._consecutiveQuietCycles },
          ),
        );
      }, timeout);

      this._settleResolvers.push(resolver);
    });
  }

  /**
   * Wait until the agent's state first satisfies a predicate.
   *
   * Returns a promise that resolves with the matching state the moment the
   * predicate returns true. Unlike settle() (which waits for the whole system
   * to go quiet), waitFor() waits for one specific condition.
   *
   * Predicates are evaluated synchronously: immediately when called, on every
   * setState()/updateState() change (zero latency, even while idle or paused),
   * and on every execution-loop cycle while running (so in-place action
   * mutations are observed too). The resolved value is the live state reference,
   * consistent with getState() — it is not deep cloned and may continue to
   * mutate after resolution.
   *
   * Callable in any status. Note that without a running agent only
   * setState()/updateState() changes can satisfy the predicate; trigger- and
   * timer-driven changes require start(). A predicate that throws rejects the
   * returned promise.
   *
   * @param predicate - Synchronous function tested against the current state
   * @param timeout - Maximum time to wait in milliseconds (default: 10000)
   * @returns Promise resolving with the state that satisfied the predicate
   * @throws {AgentError} Synchronously if predicate is not a function or timeout
   *   is not a positive finite number
   * @throws {AgentError} (rejection) with code `WAITFOR_TIMEOUT` if the
   *   predicate is not satisfied in time, or `AGENT_STOPPED` if the agent is
   *   stopped while waiting
   *
   * @example
   * ```typescript
   * await agent.start();
   * const ready = await agent.waitFor((state) => state.ready);
   * ```
   */
  waitFor(predicate: WaitForPredicate<TState>, timeout = 10000): Promise<TState> {
    if (typeof predicate !== 'function') {
      throw new AgentError('predicate must be a function', 'INVALID_ARGUMENT', {});
    }
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new AgentError('timeout must be a positive finite number', 'INVALID_ARGUMENT', {
        timeout,
      });
    }

    // Immediate synchronous check: resolve/reject now if already satisfied.
    const state = this._state.get();
    try {
      if (predicate(state) === true) {
        return Promise.resolve(state);
      }
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    return new Promise<TState>((resolve, reject) => {
      const resolver: WaitForResolver<TState> = { predicate, resolve, reject };

      resolver.timeoutId = setTimeout(() => {
        const idx = this._waitForResolvers.indexOf(resolver);
        if (idx !== -1) {
          this._waitForResolvers.splice(idx, 1);
        }
        reject(
          new AgentError(`waitFor() timed out after ${timeout}ms`, 'WAITFOR_TIMEOUT', { timeout }),
        );
      }, timeout);

      this._waitForResolvers.push(resolver);
      // Wake the loop so it switches to the faster poll interval (and observes
      // in-place mutations) while this waiter is pending.
      this._wake();
    });
  }

  /**
   * Internal method to check and resolve settle promises
   *
   * Called each quiet cycle to check if any pending settle promises can be resolved.
   * Pending delays or delayed executions prevent settle from resolving.
   */
  private _checkSettleResolvers(): void {
    if (
      !this.isRunning() ||
      this._stateChanged ||
      this._isEvaluating ||
      this._hasPendingDelayedWork()
    ) {
      return;
    }
    // Filter out resolved promises
    this._settleResolvers = this._settleResolvers.filter((resolver) => {
      if (this._consecutiveQuietCycles >= resolver.quietCycles) {
        // This resolver can be satisfied
        if (resolver.timeoutId) {
          clearTimeout(resolver.timeoutId);
        }
        resolver.resolve();
        return false; // Remove from array
      }
      return true; // Keep in array
    });
  }

  /**
   * True when a delay or debounce is open, or delayed actions are queued to run on the loop.
   */
  private _hasPendingDelayedWork(): boolean {
    return (
      this._delayWaiters.size > 0 ||
      this._debounceTimers.size > 0 ||
      this._pendingDelayedExecutions.length > 0
    );
  }

  /**
   * Abort the current run session so cooperative actions observe signal.aborted.
   */
  private _abortCurrentRun(): void {
    if (this._abortController && !this._abortController.signal.aborted) {
      this._abortController.abort();
    }
  }

  private _invokeHook(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (this._onError) {
        this._onError(err);
      } else if (this._logger) {
        this._logger(err);
      } else {
        console.error('Error in agent hook:', err);
      }
    }
  }

  private _buildActionContext(
    triggerId: string,
    delivery?: { payload: unknown },
  ): ActionContext<unknown, TState> | undefined {
    if (!this._abortController) {
      return undefined;
    }
    const ctx: ActionContext<unknown, TState> = {
      signal: this._abortController.signal,
      triggerId,
      getState: () => this.getState(),
      setState: (newState: TState) => this.setState(newState),
      updateState: (update: StateUpdater<TState>) => this.updateState(update),
      emitEvent: <TEventPayload = unknown>(event: string, ...args: [TEventPayload] | []) => {
        if (args.length > 0) {
          this.emitEvent(event, args[0]);
        } else {
          this.emitEvent(event);
        }
      },
    };
    if (delivery) {
      ctx.payload = delivery.payload;
    }
    return ctx;
  }

  /**
   * Drop the prefix of a message queue that every remaining listener has passed.
   */
  private _trimMessageQueue(queue: MessageQueue): void {
    if (queue.cursors.size === 0) {
      queue.items.length = 0;
      queue.base = 0;
      return;
    }
    let min = Number.POSITIVE_INFINITY;
    for (const cursor of queue.cursors.values()) {
      if (cursor < min) {
        min = cursor;
      }
    }
    const drop = min - queue.base;
    if (drop > 0) {
      queue.items.splice(0, drop);
      queue.base = min;
    }
  }

  /**
   * Internal method to check and resolve waitFor promises.
   *
   * Evaluates each pending predicate against the current state. Resolves
   * matching waiters and rejects waiters whose predicate throws.
   *
   * Reentrancy- and mutation-safe: predicates run user code that may call
   * setState()/stop()/waitFor() and re-enter this method. We snapshot the
   * resolver list, re-read state per iteration, skip resolvers already removed
   * by a reentrant call or timeout, and remove each resolver from the live
   * array before settling it. A throwing predicate is caught per-resolver and
   * never rethrown (which would otherwise spin the execution loop).
   */
  private _checkWaitForResolvers(): void {
    if (this._waitForResolvers.length === 0) {
      return;
    }
    const pending = this._waitForResolvers.slice();
    for (const resolver of pending) {
      // Skip if a reentrant call or the timeout already settled this resolver.
      if (this._waitForResolvers.indexOf(resolver) === -1) {
        continue;
      }
      const state = this._state.get();
      let matched = false;
      let thrown: Error | undefined;
      try {
        matched = resolver.predicate(state) === true;
      } catch (error) {
        thrown = error instanceof Error ? error : new Error(String(error));
      }
      if (!matched && !thrown) {
        continue;
      }
      // Remove from the live array before settling so reentrant calls don't
      // observe a settled resolver.
      const idx = this._waitForResolvers.indexOf(resolver);
      if (idx !== -1) {
        this._waitForResolvers.splice(idx, 1);
      }
      if (resolver.timeoutId) {
        clearTimeout(resolver.timeoutId);
      }
      if (thrown) {
        resolver.reject(thrown);
      } else {
        resolver.resolve(state);
      }
    }
  }

  /**
   * Wake the execution loop to process pending changes immediately.
   *
   * Called when state changes or events are emitted to trigger immediate
   * evaluation instead of waiting for the next timeout.
   */
  private _wake(): void {
    if (this._idleTimeoutId !== null) {
      clearTimeout(this._idleTimeoutId);
      this._idleTimeoutId = null;
    }
    if (this._wakeResolve) {
      const resolve = this._wakeResolve;
      this._wakeResolve = null;
      resolve();
    }
  }

  /**
   * Wait for the next evaluation cycle.
   *
   * Returns immediately if there are pending changes. Otherwise waits for
   * either a wake signal (from setState/emitEvent) or a timeout.
   *
   * Installs the wake resolver before re-checking dirty flags so a concurrent
   * `_wake()` cannot be lost between the check and the install (TOCTOU).
   *
   * Uses a short 10ms timeout when settle() or waitFor() is pending — for
   * settle() to maintain quiet cycle tracking, and for waitFor() to notice
   * in-place state mutations promptly. Uses the configurable idleTimeout
   * otherwise to save CPU.
   */
  private _waitForNextCycle(): Promise<void> {
    // Fast path: already dirty — no need to install a waiter.
    if (this._stateChanged || this._pendingDelayedExecutions.length > 0) {
      return Promise.resolve();
    }

    const pollInterval = 10; // milliseconds for settle() quiet cycle tracking
    const hasSettleWaiters = this._settleResolvers.length > 0;
    const hasWaitForWaiters = this._waitForResolvers.length > 0;
    // Short timeout when settle needs quiet cycle tracking or waitFor
    // needs to observe in-place mutations; configurable idle timeout otherwise.
    const timeout = hasSettleWaiters || hasWaitForWaiters ? pollInterval : this._idleTimeout;

    return new Promise<void>((resolve) => {
      // Install wake resolver first, then re-check dirty flags so a wake that
      // arrives in the gap between the fast-path check and this install is not lost.
      this._wakeResolve = resolve;

      if (this._stateChanged || this._pendingDelayedExecutions.length > 0) {
        if (this._wakeResolve === resolve) {
          this._wakeResolve = null;
        }
        resolve();
        return;
      }

      this._idleTimeoutId = setTimeout(() => {
        this._idleTimeoutId = null;
        if (this._wakeResolve === resolve) {
          this._wakeResolve = null;
        }
        resolve();
      }, timeout);
    });
  }

  /**
   * Internal execution loop that continuously checks and executes triggers.
   *
   * This method runs while the agent is running (_shouldRun is true). It:
   * 1. Drains pending delayed executions (actions armed after a non-blocking delay)
   * 2. If state changed, iterates through all registered triggers
   * 3. Checks if each trigger's condition is met and evaluates conditions
   * 4. Executes actions immediately or arms a non-blocking delay
   * 5. Handles repeating vs one-time triggers and maxFires
   * 6. Enforces maxCascadeDepth to break unbounded re-evaluation loops
   *
   * Performance Optimization:
   * - Uses event-driven wake mechanism for immediate response to state changes
   * - Only evaluates triggers when state changes, not on every cycle
   * - Delays do not block evaluation of other triggers
   * - Uses configurable idleTimeout when no settle() is pending
   * - Maintains 10ms polling when settle() is waiting for quiet cycles
   *
   * @returns Promise that resolves when the loop exits
   */
  private async _runExecutionLoop(): Promise<void> {
    try {
      while (this._shouldRun) {
        try {
          this._isEvaluating = true;
          // Invalidate old quietness before any check/action can await or call
          // settle(). Clearing the dirty flag does not mean work has finished.
          if (this._stateChanged || this._pendingDelayedExecutions.length > 0) {
            this._consecutiveQuietCycles = 0;
          }
          // Drain delayed executions first so completed delays run promptly and
          // serially on the loop (same error/re-entrancy model as immediate actions).
          const hadPendingDelayed = this._pendingDelayedExecutions.length > 0;
          if (hadPendingDelayed) {
            await this._drainPendingDelayedExecutions();
          }

          // Track if state changed at the start of this evaluation (after drain).
          const stateChangedThisCycle = this._stateChanged;
          const didWorkThisCycle = stateChangedThisCycle || hadPendingDelayed;

          // Only evaluate triggers if state has changed (optimization for many triggers)
          if (this._stateChanged) {
            this._cascadeDepth += 1;
            if (this._cascadeDepth > this._maxCascadeDepth) {
              this._stateChanged = false;
              this._cascadeDepth = 0;
              if (this._onError) {
                this._onError(
                  new AgentError(
                    `Cascade exceeded maxCascadeDepth (${this._maxCascadeDepth})`,
                    'CASCADE_LIMIT_EXCEEDED',
                    { maxCascadeDepth: this._maxCascadeDepth },
                  ),
                );
              }
            } else {
              this._stateChanged = false;
              const triggers = this._getSortedTriggers();

              for (const trigger of triggers) {
                if (!this._shouldRun) {
                  break; // Stop checking triggers if agent is stopping
                }

                await this._tryArmTrigger(trigger);
              }
            }
          } else if (!hadPendingDelayed) {
            this._cascadeDepth = 0;
          }

          // Resolve waitFor() predicates every cycle so in-place action mutations
          // (which never go through State.set) are observed while running.
          this._checkWaitForResolvers();
          this._isEvaluating = false;

          // Track quiet cycles for settle() functionality
          if (didWorkThisCycle || this._stateChanged || this._hasPendingDelayedWork()) {
            // Work happened or delays still open — not quiet yet.
            this._consecutiveQuietCycles = 0;
          } else {
            this._consecutiveQuietCycles++;
            this._checkSettleResolvers();
          }

          if (!this._shouldRun) {
            break;
          }

          // Wait for next event or timeout (event-driven instead of fixed polling)
          await this._waitForNextCycle();
        } catch (error) {
          this._isEvaluating = false;
          // Log error but continue the loop
          if (error instanceof Error && this._onError) {
            this._onError(error);
          }
        }
      }
    } finally {
      this._isEvaluating = false;
    }
  }

  /** Install the session promise before invoking any user callbacks. */
  private _startExecutionLoop(): void {
    const loop = Promise.resolve()
      .then(() => this._runExecutionLoop())
      .finally(() => {
        if (this._executionLoop === loop) {
          this._executionLoop = null;
        }
      });
    this._executionLoop = loop;
  }

  /**
   * Drain the queue of triggers whose delay has completed.
   */
  private async _drainPendingDelayedExecutions(): Promise<void> {
    while (this._pendingDelayedExecutions.length > 0 && this._shouldRun) {
      const triggerId = this._pendingDelayedExecutions.shift()!;
      const trigger = this._triggers.get(triggerId);
      if (!trigger) {
        this._pendingDelayPayload.delete(triggerId);
        continue;
      }
      await this._runTriggerActions(trigger);
    }
  }

  /**
   * Evaluate check/conditions and either run actions immediately or arm a
   * non-blocking delay. Does not await delay timers.
   */
  private async _tryArmTrigger(trigger: Trigger<TState>): Promise<void> {
    try {
      if (!this._triggers.has(trigger.id)) {
        return;
      }

      // Skip disabled triggers without removing them
      if (this._disabledTriggers.has(trigger.id)) {
        return;
      }

      // At most one delay may be pending per trigger
      if (this._delayWaiters.has(trigger.id)) {
        return;
      }

      // Already queued to run after a completed delay
      if (this._pendingDelayedExecutions.includes(trigger.id)) {
        return;
      }

      const state = this._state.get();
      const delivery = this._eventTriggerPeeks.get(trigger.id)?.();
      const ctx = this._buildActionContext(trigger.id, delivery);

      // Check if trigger condition is met. Pass ctx only when a run session
      // exists so one-arg callbacks keep their arity, matching executeActions.
      const checkResult = await Promise.resolve(
        ctx !== undefined ? trigger.check(state, ctx) : trigger.check(state),
      );
      const matched = Boolean(checkResult);

      if (this._hooks?.onTriggerCheck) {
        this._invokeHook(() => this._hooks?.onTriggerCheck?.({ triggerId: trigger.id, matched }));
      }

      if (!matched) {
        if (trigger.fireOn === 'edge') {
          this._triggerPrevCheck.set(trigger.id, false);
        }
        if (this._debounceTimers.has(trigger.id)) {
          this._cancelDebounceTimer(trigger.id);
          this._pendingDelayPayload.delete(trigger.id);
        }
        return; // Trigger check failed, nothing to do
      }

      if (!this._shouldRun) {
        return;
      }

      // Edge-triggered mode: fire only on false -> true transitions.
      if (trigger.fireOn === 'edge' && this._triggerPrevCheck.get(trigger.id) === true) {
        return;
      }

      // Evaluate conditions (if any)
      const conditions = trigger.conditions ?? [];
      const conditionResult = await evaluateConditions(conditions, state, ctx);

      // Report any errors from condition evaluation
      if (conditionResult.errors.length > 0 && this._onError) {
        for (const error of conditionResult.errors) {
          this._onError(error);
        }
      }

      if (!conditionResult.passed) {
        if (this._hooks?.onConditionFail) {
          this._invokeHook(() =>
            this._hooks?.onConditionFail?.({
              triggerId: trigger.id,
              errors: conditionResult.errors,
            }),
          );
        }
        return; // Conditions failed, don't execute actions
      }

      if (!this._shouldRun || !this._triggers.has(trigger.id)) {
        return;
      }

      // Cooldown guard: skip firing while within cooldown window.
      if (trigger.cooldown !== undefined && trigger.cooldown > 0) {
        const lastFiredAt = this._triggerLastFiredAt.get(trigger.id);
        if (lastFiredAt !== undefined && Date.now() - lastFiredAt < trigger.cooldown) {
          return;
        }
      }

      // Latch edge state now that check, conditions, and cooldown have passed.
      if (trigger.fireOn === 'edge') {
        this._triggerPrevCheck.set(trigger.id, true);
      }

      // Consume any pending event emission for this trigger now that we have
      // committed to firing. Until this point a failing condition or cooldown
      // would have left the emission pending for a future cycle.
      this._eventTriggerConsumers.get(trigger.id)?.();

      // Trailing-edge debounce: reset timer on each matching pass.
      if (trigger.debounce !== undefined && trigger.debounce > 0) {
        if (delivery) {
          this._pendingDelayPayload.set(trigger.id, delivery);
        }
        this._scheduleDebounce(trigger.id, trigger.debounce);
        return;
      }

      // Non-blocking delay: schedule and return so other triggers can evaluate.
      // Snapshot the peeked payload first. The cursor has already moved, so the
      // delayed action must not peek again.
      if (trigger.delay && trigger.delay > 0) {
        if (delivery) {
          this._pendingDelayPayload.set(trigger.id, delivery);
        }
        this._scheduleDelay(trigger.id, trigger.delay);
        return;
      }

      await this._runTriggerActions(trigger, ctx);
    } catch (error) {
      // Catch any unexpected errors and report them
      if (this._onError) {
        if (error instanceof Error) {
          this._onError(error);
        } else {
          this._onError(new Error(String(error)));
        }
      }
    }
  }

  /**
   * Execute a trigger's actions with a fresh state snapshot and handle
   * one-shot / maxFires bookkeeping.
   */
  private async _runTriggerActions(
    trigger: Trigger<TState>,
    ctx?: ActionContext<unknown, TState>,
  ): Promise<void> {
    try {
      if (
        !this._shouldRun ||
        !this._triggers.has(trigger.id) ||
        this._disabledTriggers.has(trigger.id)
      ) {
        this._pendingDelayPayload.delete(trigger.id);
        return;
      }

      // Always re-read state immediately before execution (not a pre-delay snapshot).
      // A delay stores the payload that was consumed when it was armed. An immediate
      // run already has that context and must not peek the next queued message.
      const state = this._state.get();
      const delayDelivery = this._pendingDelayPayload.get(trigger.id);
      this._pendingDelayPayload.delete(trigger.id);
      const actionCtx = ctx ?? this._buildActionContext(trigger.id, delayDelivery);

      const fireCount = (this._triggerFireCount.get(trigger.id) ?? 0) + 1;
      this._triggerFireCount.set(trigger.id, fireCount);
      this._triggerLastFiredAt.set(trigger.id, Date.now());

      if (this._hooks?.onTriggerFire) {
        this._invokeHook(() => this._hooks?.onTriggerFire?.({ triggerId: trigger.id, fireCount }));
      }

      const actionHooks: ExecuteActionsHooks | undefined =
        this._hooks?.onActionStart || this._hooks?.onActionEnd
          ? {
              onActionStart: this._hooks.onActionStart
                ? (info) => this._invokeHook(() => this._hooks?.onActionStart?.(info))
                : undefined,
              onActionEnd: this._hooks.onActionEnd
                ? (info) => this._invokeHook(() => this._hooks?.onActionEnd?.(info))
                : undefined,
            }
          : undefined;

      const errors = await executeActions(trigger.actions, state, actionCtx, actionHooks);

      // Report any errors from action execution
      if (errors.length > 0 && this._onError) {
        for (const error of errors) {
          this._onError(error);
        }
      }

      // Handle one-time triggers (repeat: false)
      if (trigger.repeat === false) {
        // Remove the trigger after execution (check exists in case of concurrent modifications)
        if (this._triggers.has(trigger.id)) {
          this.removeTrigger(trigger.id);
        }
      }

      // Handle maxFires limit — skip if repeat: false already removed the trigger
      if (trigger.maxFires !== undefined && this._triggers.has(trigger.id)) {
        if (fireCount >= trigger.maxFires) {
          this.removeTrigger(trigger.id);
        }
      }
    } catch (error) {
      if (this._onError) {
        if (error instanceof Error) {
          this._onError(error);
        } else {
          this._onError(new Error(String(error)));
        }
      }
    }
  }

  /**
   * Schedule or reset a trailing-edge debounce timer for a trigger.
   */
  private _scheduleDebounce(triggerId: string, debounceMs: number): void {
    this._cancelDebounceTimer(triggerId);
    const timer = setTimeout(() => {
      this._debounceTimers.delete(triggerId);
      if (!this._shouldRun || !this._triggers.has(triggerId)) {
        this._pendingDelayPayload.delete(triggerId);
        return;
      }
      if (!this._pendingDelayedExecutions.includes(triggerId)) {
        this._pendingDelayedExecutions.push(triggerId);
      }
      if (this._eventTriggerPeeks.get(triggerId)?.()) {
        this._stateChanged = true;
      }
      this._wake();
    }, debounceMs);
    this._debounceTimers.set(triggerId, timer);
  }

  private _cancelDebounceTimer(triggerId: string): void {
    const timer = this._debounceTimers.get(triggerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this._debounceTimers.delete(triggerId);
    }
  }

  private _cancelAllDebounceTimers(): void {
    for (const timer of this._debounceTimers.values()) {
      clearTimeout(timer);
    }
    this._debounceTimers.clear();
  }

  /**
   * Schedule a non-blocking delay. On completion, enqueues the trigger for
   * action execution on the next loop cycle.
   */
  private _scheduleDelay(triggerId: string, delay: number): void {
    // Guard: only one pending delay per trigger
    if (this._delayWaiters.has(triggerId)) {
      return;
    }

    const waiter: DelayWaiter = {
      timer: setTimeout(() => {
        this._removeDelayWaiter(triggerId, waiter);
        if (!this._shouldRun || !this._triggers.has(triggerId)) {
          this._pendingDelayPayload.delete(triggerId);
          return;
        }
        if (!this._pendingDelayedExecutions.includes(triggerId)) {
          this._pendingDelayedExecutions.push(triggerId);
        }
        // Messages queued while this delay was in flight were not consumed.
        // A pass during the wait may already have cleared the dirty flag, so
        // request another pass when this listener still has a payload. Signal
        // delays do not peek a payload and only wake, as before.
        if (this._eventTriggerPeeks.get(triggerId)?.()) {
          this._stateChanged = true;
        }
        this._wake();
      }, delay),
      resolve: () => {
        // Used by cancel paths; completion path does not call resolve.
      },
    };

    const waiters = new Set<DelayWaiter>();
    waiters.add(waiter);
    this._delayWaiters.set(triggerId, waiters);
  }

  /**
   * Invalidate cached priority ordering after trigger collection changes.
   */
  private _invalidateSortedTriggers(): void {
    this._sortedTriggersCache = null;
  }

  /**
   * Get triggers ordered by priority, preserving insertion order for ties.
   */
  private _getSortedTriggers(): Trigger<TState>[] {
    if (!this._sortedTriggersCache) {
      this._sortedTriggersCache = this.getAllTriggers().sort(
        (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
      );
    }
    return this._sortedTriggersCache;
  }

  /**
   * Generate a unique trigger ID
   *
   * @returns A unique trigger ID
   */
  private _generateTriggerId(): string {
    return `__trigger_${++this._triggerIdCounter}`;
  }

  private _startScheduledTriggers(): void {
    for (const controller of this._scheduleControllers.values()) {
      controller.start();
    }
  }

  private _stopScheduledTrigger(id: string, clearReady: boolean): void {
    const controller = this._scheduleControllers.get(id);
    if (controller) {
      controller.stop(clearReady);
      return;
    }
    const cancel = this._scheduleCancels.get(id);
    if (cancel) {
      cancel();
      this._scheduleCancels.delete(id);
    }
  }

  private _stopAllScheduledTriggers(clearReady: boolean): void {
    for (const controller of this._scheduleControllers.values()) {
      controller.stop(clearReady);
    }
    for (const cancel of this._scheduleCancels.values()) {
      cancel();
    }
    this._scheduleCancels.clear();
  }

  private _removeDelayWaiter(triggerId: string, waiter: DelayWaiter): void {
    const waiters = this._delayWaiters.get(triggerId);
    if (!waiters) {
      return;
    }
    waiters.delete(waiter);
    if (waiters.size === 0) {
      this._delayWaiters.delete(triggerId);
    }
  }

  private _cancelDelayWaiters(triggerId: string): void {
    const waiters = this._delayWaiters.get(triggerId);
    if (!waiters) {
      return;
    }
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this._delayWaiters.delete(triggerId);
  }

  private _cancelAllDelayWaiters(): void {
    for (const triggerId of Array.from(this._delayWaiters.keys())) {
      this._cancelDelayWaiters(triggerId);
    }
  }

  /**
   * Emit an event that triggers all event-based listeners.
   *
   * A bare `emitEvent(name)` is a coalesced wake signal. Several calls before
   * the loop processes them fire each matching trigger once. Pass a second
   * argument to enqueue one delivery per call, including `undefined`.
   * `arguments.length` distinguishes the two: the first emit that finds a
   * listener locks the name as either a signal or a message channel.
   *
   * A failed condition does not consume that listener's pending signal or
   * queue head. Later messages stay behind the head until it is accepted.
   * Each listener has its own cursor.
   *
   * Emissions made while the agent is idle or stopped remain pending and are
   * processed on the next `start()`. Already-consumed emissions are not re-fired
   * across stop/start cycles.
   *
   * If no trigger is currently listening for the event, the call is a no-op
   * and does not lock the channel.
   *
   * @param event - The event name to emit
   * @param payload - Present only when this call is a message delivery
   * @throws {AgentError} `EVENT_CHANNEL_MISMATCH` when the name is already locked
   *   to the other channel
   *
   * @example
   * ```typescript
   * agent.emitEvent('saved');
   * agent.emitEvent('chat', { text: 'hi' });
   * ```
   */
  emitEvent<TPayload = unknown>(event: string, payload?: TPayload): void {
    // No listener: do not bump the counter, enqueue, or lock the channel.
    // Dynamic event names must not accumulate bookkeeping.
    const listeners = this._eventTriggers.get(event);
    if (!listeners || listeners.size === 0) {
      return;
    }
    if (arguments.length >= 2) {
      this._emitMessage(event, payload, listeners);
      return;
    }
    this._emitSignal(event);
  }

  private _emitSignal(event: string): void {
    const mode = this._eventMode.get(event);
    if (mode === 'message') {
      throw new AgentError(
        `Event "${event}" is a message channel and cannot be used as a signal`,
        'EVENT_CHANNEL_MISMATCH',
        { event, mode },
      );
    }
    if (mode === undefined) {
      this._eventMode.set(event, 'signal');
    }
    const currentCount = this._eventEmissionCount.get(event) ?? 0;
    this._eventEmissionCount.set(event, currentCount + 1);
    this._stateChanged = true;
    this._wake();
  }

  private _emitMessage(event: string, payload: unknown, listeners: ReadonlySet<string>): void {
    const mode = this._eventMode.get(event);
    if (mode === 'signal') {
      throw new AgentError(
        `Event "${event}" is a signal channel and cannot be used as a message`,
        'EVENT_CHANNEL_MISMATCH',
        { event, mode },
      );
    }
    let queue = this._eventQueues.get(event);
    if (!queue) {
      queue = { base: 0, items: [], cursors: new Map() };
      this._eventQueues.set(event, queue);
      this._eventMode.set(event, 'message');
    }
    const end = queue.base + queue.items.length;
    for (const id of listeners) {
      if (!queue.cursors.has(id)) {
        queue.cursors.set(id, end);
      }
    }
    queue.items.push(payload);
    if (this._maxEventQueueSize !== undefined && queue.items.length > this._maxEventQueueSize) {
      const overflow = queue.items.length - this._maxEventQueueSize;
      const dropped = queue.items.splice(0, overflow);
      queue.base += overflow;
      for (const [id, cursor] of queue.cursors.entries()) {
        if (cursor < queue.base) {
          queue.cursors.set(id, queue.base);
        }
      }
      if (this._onEventQueueOverflow) {
        for (const item of dropped) {
          this._invokeHook(() => this._onEventQueueOverflow?.(event, item));
        }
      }
    }
    this._stateChanged = true;
    this._wake();
  }

  /**
   * Create an event-based trigger with convenience syntax
   *
   * This creates a trigger that fires when a specific event is emitted via emitEvent().
   * Supports optional conditions that must all pass before executing actions.
   *
   * Bare emits are coalesced wake signals: several `emitEvent(event)` calls
   * between two cycles fire this trigger at most once. Emits with a payload
   * queue one delivery per call on `ctx.payload`. A name is locked to one
   * channel by the first emit that finds a listener. A pending signal or
   * queue head is consumed only after `conditions` pass.
   *
   * @template TState - The type of the agent's state
   * @param event - The event name to listen for
   * @param actionsOrConditions - Either actions array or conditions array
   * @param actionsOrRepeat - Either actions array (if previous param is conditions) or repeat flag
   * @param repeatOptional - Optional repeat flag if using overload with conditions
   * @returns The generated trigger ID
   *
   * @example
   * ```typescript
   * // Simple: just actions
   * agent.on('login', [logUserIn]);
   *
   * // With conditions
   * agent.on('save', [checkPermission], [saveData], true);
   * ```
   */
  on<TPayload = unknown>(
    event: string,
    actions: readonly ActionFn<TState, TPayload>[],
    repeatOrOptions?: boolean | TriggerOptions,
  ): string;
  on<TPayload = unknown>(
    event: string,
    conditions: readonly ConditionFn<TState, TPayload>[],
    actions: readonly ActionFn<TState, TPayload>[],
    repeatOrOptions?: boolean | TriggerOptions,
  ): string;
  on<TPayload = unknown>(
    event: string,
    actionsOrConditions:
      | readonly ActionFn<TState, TPayload>[]
      | readonly ConditionFn<TState, TPayload>[],
    actionsOrRepeatOrOptions?: readonly ActionFn<TState, TPayload>[] | boolean | TriggerOptions,
    repeatOrOptionsOptional?: boolean | TriggerOptions,
  ): string {
    // Determine overload: on(event, actions, repeatOrOptions?) or on(event, conditions, actions, repeatOrOptions?)
    let conditions: readonly ConditionFn<TState>[] | undefined;
    let actions: readonly ActionFn<TState>[];
    let repeatOrOptions: boolean | TriggerOptions | undefined;

    if (Array.isArray(actionsOrRepeatOrOptions)) {
      conditions = actionsOrConditions as readonly ConditionFn<TState>[];
      actions = actionsOrRepeatOrOptions as readonly ActionFn<TState>[];
      repeatOrOptions = repeatOrOptionsOptional;
    } else {
      actions = actionsOrConditions as readonly ActionFn<TState>[];
      repeatOrOptions = actionsOrRepeatOrOptions as boolean | TriggerOptions | undefined;
    }

    const options: TriggerOptions | undefined =
      typeof repeatOrOptions === 'object' && repeatOrOptions !== null ? repeatOrOptions : undefined;
    const repeat =
      typeof repeatOrOptions === 'boolean' ? repeatOrOptions : (options?.repeat ?? true);
    const triggerId = options?.id ?? this._generateTriggerId();

    // The channel is chosen by the first emit, so the check and consumer read
    // the live mode. A message listener consumes one queued payload per pass.
    // A signal listener consumes by advancing lastSeen to the current count.
    // Either way, consumption runs only after conditions pass.
    const getTriggerEventMap = (): Map<string, number> => {
      let triggerEventMap = this._eventLastSeenByTrigger.get(event);
      if (!triggerEventMap) {
        triggerEventMap = new Map();
        this._eventLastSeenByTrigger.set(event, triggerEventMap);
      }
      return triggerEventMap;
    };

    const trigger: Trigger<TState> = {
      id: triggerId,
      check: (): boolean => {
        if (this._eventMode.get(event) === 'message') {
          const queue = this._eventQueues.get(event);
          if (!queue) {
            return false;
          }
          const cursor = queue.cursors.get(triggerId);
          if (cursor === undefined) {
            return false;
          }
          return cursor < queue.base + queue.items.length;
        }
        const currentEmissionCount = this._eventEmissionCount.get(event) ?? 0;
        const lastSeenCount = this._eventLastSeenByTrigger.get(event)?.get(triggerId) ?? 0;
        return currentEmissionCount > lastSeenCount;
      },
      conditions: conditions as readonly ConditionFn<TState>[] | undefined,
      actions: actions as readonly ActionFn<TState>[],
      repeat,
      delay: options?.delay,
      debounce: options?.debounce,
      cooldown: options?.cooldown,
      maxFires: options?.maxFires,
      priority: options?.priority,
      fireOn: options?.fireOn,
    };

    this._eventTriggerPeeks.set(triggerId, () => {
      if (this._eventMode.get(event) !== 'message') {
        return undefined;
      }
      const queue = this._eventQueues.get(event);
      if (!queue) {
        return undefined;
      }
      const cursor = queue.cursors.get(triggerId);
      if (cursor === undefined) {
        return undefined;
      }
      const index = cursor - queue.base;
      if (index < 0 || index >= queue.items.length) {
        return undefined;
      }
      return { payload: queue.items[index] };
    });

    this._eventTriggerConsumers.set(triggerId, () => {
      if (this._eventMode.get(event) === 'message') {
        const queue = this._eventQueues.get(event);
        if (!queue) {
          return;
        }
        const cursor = queue.cursors.get(triggerId);
        if (cursor === undefined) {
          return;
        }
        const end = queue.base + queue.items.length;
        if (cursor >= end) {
          return;
        }
        const next = cursor + 1;
        queue.cursors.set(triggerId, next);
        this._trimMessageQueue(queue);
        if (next < end) {
          this._stateChanged = true;
        }
        return;
      }
      const currentEmissionCount = this._eventEmissionCount.get(event) ?? 0;
      getTriggerEventMap().set(triggerId, currentEmissionCount);
    });

    this.addTrigger(trigger);

    // Track this trigger as an event-based trigger for the given event
    if (!this._eventTriggers.has(event)) {
      this._eventTriggers.set(event, new Set());
    }
    this._eventTriggers.get(event)?.add(triggerId);

    // A listener that joins an existing message channel starts at the end.
    // It does not replay payloads already queued for earlier listeners.
    if (this._eventMode.get(event) === 'message') {
      const queue = this._eventQueues.get(event);
      if (queue && !queue.cursors.has(triggerId)) {
        queue.cursors.set(triggerId, queue.base + queue.items.length);
      }
    }

    return triggerId;
  }

  /**
   * Remove a specific event-based trigger
   *
   * Removes a trigger that was created via the `on()` method. This is a convenience
   * method that removes a trigger by event name and trigger ID, without needing to
   * call `removeTrigger()` directly.
   *
   * @param event - The event name the trigger was listening to
   * @param triggerId - The trigger ID returned from `on()`
   * @throws {AgentError} If `triggerId` is not registered for `event`
   *
   * @example
   * ```typescript
   * const id = agent.on('save', [saveAction]);
   * // Later:
   * agent.removeEventTrigger('save', id);
   * ```
   */
  removeEventTrigger(event: string, triggerId: string): void {
    const listeners = this._eventTriggers.get(event);
    if (!listeners || !listeners.has(triggerId)) {
      throw new AgentError(
        `Trigger "${triggerId}" is not registered for event "${event}"`,
        'TRIGGER_NOT_FOUND',
        { event, triggerId },
      );
    }
    this.removeTrigger(triggerId);
  }

  /**
   * Remove a trigger by ID. Shorthand for removeTrigger().
   *
   * Consistent with DOM/EventEmitter convention for a concise off() call.
   *
   * @param triggerId - Trigger ID to remove
   * @throws {AgentError} If no trigger with the given ID exists
   *
   * @example
   * ```typescript
   * const id = agent.when((state) => state.count > 0, [action]);
   * // Later:
   * agent.off(id);
   * ```
   */
  off(triggerId: string): void {
    this.removeTrigger(triggerId);
  }

  /**
   * Remove all event-based triggers for a specific event
   *
   * Removes all triggers that were created via the `on()` method for a given event name.
   * This is useful for cleaning up multiple listeners at once.
   *
   * @param event - The event name to remove all triggers for
   *
   * @example
   * ```typescript
   * agent.on('save', [action1]);
   * agent.on('save', [action2]);
   * agent.on('save', [action3]);
   * // Later, remove all listeners for 'save':
   * agent.removeAllEventTriggersForEvent('save');
   * ```
   */
  removeAllEventTriggersForEvent(event: string): void {
    const triggerIds = this._eventTriggers.get(event);
    if (triggerIds) {
      // Create a copy of the set since removeTrigger will modify it
      const triggerIdsCopy = Array.from(triggerIds);
      for (const triggerId of triggerIdsCopy) {
        this.removeTrigger(triggerId);
      }
    }
  }

  /**
   * Get all event-based triggers for a specific event
   *
   * Returns the actual Trigger objects for all event-based triggers listening to a given event.
   * This is useful for inspecting which triggers are registered for an event and their configuration.
   *
   * @param event - The event name to query
   * @returns Array of Trigger objects for the given event
   *
   * @example
   * ```typescript
   * agent.on('login', [action1]);
   * agent.on('login', [action2]);
   * const triggers = agent.getEventTriggersForEvent('login');
   * // triggers.length === 2
   * // Can inspect trigger.repeat, trigger.delay, etc.
   * ```
   */
  getEventTriggersForEvent(event: string): Trigger<TState>[] {
    const triggerIds = this._eventTriggers.get(event);
    if (!triggerIds) {
      return [];
    }
    const triggers: Trigger<TState>[] = [];
    for (const triggerId of triggerIds) {
      const trigger = this._triggers.get(triggerId);
      if (trigger) {
        triggers.push(trigger);
      }
    }
    return triggers;
  }

  /**
   * Get all event-based triggers organized by event name
   *
   * Returns a map where keys are event names and values are arrays of Trigger objects.
   * This is useful for getting a complete overview of all event-based triggers in the agent.
   *
   * @returns Map of event names to arrays of Trigger objects
   *
   * @example
   * ```typescript
   * agent.on('login', [action1]);
   * agent.on('login', [action2]);
   * agent.on('logout', [action3]);
   * const allEventTriggers = agent.getEventTriggers();
   * // allEventTriggers.get('login').length === 2
   * // allEventTriggers.get('logout').length === 1
   * ```
   */
  getEventTriggers(): Map<string, Trigger<TState>[]> {
    const result = new Map<string, Trigger<TState>[]>();

    for (const [event, triggerIds] of this._eventTriggers.entries()) {
      const triggers: Trigger<TState>[] = [];
      for (const triggerId of triggerIds) {
        const trigger = this._triggers.get(triggerId);
        if (trigger) {
          triggers.push(trigger);
        }
      }
      if (triggers.length > 0) {
        result.set(event, triggers);
      }
    }

    return result;
  }

  /**
   * Create a state-based repeating trigger with convenience syntax
   *
   * This creates a trigger that repeatedly fires when the check function returns true,
   * with optional conditions that must all pass before executing actions.
   *
   * @template TState - The type of the agent's state
   * @param check - Function that checks if trigger should fire
   * @param actionsOrConditions - Either actions array or conditions array
   * @param actionsOptional - Optional actions array if using conditions
   * @returns The generated trigger ID
   *
   * @example
   * ```typescript
   * // Simple: just check and actions
   * agent.when(
   *   (state) => state.count > 10,
   *   [resetCount]
   * );
   *
   * // With conditions
   * agent.when(
   *   (state) => state.count > 10,
   *   [checkPermission],
   *   [resetCount]
   * );
   * ```
   */
  when(
    check: TriggerFn<TState>,
    actions: readonly ActionFn<TState>[],
    options?: TriggerOptions,
  ): string;
  when(
    check: TriggerFn<TState>,
    conditions: readonly ConditionFn<TState>[],
    actions: readonly ActionFn<TState>[],
    options?: TriggerOptions,
  ): string;
  when(
    check: TriggerFn<TState>,
    actionsOrConditions: readonly ActionFn<TState>[] | readonly ConditionFn<TState>[],
    actionsOrOptions?: readonly ActionFn<TState>[] | TriggerOptions,
    optionsOptional?: TriggerOptions,
  ): string {
    let conditions: readonly ConditionFn<TState>[] | undefined;
    let actions: readonly ActionFn<TState>[];
    let options: TriggerOptions | undefined;

    if (Array.isArray(actionsOrOptions)) {
      conditions = actionsOrConditions as readonly ConditionFn<TState>[];
      actions = actionsOrOptions as readonly ActionFn<TState>[];
      options = optionsOptional;
    } else {
      actions = actionsOrConditions as readonly ActionFn<TState>[];
      options = actionsOrOptions as TriggerOptions | undefined;
    }

    const triggerId = options?.id ?? this._generateTriggerId();
    const trigger: Trigger<TState> = {
      id: triggerId,
      check,
      conditions,
      actions,
      repeat: options?.repeat ?? true,
      delay: options?.delay,
      debounce: options?.debounce,
      cooldown: options?.cooldown,
      maxFires: options?.maxFires,
      priority: options?.priority,
      fireOn: options?.fireOn,
    };

    this.addTrigger(trigger);
    return triggerId;
  }

  /**
   * Create a one-time trigger with convenience syntax
   *
   * This creates a trigger that fires only once when the check function returns true,
   * with optional conditions that must all pass before executing actions.
   * The trigger is automatically removed after execution.
   *
   * @template TState - The type of the agent's state
   * @param check - Function that checks if trigger should fire
   * @param actionsOrConditions - Either actions array or conditions array
   * @param actionsOptional - Optional actions array if using conditions
   * @returns The generated trigger ID
   *
   * @example
   * ```typescript
   * // Simple: just check and actions
   * agent.once(
   *   (state) => state.initialized === true,
   *   [startApp]
   * );
   *
   * // With conditions
   * agent.once(
   *   (state) => state.initialized === true,
   *   [checkSecurity],
   *   [startApp]
   * );
   * ```
   */
  once(
    check: TriggerFn<TState>,
    actions: readonly ActionFn<TState>[],
    options?: Omit<TriggerOptions, 'repeat'>,
  ): string;
  once(
    check: TriggerFn<TState>,
    conditions: readonly ConditionFn<TState>[],
    actions: readonly ActionFn<TState>[],
    options?: Omit<TriggerOptions, 'repeat'>,
  ): string;
  once(
    check: TriggerFn<TState>,
    actionsOrConditions: readonly ActionFn<TState>[] | readonly ConditionFn<TState>[],
    actionsOrOptions?: readonly ActionFn<TState>[] | Omit<TriggerOptions, 'repeat'>,
    optionsOptional?: Omit<TriggerOptions, 'repeat'>,
  ): string {
    let conditions: readonly ConditionFn<TState>[] | undefined;
    let actions: readonly ActionFn<TState>[];
    let options: Omit<TriggerOptions, 'repeat'> | undefined;

    if (Array.isArray(actionsOrOptions)) {
      conditions = actionsOrConditions as readonly ConditionFn<TState>[];
      actions = actionsOrOptions as readonly ActionFn<TState>[];
      options = optionsOptional;
    } else {
      actions = actionsOrConditions as readonly ActionFn<TState>[];
      options = actionsOrOptions as Omit<TriggerOptions, 'repeat'> | undefined;
    }

    const triggerId = options?.id ?? this._generateTriggerId();
    const trigger: Trigger<TState> = {
      id: triggerId,
      check,
      conditions,
      actions,
      repeat: false,
      delay: options?.delay,
      debounce: options?.debounce,
      cooldown: options?.cooldown,
      maxFires: options?.maxFires,
      priority: options?.priority,
      fireOn: options?.fireOn,
    };

    this.addTrigger(trigger);
    return triggerId;
  }

  /**
   * Create a time-of-day trigger that fires at a specific wall-clock time.
   *
   * Time is interpreted in the host's local timezone. Accepts `"HH:MM"`
   * (24-hour) or `"H:MMam"` / `"H:MMpm"` (12-hour, case-insensitive). By
   * default repeats daily at the same wall-clock time; pass `{ once: true }`
   * to fire only on the next occurrence and self-remove.
   *
   * @param time - Time-of-day string
   * @param actionsOrConditions - Either actions array or conditions array
   * @param actionsOrOptions - Actions array (when previous arg is conditions) or options
   * @param optionsOptional - Options when using the conditions overload
   * @returns The generated trigger ID
   *
   * @example
   * ```typescript
   * agent.at('21:30', [sendDailyReport]);
   * agent.at('9:30am', [isWeekday], [sendStandupReminder]);
   * agent.at('00:00', [resetCounters], { once: true });
   * ```
   */
  at(time: string, actions: readonly ActionFn<TState>[], options?: AtOptions): string;
  at(
    time: string,
    conditions: readonly ConditionFn<TState>[],
    actions: readonly ActionFn<TState>[],
    options?: AtOptions,
  ): string;
  at(
    time: string,
    actionsOrConditions: readonly ActionFn<TState>[] | readonly ConditionFn<TState>[],
    actionsOrOptions?: readonly ActionFn<TState>[] | AtOptions,
    optionsOptional?: AtOptions,
  ): string {
    const timeOfDay = parseTimeOfDay(time);

    let conditions: readonly ConditionFn<TState>[] | undefined;
    let actions: readonly ActionFn<TState>[];
    let options: AtOptions | undefined;

    if (Array.isArray(actionsOrOptions)) {
      // Overload: at(time, conditions, actions, options?)
      conditions = actionsOrConditions as readonly ConditionFn<TState>[];
      actions = actionsOrOptions as readonly ActionFn<TState>[];
      options = optionsOptional;
    } else {
      // Overload: at(time, actions, options?)
      actions = actionsOrConditions as readonly ActionFn<TState>[];
      options = actionsOrOptions as AtOptions | undefined;
    }

    const once = options?.once === true;
    const triggerId = options?.id ?? this._generateTriggerId();
    let ready = false;

    const check: TriggerFn<TState> = (): boolean => {
      if (ready) {
        ready = false;
        return true;
      }
      return false;
    };

    const stop = (clearReady: boolean): void => {
      const cancel = this._scheduleCancels.get(triggerId);
      if (cancel) {
        cancel();
        this._scheduleCancels.delete(triggerId);
      }
      if (clearReady) {
        ready = false;
      }
    };

    const scheduleNext = (): void => {
      if (!this._triggers.has(triggerId)) {
        return;
      }
      if (this._scheduleCancels.has(triggerId)) {
        return;
      }
      const ms = msUntil(nextOccurrence(timeOfDay));
      const cancel = setLongTimeout(() => {
        this._scheduleCancels.delete(triggerId);
        if (!this._triggers.has(triggerId)) {
          return;
        }
        ready = true;
        this._stateChanged = true;
        this._wake();
        if (!once) {
          scheduleNext();
        }
      }, ms);
      this._scheduleCancels.set(triggerId, cancel);
    };

    this.addTrigger({
      id: triggerId,
      check,
      conditions,
      actions,
      repeat: !once,
      priority: options?.priority,
      maxFires: options?.maxFires,
      cooldown: options?.cooldown,
    });
    this._scheduleControllers.set(triggerId, { start: scheduleNext, stop });
    if (this.isRunning() || this.isPaused()) {
      scheduleNext();
    }
    return triggerId;
  }

  /**
   * Create an interval-based trigger that fires every `interval`.
   *
   * Accepts a positive number of milliseconds, or a string of the form
   * `<number><unit>` where unit is `ms`, `s`, `m`, or `h`.
   *
   * @param interval - Interval as milliseconds or duration string
   * @param actionsOrConditions - Either actions array or conditions array
   * @param actionsOrOptions - Actions array (when previous arg is conditions) or options
   * @param optionsOptional - Options when using the conditions overload
   * @returns The generated trigger ID
   *
   * @example
   * ```typescript
   * agent.every('2h', [refreshFeed]);
   * agent.every(30_000, [hasPendingWork], [flushQueue]);
   * agent.every('5s', [poll], { immediate: true });
   * ```
   */
  every(
    interval: IntervalSpec,
    actions: readonly ActionFn<TState>[],
    options?: EveryOptions,
  ): string;
  every(
    interval: IntervalSpec,
    conditions: readonly ConditionFn<TState>[],
    actions: readonly ActionFn<TState>[],
    options?: EveryOptions,
  ): string;
  every(
    interval: IntervalSpec,
    actionsOrConditions: readonly ActionFn<TState>[] | readonly ConditionFn<TState>[],
    actionsOrOptions?: readonly ActionFn<TState>[] | EveryOptions,
    optionsOptional?: EveryOptions,
  ): string {
    const intervalMs = parseInterval(interval);

    let conditions: readonly ConditionFn<TState>[] | undefined;
    let actions: readonly ActionFn<TState>[];
    let options: EveryOptions | undefined;

    if (Array.isArray(actionsOrOptions)) {
      // Overload: every(interval, conditions, actions, options?)
      conditions = actionsOrConditions as readonly ConditionFn<TState>[];
      actions = actionsOrOptions as readonly ActionFn<TState>[];
      options = optionsOptional;
    } else {
      // Overload: every(interval, actions, options?)
      actions = actionsOrConditions as readonly ActionFn<TState>[];
      options = actionsOrOptions as EveryOptions | undefined;
    }

    const triggerId = options?.id ?? this._generateTriggerId();
    let ready = false;

    const check: TriggerFn<TState> = (): boolean => {
      if (ready) {
        ready = false;
        return true;
      }
      return false;
    };

    const stop = (clearReady: boolean): void => {
      const cancel = this._scheduleCancels.get(triggerId);
      if (cancel) {
        cancel();
        this._scheduleCancels.delete(triggerId);
      }
      if (clearReady) {
        ready = false;
      }
    };

    const scheduleNext = (): void => {
      if (!this._triggers.has(triggerId)) {
        return;
      }
      if (this._scheduleCancels.has(triggerId)) {
        return;
      }
      const cancel = setLongTimeout(() => {
        this._scheduleCancels.delete(triggerId);
        if (!this._triggers.has(triggerId)) {
          return;
        }
        ready = true;
        this._stateChanged = true;
        this._wake();
        scheduleNext();
      }, intervalMs);
      this._scheduleCancels.set(triggerId, cancel);
    };

    this.addTrigger({
      id: triggerId,
      check,
      conditions,
      actions,
      repeat: true,
      priority: options?.priority,
      maxFires: options?.maxFires,
      cooldown: options?.cooldown,
    });
    this._scheduleControllers.set(triggerId, { start: scheduleNext, stop });
    if (this.isRunning() || this.isPaused()) {
      scheduleNext();
    }

    if (options?.immediate === true) {
      ready = true;
      this._stateChanged = true;
      this._wake();
    }

    return triggerId;
  }
}
