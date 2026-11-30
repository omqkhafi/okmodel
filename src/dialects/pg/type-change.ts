/**
 * Column type changes PostgreSQL makes without rewriting the table.
 *
 * `ALTER COLUMN ... TYPE` rewrites the table and rebuilds its indexes, unless
 * the new type reads the stored bytes the same way. Then the statement only
 * changes the catalog, and a dependent index or constraint keeps its storage
 * and stays enforced. The planner leaves those dependents in place for a
 * change on this list. Every entry is proved on PostgreSQL 15 to 19 by a
 * test that compares `pg_relation_filenode` before and after.
 */

type Parsed = { readonly name: string; readonly args: readonly number[] | undefined };

const ALIASES: Readonly<Record<string, string>> = {
  varchar: "varchar",
  "character varying": "varchar",
  text: "text",
  decimal: "numeric",
  numeric: "numeric",
  timestamp: "timestamp",
  "timestamp without time zone": "timestamp",
  timestamptz: "timestamptz",
  "timestamp with time zone": "timestamptz",
  time: "time",
  "time without time zone": "time",
  timetz: "timetz",
  "time with time zone": "timetz",
  interval: "interval",
  varbit: "varbit",
  "bit varying": "varbit",
};

function parse(typeName: string): Parsed | undefined {
  // `timestamp(3) with time zone` puts the precision before the zone words.
  const zoned = /^(timestamp|time)\s*(?:\(\s*(\d+)\s*\))?\s*(with(?:out)? time zone)?$/i.exec(
    typeName.trim(),
  );
  if (zoned !== null) {
    const base = (zoned[1] ?? "").toLowerCase();
    const zone = (zoned[3] ?? "").toLowerCase().startsWith("with ") ? "with" : "without";
    const name = ALIASES[`${base} ${zone === "with" ? "with" : "without"} time zone`];
    if (name === undefined) return undefined;
    return { name, args: zoned[2] === undefined ? undefined : [Number(zoned[2])] };
  }
  const match = /^([a-z][a-z ]*?)\s*(?:\(\s*(\d+(?:\s*,\s*\d+)?)\s*\))?$/i.exec(typeName.trim());
  const spelled = match?.[1]?.toLowerCase().replaceAll(/\s+/g, " ");
  if (match === null || spelled === undefined) return undefined;
  const name = ALIASES[spelled];
  if (name === undefined) return undefined;
  const args = match[2]?.split(",").map((part) => Number(part.trim()));
  return { name, args };
}

/**
 * Whether changing a column from one type to another is catalog-only.
 *
 * - `varchar(n)` to `varchar(m)` with `m > n`, to `varchar`, or to `text`
 * - `numeric(p, s)` to `numeric(q, s)` with `q >= p`, or to `numeric`
 * - `timestamp`, `timestamptz`, `time`, `timetz`, and `interval` from precision
 *   `p` to `q >= p`, or to no precision
 * - `varbit(n)` to `varbit(m)` with `m > n`, or to `varbit`
 *
 * A smaller limit, a changed scale, a different type family, and an array
 * are not on the list. `bit(n)` is not either: the server refuses a change of
 * its width.
 *
 * @param before - Type the column has, as the catalog spells it
 * @param after - Type the schema declares
 * @returns `true` when PostgreSQL changes the column without a rewrite
 */
export function typeChangeKeepsStorage(before: string, after: string): boolean {
  const from = parse(before);
  const to = parse(after);
  if (from === undefined || to === undefined) return false;
  const [fromLimit] = from.args ?? [];
  const [toLimit] = to.args ?? [];
  switch (from.name) {
    case "varchar":
      if (to.name === "text") return true;
      if (to.name !== "varchar") return false;
      if (to.args === undefined) return from.args !== undefined;
      return fromLimit !== undefined && toLimit !== undefined && toLimit > fromLimit;
    case "text":
      return false;
    case "numeric": {
      if (to.name !== "numeric") return false;
      if (to.args === undefined) return from.args !== undefined;
      if (from.args === undefined) return false;
      const [, fromScale = 0] = from.args;
      const [, toScale = 0] = to.args;
      return fromScale === toScale && (toLimit ?? 0) > (fromLimit ?? 0);
    }
    default:
      if (to.name !== from.name) return false;
      if (to.args === undefined) return from.args !== undefined;
      return fromLimit !== undefined && toLimit !== undefined && toLimit > fromLimit;
  }
}
