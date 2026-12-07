/**
 * Reads the connect option `prepared`.
 *
 * Since 0.12 it holds what `named()` returns, or `"unnamed"`. `"named"` as a
 * string was the old form. The adapters call this so an `open({ prepared: "named" })`
 * is refused too, and does not silently run unnamed.
 */

import { OkmError } from "./error.js";
import type { NamedFeature } from "./feature.js";

/**
 * Returns the named value, or `undefined` for the unnamed protocol.
 *
 * @param prepared - The option as the app wrote it
 * @returns The value from `named()`, or `undefined`
 * @throws OKM1949 for `"named"`
 */
export function namedMode(prepared: unknown): NamedFeature | undefined {
  if (prepared === "named") removedNamed();
  return typeof prepared === "object" && prepared !== null ? (prepared as NamedFeature) : undefined;
}

/** Throws OKM1949 for `prepared: "named"` and `namedMax`. */
export function removedNamed(): never {
  throw new OkmError(
    "OKM1949",
    'prepared: "named" and namedMax were removed. Import { named } from "okmodel/pg/named" and write prepared: named({ max }).',
    { kind: "invalid", fix: { summary: "Import the function and pass the value it returns." } },
  );
}
