/** Message from the pool to a worker. `request` is JSON text so no object crosses into the sandbox. */
export interface Job {
  readonly id: number;
  readonly code: string;
  readonly request: string;
  readonly maxOutputBytes: number;
}

/** Message from a worker back to the pool. */
export type JobResult =
  | { readonly id: number; readonly kind: 'done'; readonly json: string }
  | { readonly id: number; readonly kind: 'error'; readonly message: string }
  | { readonly id: number; readonly kind: 'over_budget'; readonly bytes: number };
