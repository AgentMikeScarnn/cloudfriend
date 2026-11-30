import { OriginError } from '../fixtures/errors';

/**
 * Raised when a promise does not settle before its deadline.
 * Contract: `limitMs` is the budget that was exceeded.
 * Failure mode: carries code `DEADLINE_EXCEEDED`.
 * Ordering: rejected from a timer callback; the guarded promise keeps running.
 */
export class DeadlineError extends OriginError {
  readonly limitMs: number;

  constructor(limitMs: number) {
    super('DEADLINE_EXCEEDED', `operation exceeded ${limitMs} ms`);
    this.limitMs = limitMs;
  }
}

/**
 * Resolve after `ms` milliseconds.
 * Contract: non positive or non finite values resolve on the next macrotask.
 * Failure mode: never rejects.
 * Ordering: uses `setTimeout`, so fake timers control it in tests.
 */
export function delay(ms: number): Promise<void> {
  const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise((resolve) => {
    setTimeout(resolve, wait);
  });
}

/**
 * Race `work` against a deadline.
 * Contract: settles with the result of `work` when it finishes within `limitMs`.
 * Failure mode: rejects with `DeadlineError` otherwise; `work` is not cancelled.
 * Ordering: the timer is cleared as soon as `work` settles.
 */
export function withDeadline<T>(work: Promise<T>, limitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(limitMs)), limitMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Handle of a debounced function.
 * Contract: `call` restarts the quiet period, `flush` runs a pending call now, `cancel` drops it.
 * Failure mode: errors thrown by the wrapped function propagate from `flush` and from the timer.
 * Ordering: at most one invocation per quiet period, always after the last `call`.
 */
export interface Debounced {
  call(): void;
  flush(): void;
  cancel(): void;
  pending(): boolean;
}

/**
 * Debounce `fn` by `waitMs`.
 * Contract: `fn` runs once, `waitMs` after the most recent `call`.
 * Failure mode: none by itself, see `Debounced`.
 * Ordering: single threaded; relies on `setTimeout` ordering only.
 */
export function debounce(fn: () => void, waitMs: number): Debounced {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const run = (): void => {
    timer = null;
    fn();
  };
  return {
    call: () => {
      cancel();
      timer = setTimeout(run, waitMs);
    },
    flush: () => {
      if (timer === null) return;
      cancel();
      fn();
    },
    cancel,
    pending: () => timer !== null,
  };
}
