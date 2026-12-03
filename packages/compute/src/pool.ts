import * as path from 'path';
import { Worker } from 'worker_threads';
import type { Job, JobResult } from './protocol';

/** What a handler receives. Everything is plain data. */
export interface ComputeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What a handler produces, after normalisation. */
export interface ComputeResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface PoolOptions {
  /** Number of worker threads. Fixed for the lifetime of the pool. Default 4. */
  readonly size?: number;
  /** Wall clock limit per request in milliseconds, queue time excluded. Default 1000. */
  readonly timeoutMs?: number;
  /** Byte budget for the serialised handler result. Default 1 MiB. */
  readonly maxOutputBytes?: number;
  /** Byte budget for handler source plus serialised request. Default 256 KiB. */
  readonly maxInputBytes?: number;
  /** Heap budget of each worker in MiB. Default 64. */
  readonly memoryLimitMb?: number;
  /** Requests allowed to wait for a worker before new ones are rejected. Default 1024. */
  readonly maxQueue?: number;
}

/** The handler ran past its wall clock limit. Its worker was terminated and replaced. */
export class ComputeTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`handler exceeded ${timeoutMs} ms`);
    this.name = 'ComputeTimeoutError';
  }
}

/** A byte budget was exceeded. For output and heap budgets the worker was terminated and replaced. */
export class ComputeBudgetError extends Error {
  constructor(
    readonly budget: 'input' | 'output' | 'memory',
    message: string,
  ) {
    super(message);
    this.name = 'ComputeBudgetError';
  }
}

/** The handler threw, did not compile or returned something that is not a response. */
export class ComputeHandlerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComputeHandlerError';
  }
}

/** The pool cannot take the request: it is closed or its queue is full. */
export class ComputeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComputeUnavailableError';
  }
}

interface Pending {
  readonly job: Job;
  readonly resolve: (response: ComputeResponse) => void;
  readonly reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  active: Pending | null;
  timer: NodeJS.Timeout | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalise(json: string): ComputeResponse {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed)) throw new ComputeHandlerError('handler produced no result');
  if (parsed.ok !== true) throw new ComputeHandlerError(typeof parsed.error === 'string' ? parsed.error : 'handler failed');
  const value = parsed.value;
  if (!isRecord(value)) throw new ComputeHandlerError('handler must return an object with status, headers and body');
  const status = value.status ?? 200;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    throw new ComputeHandlerError('status must be an integer within [100, 599]');
  }
  const headers: Record<string, string> = {};
  if (value.headers !== undefined) {
    if (!isRecord(value.headers)) throw new ComputeHandlerError('headers must be an object');
    for (const [name, header] of Object.entries(value.headers)) {
      if (typeof header !== 'string' || !/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(name) || /[\r\n]/.test(header)) {
        throw new ComputeHandlerError(`header "${name}" is not a valid string header`);
      }
      headers[name.toLowerCase()] = header;
    }
  }
  let body = '';
  if (typeof value.body === 'string') {
    body = value.body;
  } else if (value.body !== undefined && value.body !== null) {
    body = JSON.stringify(value.body);
    headers['content-type'] ??= 'application/json';
  }
  return { status, headers, body };
}

/**
 * Fixed size pool of worker threads. Each request is evaluated by one worker in a fresh `vm`
 * context. A request that runs past the wall clock limit or past a byte budget costs the worker its
 * life: the thread is terminated and a new one takes its slot, so no state survives.
 */
export class WorkerPool {
  readonly size: number;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxInputBytes: number;
  private readonly memoryLimitMb: number;
  private readonly maxQueue: number;
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 1;
  private replacedCount = 0;
  private closed = false;

  constructor(options: PoolOptions = {}) {
    this.size = options.size ?? 4;
    if (!Number.isInteger(this.size) || this.size < 1) throw new RangeError('pool size must be a positive integer');
    this.timeoutMs = options.timeoutMs ?? 1000;
    this.maxOutputBytes = options.maxOutputBytes ?? 1 << 20;
    this.maxInputBytes = options.maxInputBytes ?? 256 << 10;
    this.memoryLimitMb = options.memoryLimitMb ?? 64;
    this.maxQueue = options.maxQueue ?? 1024;
    for (let i = 0; i < this.size; i += 1) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    const worker = new Worker(path.join(__dirname, 'worker.js'), {
      resourceLimits: { maxOldGenerationSizeMb: this.memoryLimitMb, maxYoungGenerationSizeMb: Math.max(1, Math.floor(this.memoryLimitMb / 4)) },
      env: {},
      stdin: false,
    });
    const slot: Slot = { worker, active: null, timer: null };
    worker.on('message', (result: JobResult) => this.onResult(slot, result));
    worker.on('error', (error: Error & { code?: string }) => {
      const outOfMemory = error.code === 'ERR_WORKER_OUT_OF_MEMORY';
      this.retire(slot, outOfMemory ? new ComputeBudgetError('memory', `handler exceeded the ${this.memoryLimitMb} MiB heap budget`) : new ComputeHandlerError('worker failed'));
    });
    worker.on('exit', () => {
      if (slot.worker === worker && !this.closed) this.retire(slot, new ComputeHandlerError('worker exited'));
    });
    return slot;
  }

  /** Terminate the worker of a slot, fail its request and put a fresh worker in its place. */
  private retire(slot: Slot, reason: Error): void {
    const index = this.slots.indexOf(slot);
    if (index === -1) return;
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.active?.reject(reason);
    slot.active = null;
    void slot.worker.terminate();
    if (this.closed) {
      this.slots.splice(index, 1);
      return;
    }
    this.slots[index] = this.spawn();
    this.replacedCount += 1;
    this.dispatch();
  }

  private onResult(slot: Slot, result: JobResult): void {
    const pending = slot.active;
    if (pending === null || pending.job.id !== result.id) return;
    if (result.kind === 'over_budget') {
      this.retire(slot, new ComputeBudgetError('output', `handler result of ${result.bytes} bytes exceeds the ${this.maxOutputBytes} byte budget`));
      return;
    }
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    slot.active = null;
    if (result.kind === 'error') {
      pending.reject(new ComputeHandlerError(result.message));
    } else {
      try {
        pending.resolve(normalise(result.json));
      } catch (error: unknown) {
        pending.reject(error instanceof Error ? error : new ComputeHandlerError('handler result is unusable'));
      }
    }
    this.dispatch();
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (this.queue.length === 0) return;
      if (slot.active !== null) continue;
      const pending = this.queue.shift() as Pending;
      slot.active = pending;
      slot.timer = setTimeout(() => this.retire(slot, new ComputeTimeoutError(this.timeoutMs)), this.timeoutMs);
      slot.worker.postMessage(pending.job);
    }
  }

  /**
   * Run `code`, the source of a function `(request) => ({ status, headers, body })`, against a request.
   * Rejects with one of the `Compute*Error` classes; never resolves with a partial response.
   */
  run(code: string, request: ComputeRequest): Promise<ComputeResponse> {
    if (this.closed) return Promise.reject(new ComputeUnavailableError('pool is closed'));
    const serialised = JSON.stringify(request);
    const inputBytes = Buffer.byteLength(code, 'utf8') + Buffer.byteLength(serialised, 'utf8');
    if (inputBytes > this.maxInputBytes) {
      return Promise.reject(new ComputeBudgetError('input', `handler and request of ${inputBytes} bytes exceed the ${this.maxInputBytes} byte budget`));
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new ComputeUnavailableError('compute queue is full'));
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId, code, request: serialised, maxOutputBytes: this.maxOutputBytes };
      this.nextId += 1;
      this.queue.push({ job, resolve, reject });
      this.dispatch();
    });
  }

  stats(): { size: number; busy: number; queued: number; replaced: number; threadIds: number[] } {
    return {
      size: this.slots.length,
      busy: this.slots.filter((slot) => slot.active !== null).length,
      queued: this.queue.length,
      replaced: this.replacedCount,
      threadIds: this.slots.map((slot) => slot.worker.threadId),
    };
  }

  /** Reject everything still queued or running and terminate all workers. */
  async close(): Promise<void> {
    this.closed = true;
    const reason = new ComputeUnavailableError('pool is closed');
    for (const pending of this.queue.splice(0)) pending.reject(reason);
    const slots = this.slots.splice(0);
    await Promise.all(
      slots.map((slot) => {
        if (slot.timer !== null) clearTimeout(slot.timer);
        slot.active?.reject(reason);
        return slot.worker.terminate();
      }),
    );
  }
}
