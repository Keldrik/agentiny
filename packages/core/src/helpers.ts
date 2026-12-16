import { AgentError } from './errors';
import type { Trigger } from './types';

/**
 * Validate a trigger definition before registering it on an Agent.
 *
 * @throws {AgentError} With `DUPLICATE_TRIGGER` or `INVALID_ARGUMENT` on invalid input.
 */
export function validateTrigger<TState>(
  trigger: Trigger<TState>,
  existingTriggers: ReadonlyMap<string, Trigger<TState>>,
): void {
  // Validate id first — the duplicate check below keys on it.
  if (typeof trigger.id !== 'string' || trigger.id.length === 0) {
    throw new AgentError('Trigger id must be a non-empty string', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
    });
  }
  if (existingTriggers.has(trigger.id)) {
    throw new AgentError(`Trigger with id "${trigger.id}" already exists`, 'DUPLICATE_TRIGGER', {
      triggerId: trigger.id,
    });
  }
  if (typeof trigger.check !== 'function') {
    throw new AgentError('Trigger check must be a function', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
    });
  }
  if (!Array.isArray(trigger.actions) || trigger.actions.some((a) => typeof a !== 'function')) {
    throw new AgentError('Trigger actions must be an array of functions', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
    });
  }
  if (
    trigger.conditions !== undefined &&
    (!Array.isArray(trigger.conditions) || trigger.conditions.some((c) => typeof c !== 'function'))
  ) {
    throw new AgentError('Trigger conditions must be an array of functions', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
    });
  }
  if (trigger.delay !== undefined && (!Number.isFinite(trigger.delay) || trigger.delay < 0)) {
    throw new AgentError('delay must be a non-negative finite number', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      delay: trigger.delay,
    });
  }
  if (
    trigger.debounce !== undefined &&
    (!Number.isFinite(trigger.debounce) || trigger.debounce < 0)
  ) {
    throw new AgentError('debounce must be a non-negative finite number', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      debounce: trigger.debounce,
    });
  }
  if (
    trigger.delay !== undefined &&
    trigger.delay > 0 &&
    trigger.debounce !== undefined &&
    trigger.debounce > 0
  ) {
    throw new AgentError('Trigger cannot set both delay and debounce', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      delay: trigger.delay,
      debounce: trigger.debounce,
    });
  }
  if (
    trigger.cooldown !== undefined &&
    (!Number.isFinite(trigger.cooldown) || trigger.cooldown < 0)
  ) {
    throw new AgentError('cooldown must be a non-negative finite number', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      cooldown: trigger.cooldown,
    });
  }
  if (trigger.fireOn !== undefined && trigger.fireOn !== 'level' && trigger.fireOn !== 'edge') {
    throw new AgentError('fireOn must be "level" or "edge"', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      fireOn: trigger.fireOn,
    });
  }
  if (trigger.priority !== undefined && !Number.isFinite(trigger.priority)) {
    throw new AgentError('priority must be a finite number', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      priority: trigger.priority,
    });
  }
  if (
    trigger.maxFires !== undefined &&
    (!Number.isInteger(trigger.maxFires) || trigger.maxFires <= 0)
  ) {
    throw new AgentError('maxFires must be a positive integer', 'INVALID_ARGUMENT', {
      triggerId: trigger.id,
      maxFires: trigger.maxFires,
    });
  }
}
