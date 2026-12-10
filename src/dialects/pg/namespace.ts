/**
 * `t` namespace from spec section 6.4.
 *
 * Each builder is its own export. `okmodel/pg` re-exports them as `t`, so an
 * application that calls `t.text()` does not load the builders it never calls.
 * A column type is `t.text()`, `t.integer()`, and the rest of these exports.
 */

import { refuseOption, refuseValue } from "../../contracts/option.js";
import { boolean as booleanBuilder, bytea as byteaBuilder } from "./bool.js";
import { custom as customBuilder } from "./custom.js";
import {
  double as doubleBuilder,
  numeric as numericBuilder,
  real as realBuilder,
} from "./decimal.js";
import { domain as domainBuilder, enumColumn } from "./enum.js";
import { line as lineBuilder, point as pointBuilder } from "./geometry.js";
import {
  bigint as bigintBuilder,
  identity as identityBuilder,
  integer as integerBuilder,
  integerIdentity as integerIdentityBuilder,
  smallint as smallintBuilder,
} from "./integer.js";
import { json as jsonBuilder, jsonb as jsonbBuilder } from "./json.js";
import { id as idBuilder, uuid as uuidBuilder } from "./keys.js";
import {
  cidr as cidrBuilder,
  inet as inetBuilder,
  macaddr as macaddrBuilder,
  macaddr8 as macaddr8Builder,
} from "./network.js";
import {
  datemultirange as datemultirangeBuilder,
  daterange as daterangeBuilder,
  int4multirange as int4multirangeBuilder,
  int4range as int4rangeBuilder,
  int8multirange as int8multirangeBuilder,
  int8range as int8rangeBuilder,
  nummultirange as nummultirangeBuilder,
  numrange as numrangeBuilder,
  tstzmultirange as tstzmultirangeBuilder,
  tstzrange as tstzrangeBuilder,
} from "./range.js";
import { ltree as ltreeBuilder, tsvector as tsvectorBuilder } from "./search.js";
import {
  char as charBuilder,
  citext as citextBuilder,
  text as textBuilder,
  varchar as varcharBuilder,
} from "./text.js";
import {
  date as dateBuilder,
  interval as intervalBuilder,
  time as timeBuilder,
  timestamp as timestampBuilder,
  timestamptz as timestamptzBuilder,
  timetz as timetzBuilder,
} from "./time.js";

/**
 * Wraps a builder so an argument past its signature is OKM1120.
 *
 * The call is pure. An unused export, and the builder it wraps, drop out of a bundle.
 *
 * @param name - Builder name, as in `t.text`
 * @param takes - How many arguments the signature lists
 * @param build - The builder
 * @returns The builder, refusing anything past `takes`
 */
function wrap<T extends (...args: never[]) => unknown>(name: string, takes: number, build: T): T {
  return ((...args: unknown[]) => {
    if (args.length > takes) refuseArgument(name, args[takes]);
    return build(...(args as never[]));
  }) as unknown as T;
}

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

/** `t.id`. */
export const id = /* @__PURE__ */ wrap("id", 1, idBuilder);
/** `t.identity`. */
export const identity = /* @__PURE__ */ wrap("identity", 1, identityBuilder);
/** `t.integerIdentity`. */
export const integerIdentity = /* @__PURE__ */ wrap("integerIdentity", 1, integerIdentityBuilder);
/** `t.uuid`. */
export const uuid = /* @__PURE__ */ wrap("uuid", 0, uuidBuilder);
/** `t.smallint`. */
export const smallint = /* @__PURE__ */ wrap("smallint", 0, smallintBuilder);
/** `t.integer`. */
export const integer = /* @__PURE__ */ wrap("integer", 0, integerBuilder);
/** `t.bigint`. */
export const bigint = /* @__PURE__ */ wrap("bigint", 1, bigintBuilder);
/** `t.numeric`. */
export const numeric = /* @__PURE__ */ wrap("numeric", 3, numericBuilder);
/** `t.real`. */
export const real = /* @__PURE__ */ wrap("real", 0, realBuilder);
/** `t.double`. */
export const double = /* @__PURE__ */ wrap("double", 0, doubleBuilder);
/** `t.text`. */
export const text = /* @__PURE__ */ wrap("text", 0, textBuilder);
/** `t.varchar`. */
export const varchar = /* @__PURE__ */ wrap("varchar", 1, varcharBuilder);
/** `t.char`. */
export const char = /* @__PURE__ */ wrap("char", 1, charBuilder);
/** `t.citext`. */
export const citext = /* @__PURE__ */ wrap("citext", 0, citextBuilder);
/** `t.boolean`. */
export const boolean = /* @__PURE__ */ wrap("boolean", 0, booleanBuilder);
/** `t.bytea`. */
export const bytea = /* @__PURE__ */ wrap("bytea", 0, byteaBuilder);
/** `t.json`. */
export const json = /* @__PURE__ */ wrap("json", 0, jsonBuilder);
/** `t.jsonb`. */
export const jsonb = /* @__PURE__ */ wrap("jsonb", 0, jsonbBuilder);
/** `t.timestamptz`. */
export const timestamptz = /* @__PURE__ */ wrap("timestamptz", 1, timestamptzBuilder);
/** `t.timestamp`. */
export const timestamp = /* @__PURE__ */ wrap("timestamp", 1, timestampBuilder);
/** `t.date`. */
export const date = /* @__PURE__ */ wrap("date", 1, dateBuilder);
/** `t.time`. */
export const time = /* @__PURE__ */ wrap("time", 1, timeBuilder);
/** `t.timetz`. */
export const timetz = /* @__PURE__ */ wrap("timetz", 1, timetzBuilder);
/** `t.interval`. */
export const interval = /* @__PURE__ */ wrap("interval", 1, intervalBuilder);
/** `t.tstzrange`. */
export const tstzrange = /* @__PURE__ */ wrap("tstzrange", 0, tstzrangeBuilder);
/** `t.daterange`. */
export const daterange = /* @__PURE__ */ wrap("daterange", 0, daterangeBuilder);
/** `t.int4range`. */
export const int4range = /* @__PURE__ */ wrap("int4range", 0, int4rangeBuilder);
/** `t.int8range`. */
export const int8range = /* @__PURE__ */ wrap("int8range", 0, int8rangeBuilder);
/** `t.numrange`. */
export const numrange = /* @__PURE__ */ wrap("numrange", 0, numrangeBuilder);
/** `t.tstzmultirange`. */
export const tstzmultirange = /* @__PURE__ */ wrap("tstzmultirange", 0, tstzmultirangeBuilder);
/** `t.datemultirange`. */
export const datemultirange = /* @__PURE__ */ wrap("datemultirange", 0, datemultirangeBuilder);
/** `t.int4multirange`. */
export const int4multirange = /* @__PURE__ */ wrap("int4multirange", 0, int4multirangeBuilder);
/** `t.int8multirange`. */
export const int8multirange = /* @__PURE__ */ wrap("int8multirange", 0, int8multirangeBuilder);
/** `t.nummultirange`. */
export const nummultirange = /* @__PURE__ */ wrap("nummultirange", 0, nummultirangeBuilder);
/** `t.inet`. */
export const inet = /* @__PURE__ */ wrap("inet", 0, inetBuilder);
/** `t.cidr`. */
export const cidr = /* @__PURE__ */ wrap("cidr", 0, cidrBuilder);
/** `t.macaddr`. */
export const macaddr = /* @__PURE__ */ wrap("macaddr", 0, macaddrBuilder);
/** `t.macaddr8`. */
export const macaddr8 = /* @__PURE__ */ wrap("macaddr8", 0, macaddr8Builder);
/** `t.point`. */
export const point = /* @__PURE__ */ wrap("point", 0, pointBuilder);
/** `t.line`. */
export const line = /* @__PURE__ */ wrap("line", 0, lineBuilder);
/** `t.tsvector`. */
export const tsvector = /* @__PURE__ */ wrap("tsvector", 0, tsvectorBuilder);
/** `t.ltree`. */
export const ltree = /* @__PURE__ */ wrap("ltree", 0, ltreeBuilder);
const enumBuilder = /* @__PURE__ */ wrap("enum", 3, enumColumn);
/** `t.enum`. */
export { enumBuilder as enum };
/** `t.domain`. */
export const domain = /* @__PURE__ */ wrap("domain", 4, domainBuilder);
/** `t.custom`. */
export const custom = /* @__PURE__ */ wrap("custom", 1, customBuilder);
