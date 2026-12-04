/**
 * Loads the validation engine ahead of the first call.
 *
 * The engine is a separate chunk that loads on the first validation. Until
 * it has loaded, a Standard Schema `validate` returns a promise. After it,
 * a body with no async rule is answered without one.
 */

import { loadEngine } from "./load.js";

/**
 * Loads the validation engine now.
 *
 * Await it once at startup, before the first request, and every later
 * `~standard.validate` call that has no async rule on its path returns its
 * result directly, with no promise. Calling it again is free. A failed import
 * rejects here and rejects again on the next call.
 *
 * @returns A promise that settles when the engine is loaded
 */
export async function preloadValidation(): Promise<void> {
  await loadEngine();
}
