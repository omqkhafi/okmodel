/**
 * Managed tables for the durable change feed.
 *
 * One schema that opts a table into `watch.feed` owns `okm_changes`,
 * `okm_cursors`, `okm_feed_floor`, and `okm_feed_leases`. The column is `rel` because `table` is
 * reserved. `at` is what `keep` prunes by. `seq` is an identity so pull and
 * introspect share the owned-sequence path.
 */

import { identitySequenceName } from "../../contracts/catalog/identifier.js";
import { column, constraint, index, sequence, table } from "../../contracts/catalog/object.js";
import type { CatalogObject, Namespace, Provenance } from "../../contracts/catalog/types.js";
import { quoteIdent, quoteLiteral } from "./quote.js";
import { WATCH_PAYLOAD_MAX } from "./watch-channel.js";

const CHANGES = "okm_changes";
const CURSORS = "okm_cursors";
const FLOOR = "okm_feed_floor";
const LEASES = "okm_feed_leases";

const MANAGED = new Set([CHANGES, CURSORS, FLOOR, LEASES]);

/**
 * The feed table as a function body names it: schema-qualified, so the body
 * does not read the session `search_path`.
 *
 * `pg_restore --data-only` and `search_path = ''` sessions fire the trigger
 * with no schema on the path. `schema()` compiles in `public`, and
 * `placeCatalog` moves the schema with the catalog (the same way it moves the
 * session getters).
 */
export const FEED_CHANGES_REF = `"public".${quoteIdent(CHANGES)}`;

/** One primary-key column, as the app names it, as SQL names it, and its catalog type. */
export type FeedKey = {
  readonly field: string;
  readonly sql: string;
  readonly type: string;
};

/**
 * Whether `name` is a table the feed compiler owns.
 *
 * @param name - SQL table name
 * @returns True for `okm_changes`, `okm_cursors`, `okm_feed_floor`, and `okm_feed_leases`
 */
export function isManagedFeedTable(name: string): boolean {
  return MANAGED.has(name);
}

/**
 * Reads `keep` back from the watch function comment.
 *
 * @param comment - Function comment, when the database has one
 * @returns The canonical duration, or `undefined`
 */
export function keepFromComment(comment: string | undefined): string | undefined {
  if (comment === undefined) return undefined;
  const match = /^okm-feed (\S+)$/.exec(comment);
  return match?.[1];
}

/**
 * Comment stored on a feed function so pull can restore `keep`.
 *
 * @param text - Canonical duration from {@link parseKeep}
 * @returns The comment text
 */
export function feedKeepComment(text: string): string {
  return `okm-feed ${text}`;
}

/**
 * Tables, the identity sequence, the primary keys, and the read indexes.
 *
 * @param namespace - Schema namespace
 * @param provenance - Provenance of the table that opted in
 * @returns Catalog objects, in dependency order
 */
export function managedFeedObjects(namespace: Namespace, provenance: Provenance): CatalogObject[] {
  const changes = { namespace, name: CHANGES };
  const cursors = { namespace, name: CURSORS };
  const floor = { namespace, name: FLOOR };
  const leases = { namespace, name: LEASES };
  const seqName = identitySequenceName(CHANGES, "seq");
  const seq = sequence({
    namespace,
    name: seqName,
    dataType: "bigint",
    provenance,
    dependencies: [{ kind: "table", namespace, name: CHANGES }],
  });
  return [
    table({ namespace, name: CHANGES, provenance }),
    table({ namespace, name: CURSORS, provenance }),
    table({ namespace, name: FLOOR, provenance }),
    table({ namespace, name: LEASES, provenance }),
    seq,
    column({
      parent: changes,
      name: "xid",
      dataType: "xid8",
      nullable: false,
      provenance,
    }),
    column({
      parent: changes,
      name: "seq",
      dataType: "bigint",
      nullable: false,
      identity: { always: true },
      provenance,
      dependencies: [seq.identity],
    }),
    column({
      parent: changes,
      name: "rel",
      dataType: "text",
      nullable: false,
      provenance,
    }),
    column({
      parent: changes,
      name: "op",
      dataType: "text",
      nullable: false,
      provenance,
    }),
    column({
      parent: changes,
      name: "key",
      dataType: "jsonb",
      nullable: false,
      provenance,
    }),
    column({
      parent: changes,
      name: "tenant",
      dataType: "text",
      nullable: true,
      provenance,
    }),
    column({
      parent: changes,
      name: "at",
      dataType: "timestamptz",
      nullable: false,
      defaultExpression: "clock_timestamp()",
      provenance,
    }),
    constraint({
      parent: changes,
      constraintKind: "primaryKey",
      columns: ["seq"],
      provenance,
    }),
    index({ parent: changes, columns: ["rel", "xid", "seq"], provenance }),
    index({ parent: changes, columns: ["rel", "at"], provenance }),
    column({ parent: cursors, name: "rel", dataType: "text", nullable: false, provenance }),
    column({ parent: cursors, name: "name", dataType: "text", nullable: false, provenance }),
    column({ parent: cursors, name: "xid", dataType: "xid8", nullable: false, provenance }),
    column({ parent: cursors, name: "seq", dataType: "bigint", nullable: false, provenance }),
    constraint({
      parent: cursors,
      constraintKind: "primaryKey",
      columns: ["rel", "name"],
      provenance,
    }),
    column({ parent: floor, name: "rel", dataType: "text", nullable: false, provenance }),
    column({ parent: floor, name: "xid", dataType: "xid8", nullable: false, provenance }),
    column({ parent: floor, name: "seq", dataType: "bigint", nullable: false, provenance }),
    constraint({
      parent: floor,
      constraintKind: "primaryKey",
      columns: ["rel"],
      provenance,
    }),
    // One row per held name: decision:feed-lease-is-a-fenced-row.
    column({ parent: leases, name: "rel", dataType: "text", nullable: false, provenance }),
    column({ parent: leases, name: "name", dataType: "text", nullable: false, provenance }),
    column({ parent: leases, name: "holder", dataType: "uuid", nullable: false, provenance }),
    column({ parent: leases, name: "until", dataType: "timestamptz", nullable: false, provenance }),
    column({
      parent: leases,
      name: "epoch",
      dataType: "bigint",
      nullable: false,
      defaultExpression: "1",
      provenance,
    }),
    constraint({
      parent: leases,
      constraintKind: "primaryKey",
      columns: ["rel", "name"],
      provenance,
    }),
  ];
}

/**
 * Function body that inserts change rows and, when `push` is set, notifies.
 *
 * Every `okm_*` table the body names is schema-qualified ({@link FEED_CHANGES_REF}).
 *
 * Truncate has no transition table. It inserts one row and returns before any
 * read of `okm_new` or `okm_old` (transition tables take no schema). An update also writes a `delete` row for every
 * key of `okm_old` that `okm_new` no longer holds: a key change, or a row that
 * moved to another partition, fires no delete trigger, so the old key would stay
 * in the consumer's index. The test is an anti-join on the raw key columns, so
 * the planner hashes the new rows once.
 *
 * @param input - Table, channel, keys, tenant columns, and whether to notify
 * @returns The plpgsql body, without dollar quotes
 */
export function feedFunctionBody(input: {
  readonly rel: string;
  readonly channel: string;
  readonly keys: readonly FeedKey[];
  readonly tenant: readonly string[] | undefined;
  readonly push: boolean;
}): string {
  const rel = quoteLiteral(input.rel);
  const channel = quoteLiteral(input.channel);
  const key = keyExpr(input.keys);
  const tenant = tenantExpr(input.tenant);
  const insert = (op: string, from: string, where = ""): string =>
    [
      `    insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
      `    select pg_current_xact_id(), ${rel}, '${op}', ${key}, ${tenant}`,
      `    from ${from}${where};`,
    ].join("\n");
  // A key in okm_old that okm_new lacks left the table: see decision:the-change-feed-and-close-tell-the-truth.
  const vanished = ` where not exists (select 1 from okm_new n where ${sameKey(input.keys)})`;
  const notify =
    input.push && input.tenant !== undefined
      ? tenantNotify(channel, input.tenant)
      : input.push
        ? [`  perform pg_notify(${channel}, '');`]
        : [];
  const declared = input.push && input.tenant !== undefined ? ["declare", "  tenants text;"] : [];
  const truncateNotify = input.push ? [`    perform pg_notify(${channel}, '');`] : [];
  return [
    ...declared,
    "begin",
    "  if tg_op = 'TRUNCATE' then",
    `    insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
    `    values (pg_current_xact_id(), ${rel}, 'truncate', '{}'::jsonb, null);`,
    ...truncateNotify,
    "    return null;",
    "  end if;",
    "  if tg_op = 'INSERT' then",
    insert("insert", "okm_new"),
    "  elsif tg_op = 'DELETE' then",
    insert("delete", "okm_old"),
    "  else",
    insert("update", "okm_new"),
    insert("delete", "okm_old o", vanished),
    "  end if;",
    ...notify,
    "  return null;",
    "end",
  ].join("\n");
}

function tenantNotify(channel: string, columns: readonly string[]): string[] {
  const expr = tenantExpr(columns);
  return [
    "  if tg_op = 'INSERT' then",
    `    select json_agg(distinct ${expr})::text into tenants from okm_new;`,
    "  elsif tg_op = 'DELETE' then",
    `    select json_agg(distinct ${expr})::text into tenants from okm_old;`,
    "  else",
    `    select json_agg(distinct token)::text into tenants from (select ${expr} as token from okm_new union select ${expr} from okm_old) s;`,
    "  end if;",
    "  if tenants is null then tenants := '[]'; end if;",
    `  if octet_length(tenants) > ${String(WATCH_PAYLOAD_MAX)} then`,
    `    perform pg_notify(${channel}, '');`,
    "  else",
    `    perform pg_notify(${channel}, tenants);`,
    "  end if;",
  ];
}

function keyExpr(keys: readonly FeedKey[]): string {
  const parts = keys.flatMap((key) => [quoteLiteral(key.field), keyValue(key)]);
  return `jsonb_build_object(${parts.join(", ")})`;
}

/**
 * The value written for one key column.
 *
 * `jsonb_build_object` prints a `timestamptz` in the writer's `TimeZone`, so two
 * writers would store two keys for one row. It is written as ISO 8601 in UTC with
 * a `Z` suffix and six fractional digits, so `new Date(key)` gives the instant on
 * any host. `to_char` is null for `infinity` and `-infinity`, which are not instants and keep their text. Other
 * types print the same in every session, except `money`, `bytea`, `interval`, and
 * `float4` and `float8`, which follow `lc_monetary`, `bytea_output`,
 * `IntervalStyle`, and `extra_float_digits`.
 */
function keyValue(key: FeedKey): string {
  const column = quoteIdent(key.sql);
  if (!/^timestamptz|with time zone/.test(key.type)) return column;
  // to_char is null for an infinite value, which then keeps its own text.
  return `coalesce(to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), ${column}::text)`;
}

/** The join condition between `o` (old rows) and `n` (new rows) on every key column. */
function sameKey(keys: readonly FeedKey[]): string {
  return keys.map((key) => `n.${quoteIdent(key.sql)} = o.${quoteIdent(key.sql)}`).join(" and ");
}

function tenantExpr(columns: readonly string[] | undefined): string {
  if (columns === undefined || columns.length === 0) return "null";
  return columns.map((name) => `${quoteIdent(name)}::text`).join(" || chr(31) || ");
}
