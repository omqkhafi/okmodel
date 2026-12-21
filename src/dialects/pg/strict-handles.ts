/**
 * The column handles a table callback reads, with a missing one refused.
 */

import { definition } from "./misuse.js";

/** Keys a runtime probes on any object. A missing handle with one of these names is not a typo. */
const PROBED = new Set(["then", "toJSON", "asymmetricMatch", "nodeType", "$$typeof"]);

/**
 * Wraps a table's column handles so a callback that reads a missing one fails.
 *
 * `sql` prints an `undefined` interpolation as `null`, so a typo such as `c.nope` would
 * otherwise reach the database as `upper(null)`. Symbols and the keys every object has are
 * passed through.
 *
 * @param table - Table name, for the message
 * @param handles - Every column handle of the table
 * @returns A view that throws OKM1060 on an unknown field name
 */
export function strictHandles<THandles extends Readonly<Record<string, unknown>>>(
  table: string,
  handles: THandles,
): THandles {
  return new Proxy(handles, {
    get(target, key, receiver) {
      if (typeof key !== "string" || Object.hasOwn(target, key) || PROBED.has(key)) {
        return Reflect.get(target, key, receiver);
      }
      if (key in Object.prototype) return Reflect.get(target, key, receiver);
      const names = Object.keys(target);
      return definition(
        `Table ${table} has no column handle named ${key}. Accepted handles: ${names.length === 0 ? "(none)" : names.join(", ")}.`,
        "Use a field name of the table or of one of its traits.",
      );
    },
  });
}
