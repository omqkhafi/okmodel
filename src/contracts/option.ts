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
  renamed?: Readonly<Record<string, string>>,
): void {
  if (typeof options !== "object" || options === null) return;
  for (const key of Object.keys(options)) {
    if (accepted.includes(key)) continue;
    const next = renamed?.[key];
    if (next !== undefined) {
      const list =
        accepted.length === 0
          ? "It takes no options."
          : `Accepted options: ${accepted.join(", ")}.`;
      throw new OkmError(
        "OKM1120",
        `${where} does not accept the option \`${key}\`. Did you mean \`${next}\`?`,
        { fix: { summary: `Use \`${next}\`. ${list}`, suggestion: next } },
      );
    }
    refuseOption(where, key, accepted, note);
  }
}

/**
 * A duration.
 *
 * A number is milliseconds. A string is decimal digits and one unit: `ms`, `s`, `m`, `h`, or `d`.
 * `"30s"` is 30 seconds. `"1.5s"`, a sign, and a space are not a duration.
 */
export type Duration = number | string;

const DURATION_UNIT: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parses a {@link Duration}.
 *
 * A number is milliseconds. A string must be digits and a unit, with nothing else. A bare digit
 * string is not a duration: the number form is a number. `undefined` when the value is not one,
 * including a negative, a non-finite number, and a product past `Number.MAX_SAFE_INTEGER`.
 *
 * @param value - What the caller passed
 * @returns Milliseconds, or `undefined` when `value` is not a duration
 */
export function parseDuration(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return undefined;
    return value;
  }
  if (typeof value !== "string" || value.length < 2 || value.length > 24) return undefined;
  const unitName = value.endsWith("ms")
    ? "ms"
    : value.endsWith("s")
      ? "s"
      : value.endsWith("m")
        ? "m"
        : value.endsWith("h")
          ? "h"
          : value.endsWith("d")
            ? "d"
            : undefined;
  if (unitName === undefined) return undefined;
  const digits = value.slice(0, value.length - unitName.length);
  if (digits.length === 0 || !digitsOnly(digits)) return undefined;
  const amount = Number(digits);
  if (!Number.isSafeInteger(amount)) return undefined;
  const unit = DURATION_UNIT[unitName];
  if (unit === undefined || amount > Number.MAX_SAFE_INTEGER / unit) return undefined;
  const ms = amount * unit;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

/**
 * Milliseconds for a duration option.
 *
 * @param value - What the caller passed
 * @param where - The call, such as `watch()` or `connect()`
 * @param option - The option name
 * @returns Milliseconds
 * @throws OKM1120 when `value` is not a duration
 */
export function requireDuration(value: unknown, where: string, option: string): number {
  const parsed = parseDuration(value);
  if (parsed === undefined) {
    return invalidOption(
      `${where} \`${option}\` must be a duration: a number of milliseconds, or digits and ms, s, m, h, or d.`,
      `Pass ${option}: "30s", or a number of milliseconds.`,
    );
  }
  return parsed;
}

/**
 * Milliseconds for a call `timeout`, or `undefined` when the caller omitted it.
 *
 * @param value - The option, or `undefined`
 * @param where - The call named in the refusal
 * @returns Milliseconds
 */
export function readTimeout(value: unknown, where = "the call"): number | undefined {
  if (value === undefined) return undefined;
  return requireDuration(value, where, "timeout");
}

/**
 * Refuses a key that was renamed, before the call reads the new one.
 *
 * @param where - The call, such as `fn()` or `extension()`
 * @param options - What the caller passed
 * @param renamed - Old key to the name that replaced it
 */
export function refuseOld(
  where: string,
  options: object,
  renamed: Readonly<Record<string, string>>,
): void {
  const record = options as Record<string, unknown>;
  for (const [key, next] of Object.entries(renamed)) {
    if (record[key] === undefined) continue;
    throw new OkmError(
      "OKM1120",
      `${where} does not accept the option \`${key}\`. Did you mean \`${next}\`?`,
      { fix: { summary: `Use \`${next}\`.`, suggestion: next } },
    );
  }
}

function digitsOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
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
 * Reads one member of a frozen constant.
 *
 * The member is a frozen object whose `tag` holds the word the server or the driver already uses.
 * A string is not a member, so a misspelling is refused instead of being read as that word.
 *
 * @param value - What the caller passed
 * @param tag - The key the constant stores, such as `"~lock"`
 * @param accepted - The words the members carry
 * @returns The word, or `undefined` when `value` is not one of those members
 */
export function readTag<T extends string>(
  value: unknown,
  tag: string,
  accepted: readonly T[],
): T | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const found = (value as Record<string, unknown>)[tag];
  return typeof found === "string" && (accepted as readonly string[]).includes(found)
    ? (found as T)
    : undefined;
}

/**
 * Reads a frozen constant, or throws OKM1120 naming the replacement.
 *
 * Absent is `undefined`. A string that used to be legal is refused, and the fix names the constant.
 *
 * @param where - The call, such as `find()` or `connect()`
 * @param option - The option name, without backticks
 * @param value - What the caller passed
 * @param tag - The key the constant stores
 * @param accepted - The words the members carry
 * @param fix - The value to pass, as one sentence
 * @returns The word, or `undefined` when the option was omitted
 */
export function closedValue<T extends string>(
  where: string,
  option: string,
  value: unknown,
  tag: string,
  accepted: readonly T[],
  fix: string,
): T | undefined {
  if (value === undefined) return undefined;
  const found = readTag(value, tag, accepted);
  if (found !== undefined) return found;
  return refuseValue(where, `the option \`${option}\``, value, fix);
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
