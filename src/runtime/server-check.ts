/**
 * Dialect, catalog-hash, and Postgres major checks.
 *
 * Loaded on the first connection. The strings stay out of the startup graph.
 */

import type { DriverPool, ExecuteOptions } from "../contracts/driver.js";
import { OkmError, type ErrorStatuses } from "../contracts/error.js";
import {
  isPostgresMajor,
  parsePostgresFloor,
  POSTGRES_FLOOR,
  serverNeedsPostgres,
} from "../dialects/pg/floor.js";
import type { QuerySchema } from "../dialects/pg/model.js";
import { quoteLiteral } from "../dialects/pg/quote.js";
import { attachHttp, mapOptions, withHttp } from "./client.js";
import { historyOrder, quoteSchema, recordedNamespace } from "./namespace.js";
import type { EmitCarrier } from "./observe-types.js";
import type { CatalogArtifact } from "./types.js";

/**
 * The three settings that change how a read decodes: `DateStyle`,
 * `IntervalStyle`, and `extra_float_digits`.
 *
 * They are columns 3 to 5 of the startup row. OKM pins `DateStyle` as a
 * startup key and checks all three, and it never sends `SET`
 * (decision:pin-datestyle-iso-and-check-the-other-decode-settings).
 */
const decodeSettings =
  "current_setting('DateStyle'), current_setting('IntervalStyle'), current_setting('extra_float_digits')";

/**
 * Version, dialect, the `okm_meta` hash, and the decode settings in one round trip.
 *
 * The hash subquery is a string so a database with no `okm_meta` still plans.
 * A null hash skips the compatibility check.
 */
export const versionQuery = `select current_setting('server_version_num'), version(), (select (xpath('//catalog_hash/text()', query_to_xml('select catalog_hash from "public".okm_meta where id = ''head''', true, false, '')))[1]::text where to_regclass('"public".okm_meta') is not null), ${decodeSettings}`;

const historyQuery = `select migration_id, class, catalog_hash from "public".okm_history ${historyOrder}`;

/**
 * Startup query for the namespace `okm build` recorded.
 *
 * Every namespace qualifies `okm_meta`, so the session search path never
 * decides which table is read. `public` returns {@link versionQuery}.
 * `to_regclass` still lets a database with no such table plan. A namespace
 * other than `public` also reads the connection's `search_path`, which
 * {@link assertNamespaceFirst} compares with the namespace.
 *
 * @param namespace - Catalog schema
 * @returns The version, dialect, hash, and search path query
 */
export function versionSql(namespace: string): string {
  if (namespace === "public") return versionQuery;
  const relation = qualified("okm_meta", namespace);
  const inner = quoteLiteral(`select catalog_hash from ${relation} where id = 'head'`);
  return `select current_setting('server_version_num'), version(), (select (xpath('//catalog_hash/text()', query_to_xml(${inner}, true, false, '')))[1]::text where to_regclass(${quoteLiteral(relation)}) is not null), ${decodeSettings}, current_setting('search_path')`;
}

/**
 * History query used when the catalog hashes differ.
 *
 * The table is qualified with the catalog schema, `public` included.
 *
 * @param namespace - Catalog schema
 * @returns The `okm_history` select
 */
export function historySql(namespace: string): string {
  if (namespace === "public") return historyQuery;
  return `select migration_id, class, catalog_hash from ${qualified("okm_history", namespace)} ${historyOrder}`;
}

/** Column types a `DateStyle` other than ISO changes the text of. */
const DATE_TYPE = /^(date|time|timestamp|timetz|timestamptz|interval)\b/;
const INTERVAL_TYPE = /^interval\b/;
const FLOAT_TYPE = /^(real|double precision|float4|float8)\b/;

/**
 * Refuses a connection whose session setting would make a read wrong.
 *
 * OKM pins `DateStyle=ISO` in the startup message, but a URL parameter, a
 * login role, or a pooler can still replace it. `IntervalStyle` and
 * `extra_float_digits` are only checked, because PgBouncer refuses them as
 * startup keys and `SET` leaks to other clients behind a transaction pooler.
 * A setting counts only when the schema has a column it decodes.
 *
 * @param schema - Schema whose columns are scanned
 * @param dateStyle - `current_setting('DateStyle')`
 * @param intervalStyle - `current_setting('IntervalStyle')`
 * @param floatDigits - `current_setting('extra_float_digits')`
 * @param http - Status overrides from `connect`
 * @throws OkmError OKM1806 naming the setting and the fix
 */
function assertDecodeSettings(
  schema: QuerySchema,
  dateStyle: string | null | undefined,
  intervalStyle: string | null | undefined,
  floatDigits: string | null | undefined,
  http: ErrorStatuses | undefined,
): void {
  const types = new Set<"date" | "interval" | "float">();
  for (const name in schema.model) {
    for (const column of schema.model[name]?.columns ?? []) {
      const type = column.dataType;
      if (DATE_TYPE.test(type)) types.add("date");
      if (INTERVAL_TYPE.test(type)) types.add("interval");
      if (FLOAT_TYPE.test(type)) types.add("float");
    }
  }
  const refuse = (setting: string, value: string, wants: string, columns: string): never => {
    throw new OkmError(
      "OKM1806",
      `The connection reports ${setting} = '${value}', but ${wants}. A read of a ${columns} column would return wrong or refused values.`,
      withHttp(http, {
        fix: {
          summary: `Reset it where it is set: alter database <name> reset ${setting}; or alter role <login> reset ${setting}; Remove ${setting} from the connection URL, its options parameter, and the pooler's connect_query.`,
        },
      }),
    );
  };
  if (types.has("date") && dateStyle !== null && dateStyle !== undefined) {
    if (!/^ISO\b/i.test(dateStyle)) refuse("DateStyle", dateStyle, "OKM needs ISO", "date or time");
  }
  if (types.has("interval") && intervalStyle !== null && intervalStyle !== undefined) {
    if (intervalStyle !== "postgres") {
      refuse("IntervalStyle", intervalStyle, "OKM needs postgres", "interval");
    }
  }
  if (types.has("float") && floatDigits !== null && floatDigits !== undefined) {
    if (Number(floatDigits) < 1) {
      refuse("extra_float_digits", floatDigits, "OKM needs 1 or more", "real or double precision");
    }
  }
}

/**
 * Refuses a connection whose search path does not start at the catalog namespace.
 *
 * Every statement is unqualified, so the first schema decides which tables a
 * client reads and writes. The path is the one the connection reports, so a
 * schema that `okm migrate apply` has not created yet still counts. It proves
 * the connection that ran the startup query, not every connection of a pool.
 *
 * @param namespace - Catalog schema `okm build` recorded
 * @param path - `current_setting('search_path')` of the checked connection
 * @param http - Status overrides from `connect`
 * @throws OkmError OKM1804 when the first schema is another one
 */
function assertNamespaceFirst(
  namespace: string,
  path: string | null | undefined,
  http: ErrorStatuses | undefined,
): void {
  if (firstSchema(path ?? "") === namespace) return;
  const quoted = quoteSchema(namespace);
  throw new OkmError(
    "OKM1804",
    `The catalog namespace is ${quoted}, but the first schema on this connection's search_path (${path === null || path === undefined || path === "" ? "empty" : path}) is not ${quoted}.`,
    withHttp(http, {
      fix: {
        summary: `Leave searchPath out so the client starts at ${quoted}, or start it with ${quoted}. Through a transaction pooler, use one of the layouts that are tested: a pooled database for each namespace whose connect query sets search_path (PgBouncer: connect_query), or PostgreSQL 18 or later with PgBouncer track_extra_parameters = IntervalStyle,search_path. You can also set it on the login role: alter role <login> set search_path = ${quoted}.`,
      },
    }),
  );
}

/**
 * First schema of a `search_path` setting, as Postgres reads it.
 *
 * A quoted name keeps its case and its doubled quotes. An unquoted name is
 * folded to lower case.
 *
 * @param path - A comma-separated `search_path` value
 * @returns The first schema name, or `undefined` when the list is empty
 */
function firstSchema(path: string): string | undefined {
  const text = path.trimStart();
  if (text.startsWith('"')) {
    let name = "";
    for (let at = 1; at < text.length; at += 1) {
      const char = text.charAt(at);
      if (char !== '"') {
        name += char;
      } else if (text.charAt(at + 1) === '"') {
        name += '"';
        at += 1;
      } else {
        return name;
      }
    }
    return undefined;
  }
  const name = /^[^,\s]*/.exec(text)?.[0] ?? "";
  return name === "" ? undefined : name.toLowerCase();
}

/**
 * Accepts the server row, or throws OKM1801, OKM1806, OKM1804, OKM1520, OKM1802, or OKM1803.
 *
 * The first statement reads `okm_meta` in the catalog namespace. A declared
 * floor is the minimum. With no floor, the minimum is 15. A major below 15
 * is refused when the schema is built.
 *
 * @param pool - Connection that runs the version query
 * @param schema - Schema whose floor is the declared minimum
 * @param http - Status overrides from `connect`
 * @param requireMeta - When true, a missing hash is OKM1520
 * @param options - Signal and timeout for the compatibility read
 * @param source - Trusted catalog used when the hash does not match
 */
export async function acceptServer(
  pool: DriverPool,
  schema: QuerySchema,
  http: ErrorStatuses | undefined,
  requireMeta: boolean,
  options: ExecuteOptions | undefined,
  source: {
    readonly catalog?: CatalogArtifact | undefined;
    readonly catalogDir?: string | undefined;
    readonly limits?: object | undefined;
  },
  onWrite: object | undefined,
  handleOf: (table: string) => object,
): Promise<void> {
  if (source.limits !== undefined) (await import("./limits.js")).assertLimits(source.limits);
  // Date and time decoders stay out of every graph until a client connects.
  if (Object.values(schema.model).some((table) => table.columns.some((c) => c.time))) {
    await (await import("../dialects/pg/time.js")).loadTimeCodecs();
  }
  if (onWrite !== undefined) {
    const { assertObserveKeys, observeKeyList } = (onWrite as EmitCarrier)["~keys"];
    const observeKeys = observeKeyList(onWrite);
    if (observeKeys !== undefined) assertObserveKeys(schema, observeKeys);
  }
  const namespace = recordedNamespace(source.catalogDir);
  let rows: readonly (readonly (string | null)[])[];
  try {
    // An internal read, safe to send again if an idle Bun.sql socket was killed.
    const result = await pool.execute(versionSql(namespace), undefined, {
      ...options,
      replay: true,
    });
    rows = result.rows;
  } catch (error) {
    const { mapPostgresError } = await import("../dialects/pg/errors.js");
    throw mapPostgresError(error, mapOptions(http, false, schema));
  }
  // A preset named like a member of its table's handle would hide that member. Fail before the first query.
  for (const name in schema.model) {
    if (schema.model[name]?.presets !== undefined) {
      (await import("./presets.js")).checkHandles(schema, handleOf);
      break;
    }
  }
  const version = rows[0]?.[1];
  if (version === null || version === undefined || !version.startsWith("PostgreSQL")) {
    throw new OkmError(
      "OKM1801",
      "The server is not PostgreSQL. The schema dialect is postgres.",
      withHttp(http, {
        fix: { summary: "Open the schema with the Postgres driver that matches it." },
      }),
    );
  }
  if (namespace !== "public") assertNamespaceFirst(namespace, rows[0]?.[6], http);
  assertDecodeSettings(schema, rows[0]?.[3], rows[0]?.[4], rows[0]?.[5], http);
  const recorded = rows[0]?.[2];
  if (recorded === null || recorded === undefined || recorded.length === 0) {
    if (requireMeta) {
      throw new OkmError(
        "OKM1520",
        "okm_meta has no catalog hash.",
        withHttp(http, {
          fix: {
            summary:
              "Apply migrations so okm_meta records the catalog, or omit requireMeta to adopt this database.",
          },
        }),
      );
    }
  } else {
    const { assertCompatible } = await import("./drift.js");
    try {
      await assertCompatible(pool, schema, recorded, source, options, namespace);
    } catch (error) {
      if (error instanceof OkmError) throw attachHttp(http, error);
      throw error;
    }
  }
  const major = Math.floor(Number(rows[0]?.[0] ?? "0") / 10_000);
  const raw = schema.requires?.postgres;
  if (raw === undefined) {
    if (major < POSTGRES_FLOOR) {
      throw new OkmError(
        "OKM1803",
        serverNeedsPostgres(major, POSTGRES_FLOOR),
        withHttp(http, {
          fix: {
            summary: `Upgrade to PostgreSQL ${String(POSTGRES_FLOOR)} or higher.`,
          },
        }),
      );
    }
    return;
  }
  const need = parsePostgresFloor(raw);
  if (!isPostgresMajor(need) || major < need) {
    throw new OkmError(
      "OKM1802",
      serverNeedsPostgres(major, isPostgresMajor(need) ? need : POSTGRES_FLOOR),
      withHttp(http, {
        fix: { summary: "Upgrade the server, or lower minPostgres to a major the server meets." },
      }),
    );
  }
}

function qualified(table: "okm_meta" | "okm_history", namespace: string): string {
  return `${quoteSchema(namespace)}.${table}`;
}
