/**
 * Byte size of each database file the worker fetches, by hashed file name.
 *
 * Empty here so a test and the typecheck need no build. `site/scripts/docs-run-prepare.ts`
 * replaces this module in the bundle with the real sizes, which is what lets
 * the download show how much is left.
 */
export const RUN_ASSET_BYTES: Readonly<Record<string, number>> = {};
