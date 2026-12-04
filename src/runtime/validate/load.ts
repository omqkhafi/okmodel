/**
 * The only static reference to the validation engine.
 *
 * A no-validation app does not import this module, so its total graph does
 * not include the engine chunk. A failed import rejects the call that asked
 * for it, and the same promise is reused so a later call fails the same way.
 */

type Engine = typeof import("./engine.js");

let engine: Promise<Engine> | undefined;
let loaded: Engine | undefined;

/**
 * Loads the validation engine.
 *
 * @returns The engine module
 */
export function loadEngine(): Promise<Engine> {
  engine ??= import("./engine.js").then((module) => (loaded = module));
  return engine;
}

/**
 * The engine, when it has loaded.
 *
 * @returns The engine module, or `undefined` before the first load finished
 */
export function loadedEngine(): Engine | undefined {
  return loaded;
}

/**
 * Runs a call that may answer now or later and always returns a promise.
 *
 * A throw becomes a rejection, as it would in an `async` function.
 *
 * @param call - The engine call
 * @returns A promise of what the call returns
 */
export function settled<T>(call: () => T | PromiseLike<T>): Promise<T> {
  try {
    return Promise.resolve(call());
  } catch (error) {
    return Promise.reject(error);
  }
}
