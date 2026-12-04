import { request } from 'undici';
import { signRequest } from '@cloudfriend/control';
import type { ConfigSnapshot } from '@cloudfriend/control';

export interface PollOptions {
  /** Base URL of the control API. */
  readonly url: string;
  /** Shared HMAC secret used to sign the config request. */
  readonly secret: string;
  /** Delay between polls in milliseconds. Default 2000. */
  readonly intervalMs?: number;
  readonly onError?: (error: Error) => void;
}

export interface ConfigPoller {
  /** Resolves after the first snapshot was applied. */
  readonly ready: Promise<void>;
  stop(): void;
}

export async function fetchConfig(url: string, secret: string): Promise<ConfigSnapshot> {
  const path = '/v1/config';
  const response = await request(new URL(path, url), {
    method: 'GET',
    headers: signRequest(secret, { method: 'GET', path }),
    headersTimeout: 5000,
    bodyTimeout: 5000,
  });
  if (response.statusCode !== 200) {
    await response.body.dump();
    throw new Error(`control answered ${response.statusCode} for ${path}`);
  }
  return (await response.body.json()) as ConfigSnapshot;
}

/**
 * Keep a consumer in step with the control plane. The snapshot is applied when its version differs
 * from the last one applied; a failed poll keeps the current configuration and is retried.
 */
export function pollControl(apply: (snapshot: ConfigSnapshot) => void, options: PollOptions): ConfigPoller {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let applied: number | null = null;
  let announce: (() => void) | null = null;
  const ready = new Promise<void>((resolve) => {
    announce = resolve;
  });

  const tick = async (): Promise<void> => {
    try {
      const snapshot = await fetchConfig(options.url, options.secret);
      if (!stopped && snapshot.version !== applied) {
        apply(snapshot);
        applied = snapshot.version;
      }
      announce?.();
      announce = null;
    } catch (error: unknown) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
    if (!stopped) timer = setTimeout(() => void tick(), options.intervalMs ?? 2000);
  };
  void tick();

  return {
    ready,
    stop: () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    },
  };
}
