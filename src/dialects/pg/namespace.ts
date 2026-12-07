/**
 * `t` namespace from spec section 6.4.
 *
 * Importing `t` pulls every builder. Import one builder when an application
 * uses only that type.
 */

import { boolean, bytea } from "./bool.js";
import { loadFeatureRefusal } from "./catalog-load.js";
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

/**
 * A call to a builder that moved to its own module.
 *
 * `t.composite` and `t.range` were builders until 0.12. They are values the app imports now, so the
 * type of `t` has neither and a typed call is a compile error. This is the run-time half for a
 * caller without types: it throws OKM1949, and the text loads on that call only.
 */
function moved(builder: "composite" | "range"): () => never {
  return () => loadFeatureRefusal().refuseMovedBuilder(builder);
}

/**
 * Postgres column builders.
 */
export const t: typeof builders = Object.assign(builders, {
  composite: moved("composite"),
  range: moved("range"),
});
