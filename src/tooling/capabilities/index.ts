/**
 * Dialect capability registry.
 *
 * Tooling only. The featureless app does not import this module.
 */

export { assertSupported, formatEmulation, registryProblems } from "./check.js";
export { collectTestTitles } from "./titles.js";
export { POSTGRES_FEATURES } from "./postgres.js";
export type { FeatureEntry, Registry, Support } from "./types.js";
export { SESSION_SETTINGS, assertSessionSettings } from "./session.js";
