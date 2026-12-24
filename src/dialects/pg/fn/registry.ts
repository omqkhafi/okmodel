/**
 * Process-wide list of routines `fn()` declared.
 *
 * `okm call` reads it after the schema module loads. The scan replaces a
 * declaration that matches on schema, name, kind, and argument types. At 400
 * procedures the scan is about 50 microseconds each, so the list stays an array.
 */

import type { ProcedureSpec } from "./index.js";

/** One routine `fn()` remembered for `okm call`. */
export type RegisteredRoutine = {
  schema: string;
  name: string;
  routine: "function" | "procedure";
  spec: ProcedureSpec;
};

const registered: RegisteredRoutine[] = [];

/**
 * Stores a declaration, replacing one with the same identity.
 *
 * @param entry - The declaration `fn()` just built
 */
export function rememberRoutine(entry: RegisteredRoutine): void {
  const index = registered.findIndex(
    (item) =>
      item.schema === entry.schema &&
      item.name === entry.name &&
      item.routine === entry.routine &&
      item.spec.arguments.length === entry.spec.arguments.length &&
      item.spec.arguments.every(
        (argument, at) =>
          argument.sqlType === entry.spec.arguments[at]?.sqlType &&
          argument.mode === entry.spec.arguments[at]?.mode,
      ),
  );
  if (index >= 0) registered[index] = entry;
  else registered.push(entry);
}

/**
 * Empties the list. A command starts with it, so `okm call` sees only what its
 * own schema load declared when one process runs several commands.
 */
export function forgetRoutines(): void {
  registered.length = 0;
}

/**
 * Routines declared by `fn()` in this process.
 *
 * @returns The declarations, in source order
 */
export function registeredRoutines(): readonly RegisteredRoutine[] {
  return registered;
}
