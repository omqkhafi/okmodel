/**
 * Stops the Run worker.
 *
 * During the database download the worker is terminated at once, so a late
 * message cannot be delivered. After the database is ready the worker is
 * asked to close the database and is terminated on its next message.
 */

/** How far the current press got. */
export type RunPhase = "download" | "run";

/** The worker methods the page uses to stop a press. */
export type StoppableWorker = {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
};

/**
 * Stops `worker` for the current phase.
 *
 * @param worker - The open worker
 * @param phase - `download` until the database is ready, then `run`
 */
export function stopRunWorker(worker: StoppableWorker, phase: RunPhase): void {
  if (phase === "download") {
    worker.onmessage = null;
    worker.terminate();
    return;
  }
  worker.postMessage({ type: "abort" });
  worker.onmessage = () => {
    worker.terminate();
  };
}
