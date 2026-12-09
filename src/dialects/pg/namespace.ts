/**
 * `t` namespace from spec section 6.4.
 *
 * Importing `t` pulls every builder. Import one builder when an application
 * uses only that type.
 */

import { refuseOption, refuseValue } from "../../contracts/option.js";
import { boolean, bytea } from "./bool.js";
import { custom } from "./custom.js";
import { double, numeric, real } from "./decimal.js";
import { domain, enumColumn } from "./enum.js";
import { line, point } from "./geometry.js";
import { bigint, identity, integer, integerIdentity, smallint } from "./integer.js";
import { json, jsonb } from "./json.js";
import { id, uuid } from "./keys.js";
import { cidr, inet, macaddr, macaddr8 } from "./network.js";
import {
  datemultirange,
  daterange,
  int4multirange,
  int4range,
  int8multirange,
  int8range,
  nummultirange,
  numrange,
  tstzmultirange,
  tstzrange,
} from "./range.js";
import { ltree, tsvector } from "./search.js";
import { char, citext, text, varchar } from "./text.js";
import { date, interval, time, timestamp, timestamptz, timetz } from "./time.js";

const builders = {
  id,
  identity,
  integerIdentity,
  uuid,
  smallint,
  integer,
  bigint,
  numeric,
  real,
  double,
  text,
  varchar,
  char,
  citext,
  boolean,
  bytea,
  json,
  jsonb,
  timestamptz,
  timestamp,
  date,
  time,
  timetz,
  interval,
  tstzrange,
  daterange,
  int4range,
  int8range,
  numrange,
  tstzmultirange,
  datemultirange,
  int4multirange,
  int8multirange,
  nummultirange,
  inet,
  cidr,
  macaddr,
  macaddr8,
  point,
  line,
  tsvector,
  ltree,
  enum: enumColumn,
  domain,
  custom,
};

/** How many arguments a builder takes, when it takes more than none. */
const TAKES: Readonly<Record<string, number>> = {
  numeric: 3,
  enum: 3,
  domain: 4,
  ...Object.fromEntries(
    [
      "id",
      "identity",
      "integerIdentity",
      "bigint",
      "varchar",
      "char",
      "timestamptz",
      "timestamp",
      "date",
      "time",
      "timetz",
      "interval",
      "custom",
    ].map((name) => [name, 1]),
  ),
};

/**
 * Postgres column builders.
 *
 * A builder takes the arguments its signature lists. An extra argument, such as an options object
 * on a builder that takes none, is refused instead of ignored.
 */
export const t: typeof builders = Object.fromEntries(
  Object.entries(builders).map(([name, build]) => {
    const takes = TAKES[name] ?? 0;
    return [
      name,
      (...args: unknown[]) => {
        if (args.length > takes) refuseArgument(name, args[takes]);
        return (build as (...call: unknown[]) => unknown)(...args);
      },
    ];
  }),
) as typeof builders;

/** Throws OKM1120 for the first argument past what builder `name` takes. */
function refuseArgument(name: string, extra: unknown): never {
  const [first] = typeof extra === "object" && extra !== null ? Object.keys(extra) : [];
  if (first !== undefined) refuseOption(`t.${name}()`, first, []);
  return refuseValue(
    `t.${name}()`,
    "an argument",
    extra,
    "Pass only the arguments its signature lists.",
  );
}
