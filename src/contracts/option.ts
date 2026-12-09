/**
 * The one refusal for an option a call does not accept (OKM1120).
 *
 * A key the call does not take, and a value an option does not take, are the same error with one
 * shape: a sentence that names the key, and a fix that lists the accepted set with a
 * did-you-mean when a name is close. `connect`, `schema`, `table`, the column builders, `named`,
 * `listen`, and the CLI config all call these two functions, so the text is in one place.
 */

import { OkmError } from "./error.js";
import type { NamedFeature } from "./feature.js";
import { nearestName } from "./nearest.js";

/**
 * Throws OKM1120 for an option key the call does not take.
 *
 * @param where - The call, such as `connect()` or `Table orders`
 * @param key - The key that was passed
 * @param accepted - Every key the call takes
 * @param note - What to write for this key, when the call has a place for it
 */
export function refuseOption(
  where: string,
  key: string,
  accepted: readonly string[],
  note?: string,
): never {
  const close = nearestName(key, accepted);
  const list =
    accepted.length === 0 ? "It takes no options." : `Accepted options: ${accepted.join(", ")}.`;
  const set = note === undefined ? list : `${note} ${list}`;
  throw new OkmError("OKM1120", `${where} does not accept the option \`${key}\`.`, {
    fix: {
      summary: close === undefined ? set : `${set} Did you mean \`${close}\`?`,
      ...(close === undefined ? {} : { suggestion: close }),
    },
  });
}

/**
 * Throws OKM1120 for a value one option does not take.
 *
 * @param message - One sentence naming the option and what it takes
 * @param fix - The value to pass, as one sentence
 */
export function invalidOption(message: string, fix: string): never {
  throw new OkmError("OKM1120", message, { fix: { summary: fix } });
}

/**
 * Refuses every own key of `options` that `accepted` does not list.
 *
 * A value that is not an object is left to the caller.
 *
 * @param where - The call, named in the error
 * @param options - What the caller passed
 * @param accepted - Every key the call takes
 * @param note - What to write for a key the call does not take, when the call has a place for it
 */
export function closedKeys(
  where: string,
  options: unknown,
  accepted: readonly string[],
  note?: string,
): void {
  if (typeof options !== "object" || options === null) return;
  for (const key of Object.keys(options)) {
    if (!accepted.includes(key)) refuseOption(where, key, accepted, note);
  }
}

/**
 * What a value is, in a few words that never print row data or a long string.
 *
 * @param value - What the caller passed
 * @returns For example `null`, `an array`, `a watch() value`, `` `true` ``, or `"named"`
 */
function shape(value: unknown): string {
  if (value === null) return "`null`";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "function") return "a function";
  if (typeof value === "object") {
    const made = (value as { readonly "~feature"?: unknown })["~feature"];
    return typeof made === "string" ? `a ${made}() value` : "a plain object";
  }
  const text =
    typeof value === "string"
      ? JSON.stringify(value.slice(0, 24))
      : String(value as number | boolean | bigint | symbol | undefined);
  return `\`${text}\``;
}

/**
 * Throws OKM1120 for a value an option does not take.
 *
 * @param where - The call, such as `connect()` or `Table orders`
 * @param what - What took the value, such as ``the option `watch` ``
 * @param value - What the caller passed
 * @param fix - The value to pass, as one sentence
 */
export function refuseValue(where: string, what: string, value: unknown, fix: string): never {
  throw new OkmError("OKM1120", `${where} does not accept ${shape(value)} for ${what}.`, {
    fix: { summary: fix },
  });
}

/**
 * Reads the `prepared` option.
 *
 * Absent is the unnamed protocol. `"unnamed"` and `false` are the same idea written twice, so
 * they are refused. Any other value is refused too, so `"named"` is never read as unnamed.
 *
 * @param prepared - The option as the app wrote it
 * @param where - The call that took it
 * @returns The value from `named()`, or `undefined` when `prepared` was left out
 */
export function namedMode(prepared: unknown, where: string): NamedFeature | undefined {
  if (prepared === undefined) return undefined;
  if (prepared === "unnamed" || prepared === false) {
    return refuseValue(
      where,
      "the option `prepared`",
      prepared,
      "Leave prepared out. The unnamed protocol is the default.",
    );
  }
  if ((prepared as { readonly "~feature"?: unknown } | null)?.["~feature"] === "named") {
    return prepared as NamedFeature;
  }
  return refuseValue(
    where,
    "the option `prepared`",
    prepared,
    'Pass named() from "okmodel/pg/named", or leave prepared out.',
  );
}
