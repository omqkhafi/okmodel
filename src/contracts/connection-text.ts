/**
 * Plain words for a postgres.js connection failure.
 *
 * postgres.js words its own failures as `write CONNECT_TIMEOUT host:port`, and
 * for a timed-out connect the host and port are often `undefined`. This turns
 * those four codes into a clause a person can read. The clause has no capital
 * and no full stop, so a caller puts it in a sentence or in parentheses.
 */

/** What each postgres.js connection code says. `{place}` is where the driver was connecting. */
const WORDS: Readonly<Record<string, readonly [named: string, unnamed: string]>> = {
  CONNECT_TIMEOUT: ["timed out connecting to {place}", "timed out connecting to the database"],
  CONNECTION_ENDED: [
    "the connection to {place} had already ended",
    "the connection to the database had already ended",
  ],
  CONNECTION_CLOSED: ["the connection to {place} closed", "the connection to the database closed"],
  CONNECTION_DESTROYED: [
    "the connection to {place} was destroyed",
    "the connection to the database was destroyed",
  ],
};

/**
 * Words a postgres.js connection failure as a clause.
 *
 * The place is the `address` and `port` the driver put on the error. Without
 * them, or when the driver wrote the text `undefined`, the clause says "the
 * database". Any other error returns `undefined`.
 *
 * @param error - Caught value, or a `DriverError` whose cause is one
 * @param place - `false` leaves the host and port out of the clause
 * @returns A clause such as `timed out connecting to 127.0.0.1:5432`, or `undefined`
 */
export function connectionClause(error: unknown, place = true): string | undefined {
  const found = postgresJsFailure(error);
  if (found === undefined) return undefined;
  const words = WORDS[found.code] as readonly [string, string];
  const where = place ? placeOf(found.error) : undefined;
  return where === undefined ? words[1] : words[0].replace("{place}", where);
}

/**
 * Finds the postgres.js connection code on `error` or its `cause` chain.
 *
 * An adapter's `DriverError` keeps the postgres.js error as its `cause`.
 *
 * @param error - Caught value
 * @returns The code and the error that carries it, or `undefined`
 */
export function postgresJsFailure(
  error: unknown,
): { readonly code: string; readonly error: object } | undefined {
  for (let depth = 0; depth < 4 && typeof error === "object" && error !== null; depth += 1) {
    const code: unknown = Reflect.get(error, "code");
    if (typeof code === "string" && Object.hasOwn(WORDS, code)) return { code, error };
    error = Reflect.get(error, "cause");
  }
  return undefined;
}

/**
 * Turns a clause into a sentence.
 *
 * @param clause - A clause from {@link connectionClause}
 * @returns The clause with a capital and a full stop
 */
export function sentenceOf(clause: string): string {
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

function placeOf(error: object): string | undefined {
  const host = field(Reflect.get(error, "address"));
  if (host === undefined) return undefined;
  const port = field(Reflect.get(error, "port"));
  return port === undefined ? host : `${host}:${port}`;
}

function field(value: unknown): string | undefined {
  const text = Array.isArray(value) ? value.join(",") : value;
  if (typeof text === "number") return String(text);
  return typeof text === "string" && text.length > 0 && text !== "undefined" ? text : undefined;
}
