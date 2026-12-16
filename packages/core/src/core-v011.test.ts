import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  AgentError,
  AgentStatus,
  executeActions,
  MAX_TIMEOUT_MS,
  parseInterval,
  setLongTimeout,
} from './index';

describe('@agentiny/core 0.11.0 features', () => {
  const agents: Agent<never>[] = [];

  function track<T>(agent: Agent<T>): Agent<T> {
    agents.push(agent as unknown as Agent<never>);
    return agent;
  }

  afterEach(async () => {
    for (const agent of agents.splice(0)) {
      if (agent.isRunning() || agent.isPaused()) {
        await agent.stop();
      }
    }
    vi.useRealTimers();
  });

  describe('ActionContext helpers & functional updateState', () => {
    it('supports functional updateState(prev => partial)', () => {
      const agent = track(new Agent({ initialState: { count: 1, tag: 'a' } }));
      agent.updateState((prev) => ({ count: prev.count + 5 }));
      expect(agent.getState()).toEqual({ count: 6, tag: 'a' });
    });

    it('populates getState, setState, updateState, and emitEvent on ActionContext', async () => {
      interface State {
        step: number;
        summary?: string;
        done?: boolean;
        received?: string;
      }

      const agent = track(new Agent<State>({ initialState: { step: 0 } }));

      // Register downstream trigger BEFORE upstream trigger so in-place mutation
      // alone would have missed it — ctx.updateState must trigger a fresh pass.
      agent.once(
        (s) => Boolean(s.summary) && !s.done,
        [
          (_s, ctx) => {
            ctx?.updateState?.({ done: true });
            ctx?.emitEvent?.('finished', ctx.getState?.().summary ?? '');
          },
        ],
        { priority: 10 },
      );

      agent.once(
        (s) => s.step === 1,
        [
          async (_s, ctx) => {
            await Promise.resolve();
            ctx?.updateState?.((prev) => ({ summary: `step-${prev.step}` }));
          },
        ],
        { priority: 1 },
      );

      agent.on<string>('finished', [
        (_s, ctx) => {
          ctx?.setState?.({ ...ctx.getState!(), received: ctx.payload });
        },
      ]);

      await agent.start();
      agent.updateState({ step: 1 });
      await agent.settle();

      expect(agent.getState()).toEqual({
        step: 1,
        summary: 'step-1',
        done: true,
        received: 'step-1',
      });
    });

    it('preserves signal vs message arity on ctx.emitEvent', async () => {
      const agent = track(new Agent({ initialState: { fired: 0, go: false } }));
      agent.on('ping', [
        (s) => {
          s.fired += 1;
        },
      ]);
      agent.once(
        (s) => s.go,
        [
          (_s, ctx) => {
            ctx?.emitEvent?.('ping');
            ctx?.emitEvent?.('ping');
          },
        ],
      );

      await agent.start();
      agent.updateState({ go: true });
      await agent.settle();

      // Bare signal emissions coalesce to 1 fire
      expect(agent.getState().fired).toBe(1);
    });
  });

  describe('fireOn: "edge"', () => {
    it('fires only on false -> true transitions and re-arms after returning false', async () => {
      const agent = track(new Agent({ initialState: { temp: 20, other: 0 } }));
      const alerts: number[] = [];

      agent.when(
        (s) => s.temp > 30,
        [
          (s) => {
            alerts.push(s.temp);
          },
        ],
        { fireOn: 'edge' },
      );

      await agent.start();
      await agent.settle();
      expect(alerts).toEqual([]);

      // Rising edge: 20 -> 35 (fires)
      agent.updateState({ temp: 35 });
      await agent.settle();
      expect(alerts).toEqual([35]);

      // Still true on another state change: must NOT refire
      agent.updateState({ other: 1 });
      await agent.settle();
      agent.updateState({ temp: 40 });
      await agent.settle();
      expect(alerts).toEqual([35]);

      // Falls to false, then rises again: fires once more
      agent.updateState({ temp: 25 });
      await agent.settle();
      agent.updateState({ temp: 32 });
      await agent.settle();
      expect(alerts).toEqual([35, 32]);
    });

    it('resets edge latch on agent.reset()', async () => {
      const agent = track(new Agent({ initialState: { hot: false } }));
      const fired = vi.fn();

      agent.when((s) => s.hot, [fired], { fireOn: 'edge' });
      await agent.start();
      agent.updateState({ hot: true });
      await agent.settle();
      expect(fired).toHaveBeenCalledTimes(1);

      agent.reset();
      await agent.settle();
      agent.updateState({ hot: true });
      await agent.settle();
      expect(fired).toHaveBeenCalledTimes(2);
    });
  });

  describe('debounce & cooldown', () => {
    it('debounces rapid state updates and settles only after debounced execution runs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const agent = track(new Agent({ initialState: { query: '' } }));
      const calls: string[] = [];

      agent.when(
        (s) => s.query.length > 0,
        [
          (s) => {
            calls.push(s.query);
          },
        ],
        { debounce: 100, fireOn: 'level' },
      );

      await agent.start();
      agent.updateState({ query: 'a' });
      await vi.advanceTimersByTimeAsync(50);
      agent.updateState({ query: 'ab' });
      await vi.advanceTimersByTimeAsync(50);
      agent.updateState({ query: 'abc' });

      expect(calls).toEqual([]);

      const settlePromise = agent.settle();
      await vi.advanceTimersByTimeAsync(150);
      await settlePromise;

      expect(calls).toEqual(['abc']);
    });

    it('cancels pending debounce if check becomes false before timer fires', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const agent = track(new Agent({ initialState: { active: false } }));
      const action = vi.fn();

      agent.when((s) => s.active, [action], { debounce: 100 });

      await agent.start();
      agent.updateState({ active: true });
      await vi.advanceTimersByTimeAsync(50);
      agent.updateState({ active: false });
      await vi.advanceTimersByTimeAsync(200);

      expect(action).not.toHaveBeenCalled();
    });

    it('rejects setting both delay and debounce on the same trigger', () => {
      const agent = track(new Agent({ initialState: {} }));
      expect(() => agent.when(() => true, [() => undefined], { delay: 50, debounce: 50 })).toThrow(
        AgentError,
      );
    });

    it('enforces cooldown between consecutive fires', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const agent = track(new Agent({ initialState: { n: 0 } }));
      const calls: number[] = [];

      agent.when(
        (s) => s.n > 0,
        [
          (s) => {
            calls.push(s.n);
          },
        ],
        { cooldown: 200 },
      );

      await agent.start();
      agent.updateState({ n: 1 });
      await vi.advanceTimersByTimeAsync(30);
      expect(calls).toEqual([1]);

      // Within cooldown window -> skipped
      agent.updateState({ n: 2 });
      await vi.advanceTimersByTimeAsync(50);
      expect(calls).toEqual([1]);

      // Past cooldown window -> fires again
      await vi.advanceTimersByTimeAsync(200);
      agent.updateState({ n: 3 });
      await vi.advanceTimersByTimeAsync(30);
      expect(calls).toEqual([1, 3]);
    });
  });

  describe('convenience overloads & options bags', () => {
    it('supports custom id, priority, and maxFires on when/once/on', async () => {
      const agent = track(new Agent({ initialState: { go: false } }));
      const order: string[] = [];

      const idLow = agent.when(
        (s) => s.go,
        [
          () => {
            order.push('low');
          },
        ],
        { id: 'low-trigger', priority: 1, maxFires: 1 },
      );
      const idHigh = agent.once(
        (s) => s.go,
        [
          () => {
            order.push('high');
          },
        ],
        { id: 'high-trigger', priority: 10 },
      );
      const idEvent = agent.on<number>(
        'tick',
        [
          (_s, ctx) => {
            order.push(`ev:${ctx?.payload}`);
          },
        ],
        { id: 'event-trigger', maxFires: 1 },
      );

      expect(idLow).toBe('low-trigger');
      expect(idHigh).toBe('high-trigger');
      expect(idEvent).toBe('event-trigger');

      await agent.start();
      await agent.settle();
      agent.updateState({ go: true });
      agent.emitEvent('tick', 42);
      await agent.settle();

      expect(order).toEqual(['high', 'low', 'ev:42']);
      expect(agent.getAllTriggers()).toHaveLength(0);
    });
  });

  describe('observability hooks & inspection', () => {
    it('invokes hooks across state changes, checks, conditions, fires, and actions', async () => {
      const trace: string[] = [];
      const agent = track(
        new Agent({
          initialState: { count: 0, allowed: false },
          hooks: {
            onStateChange: (next, prev) => trace.push(`state:${prev.count}->${next.count}`),
            onTriggerCheck: ({ triggerId, matched }) => trace.push(`check:${triggerId}:${matched}`),
            onConditionFail: ({ triggerId }) => trace.push(`condFail:${triggerId}`),
            onTriggerFire: ({ triggerId, fireCount }) =>
              trace.push(`fire:${triggerId}:${fireCount}`),
            onActionStart: ({ triggerId, actionIndex }) =>
              trace.push(`actStart:${triggerId}:${actionIndex}`),
            onActionEnd: ({ triggerId, actionIndex, error }) =>
              trace.push(`actEnd:${triggerId}:${actionIndex}:${error ? error.message : 'ok'}`),
          },
        }),
      );

      agent.when(
        (s) => s.count > 0,
        [(s) => s.allowed],
        [
          () => undefined,
          () => {
            throw new Error('boom');
          },
        ],
        { id: 't1', fireOn: 'edge' },
      );

      await agent.start();
      await agent.settle();
      trace.length = 0;

      // Fails condition
      agent.updateState({ count: 1 });
      await agent.settle();
      expect(trace).toContain('state:0->1');
      expect(trace).toContain('check:t1:true');
      expect(trace).toContain('condFail:t1');

      // Passes condition and runs both actions
      agent.updateState({ allowed: true });
      await agent.settle();
      expect(trace).toContain('fire:t1:1');
      expect(trace).toContain('actStart:t1:0');
      expect(trace).toContain('actEnd:t1:0:ok');
      expect(trace).toContain('actStart:t1:1');
      expect(trace).toContain('actEnd:t1:1:boom');

      const stats = agent.getTriggerStats('t1');
      expect(stats).toMatchObject({
        id: 't1',
        disabled: false,
        fireCount: 1,
        pendingDelay: false,
        pendingDebounce: false,
        cooldownRemainingMs: 0,
      });
      expect(stats?.lastFiredAt).toBeTypeOf('number');

      const inspection = agent.inspect();
      expect(inspection.status).toBe(AgentStatus.Running);
      expect(inspection.triggerCount).toBe(1);
      expect(inspection.triggers).toHaveLength(1);
    });

    it('isolates errors thrown by hooks so the loop keeps running', async () => {
      const errors: Error[] = [];
      const ran = vi.fn();
      const agent = track(
        new Agent({
          initialState: { go: false },
          onError: (err) => errors.push(err),
          hooks: {
            onTriggerFire: () => {
              throw new Error('hook failed');
            },
          },
        }),
      );

      agent.once((s) => s.go, [ran]);
      await agent.start();
      agent.updateState({ go: true });
      await agent.settle();

      expect(ran).toHaveBeenCalledTimes(1);
      expect(errors.map((e) => e.message)).toContain('hook failed');
    });
  });

  describe('maxEventQueueSize', () => {
    it('drops oldest payloads when maxEventQueueSize is exceeded and reports overflow', async () => {
      const dropped: unknown[] = [];
      const received: number[] = [];

      const agent = track(
        new Agent({
          initialState: {},
          maxEventQueueSize: 2,
          onEventQueueOverflow: (_event, payload) => dropped.push(payload),
        }),
      );

      agent.on<number>('jobs', [
        (_s, ctx) => {
          received.push(ctx!.payload!);
        },
      ]);

      // Emit 4 messages while idle -> queue retains only the newest 2 (3, 4)
      agent.emitEvent('jobs', 1);
      agent.emitEvent('jobs', 2);
      agent.emitEvent('jobs', 3);
      agent.emitEvent('jobs', 4);

      expect(agent.inspect().eventChannels['jobs']).toEqual({
        mode: 'message',
        listeners: 1,
        queueLength: 2,
      });

      await agent.start();
      await agent.settle();

      expect(dropped).toEqual([1, 2]);
      expect(received).toEqual([3, 4]);
    });
  });

  describe('long timeout safety & day unit in schedule', () => {
    it('parses day intervals', () => {
      expect(parseInterval('1d')).toBe(86_400_000);
      expect(parseInterval('30d')).toBe(30 * 86_400_000);
    });

    it('chunks setLongTimeout beyond 32-bit MAX_TIMEOUT_MS without overflowing', () => {
      vi.useFakeTimers();
      const cb = vi.fn();
      const total = MAX_TIMEOUT_MS + 5_000;
      const cancel = setLongTimeout(cb, total);

      vi.advanceTimersByTime(MAX_TIMEOUT_MS);
      expect(cb).not.toHaveBeenCalled();

      vi.advanceTimersByTime(4_999);
      expect(cb).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(cb).toHaveBeenCalledTimes(1);
      cancel();
    });

    it('supports custom id and cooldown on at() and every(), and safely cancels 30d every()', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const agent = track(new Agent({ initialState: { ticks: 0 } }));

      const everyId = agent.every(
        '50ms',
        [
          (_s, ctx) => {
            ctx?.updateState?.((prev) => ({ ticks: prev.ticks + 1 }));
          },
        ],
        { id: 'fast-poll', cooldown: 120 },
      );
      const longId = agent.every('30d', [() => undefined], { id: 'monthly-job' });
      const atId = agent.at('23:59', [() => undefined], { id: 'nightly', cooldown: 1000 });

      expect(everyId).toBe('fast-poll');
      expect(longId).toBe('monthly-job');
      expect(atId).toBe('nightly');

      await agent.start();
      // First tick at 50ms fires (ticks=1); second tick at 100ms is within 120ms cooldown (skipped);
      // third tick at 150ms is still < 170ms (skipped); fourth tick at 200ms fires (ticks=2).
      await vi.advanceTimersByTimeAsync(220);
      expect(agent.getState().ticks).toBe(2);

      // Stopping cancels the chunked 30d timer cleanly
      await agent.stop();
      expect(agent.getStatus()).toBe(AgentStatus.Stopped);
    });
  });

  describe('additional edge cases & validation coverage', () => {
    it('validates debounce, cooldown, fireOn, and maxEventQueueSize arguments', () => {
      expect(() => new Agent({ maxEventQueueSize: 0 })).toThrow(AgentError);
      expect(() => new Agent({ maxEventQueueSize: -2 })).toThrow(AgentError);
      expect(() => new Agent({ maxEventQueueSize: 1.5 })).toThrow(AgentError);

      const agent = track(new Agent({ initialState: {} }));
      expect(() => agent.when(() => true, [() => undefined], { debounce: -1 })).toThrow(AgentError);
      expect(() => agent.when(() => true, [() => undefined], { debounce: Number.NaN })).toThrow(
        AgentError,
      );
      expect(() => agent.when(() => true, [() => undefined], { cooldown: -10 })).toThrow(
        AgentError,
      );
      expect(() =>
        agent.when(() => true, [() => undefined], { fireOn: 'invalid' as 'edge' }),
      ).toThrow(AgentError);
    });

    it('fires edge trigger once condition later becomes true while check stays true', async () => {
      const agent = track(new Agent({ initialState: { temp: 40, armed: false } }));
      const fired = vi.fn();

      agent.when((s) => s.temp > 30, [(s) => s.armed], [fired], { fireOn: 'edge' });

      await agent.start();
      await agent.settle();
      expect(fired).not.toHaveBeenCalled();

      // Now condition passes while check is still true -> should fire once
      agent.updateState({ armed: true });
      await agent.settle();
      expect(fired).toHaveBeenCalledTimes(1);

      // Another unrelated change -> latched, must not refire
      agent.updateState({ temp: 45 });
      await agent.settle();
      expect(fired).toHaveBeenCalledTimes(1);
    });

    it('supports debounced message-channel events, exposes pendingDebounce/cooldownRemainingMs, and cancels on stop/remove', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const agent = track(new Agent({ initialState: {} }));
      const seen: string[] = [];

      const id = agent.on<string>(
        'search',
        [
          (_s, ctx) => {
            seen.push(ctx?.payload ?? '');
          },
        ],
        { id: 'search-debounced', debounce: 100, cooldown: 500 },
      );

      await agent.start();
      await vi.advanceTimersByTimeAsync(20);

      agent.emitEvent('search', 'a');
      await vi.advanceTimersByTimeAsync(30);
      expect(agent.getTriggerStats(id)?.pendingDebounce).toBe(true);

      agent.emitEvent('search', 'ab');
      await vi.advanceTimersByTimeAsync(120);

      expect(seen).toEqual(['ab']);
      const statsAfter = agent.getTriggerStats(id);
      expect(statsAfter?.fireCount).toBe(1);
      expect(statsAfter?.pendingDebounce).toBe(false);
      expect((statsAfter?.cooldownRemainingMs ?? 0) > 0).toBe(true);
      expect(agent.getTriggerStats('does-not-exist')).toBeUndefined();

      // Arm another debounce on a second trigger and cancel via removeTrigger
      const cancelledAction = vi.fn();
      const cancelId = agent.when(() => true, [cancelledAction], { debounce: 200 });
      await vi.advanceTimersByTimeAsync(50);
      expect(agent.getTriggerStats(cancelId)?.pendingDebounce).toBe(true);
      agent.removeTrigger(cancelId);
      await vi.advanceTimersByTimeAsync(300);
      expect(cancelledAction).not.toHaveBeenCalled();
    });

    it('supports 4-arg overloads on once() and on() and inspects signal & unassigned channels', async () => {
      const agent = track(new Agent({ initialState: { ok: false, log: [] as string[] } }));

      agent.once(
        (s) => s.ok,
        [(s, ctx) => Boolean(ctx?.getState?.().ok) && s.log.length === 0],
        [
          (_s, ctx) => {
            ctx?.updateState?.((prev) => ({ log: [...prev.log, 'once-4arg'] }));
          },
        ],
        { id: 'once-4', priority: 5 },
      );

      agent.on<string>(
        'msg',
        [(_s, ctx) => ctx?.payload === 'go'],
        [
          (_s, ctx) => {
            ctx?.updateState?.((prev) => ({ log: [...prev.log, `msg:${ctx.payload}`] }));
          },
        ],
        { id: 'on-4', repeat: false },
      );

      agent.on('sig', [() => undefined]);
      agent.on('unused', [() => undefined]);

      await agent.start();
      await agent.settle();
      agent.emitEvent('sig');
      agent.updateState({ ok: true });
      agent.emitEvent('msg', 'go');
      await agent.settle();

      expect(agent.getState().log).toEqual(['once-4arg', 'msg:go']);
      const inspection = agent.inspect();
      expect(inspection.eventChannels['sig']?.mode).toBe('signal');
      expect(inspection.eventChannels['unused']?.mode).toBe('unassigned');
    });

    it('clamps slow listener cursor on maxEventQueueSize overflow and isolates overflow hook errors', async () => {
      const errors: Error[] = [];
      const fast: number[] = [];
      const slow: number[] = [];
      let allowSlow = false;

      const agent = track(
        new Agent({
          initialState: {},
          maxEventQueueSize: 2,
          onError: (e) => errors.push(e),
          onEventQueueOverflow: () => {
            throw new Error('overflow hook failed');
          },
        }),
      );

      agent.on<number>('stream', [(_s, ctx) => void fast.push(ctx!.payload!)]);
      agent.on<number>('stream', [() => allowSlow], [(_s, ctx) => void slow.push(ctx!.payload!)]);

      await agent.start();
      await agent.settle();

      agent.emitEvent('stream', 1);
      await agent.settle();
      expect(fast).toEqual([1]);
      expect(slow).toEqual([]);

      // Emit 2 and 3 while slow is blocked -> queue capped to 2 items ([2, 3]); item 1 dropped for slow
      agent.emitEvent('stream', 2);
      agent.emitEvent('stream', 3);
      await agent.settle();
      expect(fast).toEqual([1, 2, 3]);

      allowSlow = true;
      agent.updateState({}); // wake loop
      await agent.settle();
      expect(slow).toEqual([2, 3]);
      expect(errors.some((e) => e.message === 'overflow hook failed')).toBe(true);
    });

    it('invokes standalone executeActions hooks with timing and error info', async () => {
      const events: string[] = [];
      const errs = await executeActions(
        [
          () => undefined,
          () => {
            throw new Error('step2');
          },
        ],
        {},
        { signal: new AbortController().signal, triggerId: 'manual' },
        {
          onActionStart: ({ triggerId, actionIndex }) =>
            events.push(`start:${triggerId}:${actionIndex}`),
          onActionEnd: ({ triggerId, actionIndex, durationMs, error }) =>
            events.push(
              `end:${triggerId}:${actionIndex}:${durationMs >= 0}:${error?.message ?? 'ok'}`,
            ),
        },
      );

      expect(errs).toHaveLength(1);
      expect(events).toEqual([
        'start:manual:0',
        'end:manual:0:true:ok',
        'start:manual:1',
        'end:manual:1:true:step2',
      ]);
    });
  });
});
