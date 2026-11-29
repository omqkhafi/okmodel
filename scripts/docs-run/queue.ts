/**
 * One worker's runs, in order.
 *
 * A new press aborts the previous signal and waits until that run has closed
 * its database before opening another. The timer starts when the run calls
 * `arm`, which is after the database is ready, not while its files load.
 */

import { RUN_TIMEOUT_MS } from "../../site/lib/run-protocol.js";

/** Starts and cancels runs. */
export type RunQueue = {
  /**
   * Aborts the run in flight and starts another when that run finishes.
   *
   * @param id - Compiled example id
   * @param generation - Press id from the button
   */
  start(id: string, generation: number): void;
  /** Aborts the run in flight. */
  abort(): void;
  /** Resolves when the last start has finished. */
  settled(): Promise<void>;
};

/**
 * Serializes runs and applies the timeout.
 *
 * @param run - One example against a fresh signal. Call `arm` when the database is ready
 * @param timeoutMs - Abort delay after `arm`. The default is {@link RUN_TIMEOUT_MS}
 */
export function createRunQueue(
  run: (signal: AbortSignal, generation: number, id: string, arm: () => void) => Promise<void>,
  timeoutMs = RUN_TIMEOUT_MS,
): RunQueue {
  let current: AbortController | undefined;
  let chain = Promise.resolve();
  return {
    start(id, generation) {
      current?.abort("leave");
      const controller = new AbortController();
      current = controller;
      chain = chain
        .catch(() => undefined)
        .then(() => {
          if (controller.signal.aborted && controller.signal.reason !== "timeout") return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const arm = (): void => {
            if (timer !== undefined || controller.signal.aborted) return;
            timer = setTimeout(() => {
              if (!controller.signal.aborted) controller.abort("timeout");
            }, timeoutMs);
          };
          return run(controller.signal, generation, id, arm).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          });
        });
    },
    abort() {
      current?.abort("leave");
    },
    settled() {
      return chain.catch(() => undefined);
    },
  };
}
