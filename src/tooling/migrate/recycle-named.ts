/**
 * Closes the named clients of this process after a migration ran in it.
 *
 * A migration can change the result type of a column. A named statement the
 * server already planned then fails with "cached plan must not change result
 * type", so the named client is closed and the next named call opens a new one.
 * Every `named()` value registers its own recycle function under a global
 * symbol, so this module imports nothing from the runtime.
 */

const RECYCLE = Symbol.for("okm.named.recycle");

/** Recycles every named client opened by a `named()` value in this process. */
export async function recycleNamed(): Promise<void> {
  const hooks = (globalThis as { [RECYCLE]?: ReadonlySet<() => Promise<void>> })[RECYCLE];
  if (hooks !== undefined) await Promise.all([...hooks].map((recycle) => recycle()));
}
