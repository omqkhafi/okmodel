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
 * @returns Catalog objects, in dependency order
 */
export function managedFeedObjects(namespace: Namespace): CatalogObject[] {
  // The feed's own, so the catalog hash does not depend on which fed table is listed first.
  const provenance: Provenance = { origin: "trait", name: "watch.feed" };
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

/** One join step of a `via()` path: a table, and the columns that match it to the step before. */
export type ViaJoin = {
  /** Schema-qualified parent, as {@link FEED_CHANGES_REF} is. */
  readonly ref: string;
  /** SQL column on the row before this step. */
  readonly local: string;
  /** SQL column on the parent. */
  readonly remote: string;
  /** Catalog type of the local column, which decides how a key value is printed. */
  readonly type: string;
};

/** How a `via()` table finds the tenant of a row. */
export type Via = {
  readonly joins: readonly ViaJoin[];
  /** Tenant columns of the table the path ends on. */
  readonly tenant: readonly string[];
  /** Where the first parent's delete rows are, and the key field they are matched on. */
  readonly gone: { readonly rel: string; readonly field: string };
};

/** The joins from the row `alias` to the end of the path, and the tenant text they reach. */
function joinPath(via: Via, alias: string, prefix: string): { joins: string[]; tenant: string } {
  let from = alias;
  const joins = via.joins.map((step, at) => {
    const to = `${prefix}${String(at)}`;
    const line = `    left join ${step.ref} ${to} on ${to}.${quoteIdent(step.remote)} = ${from}.${quoteIdent(step.local)}`;
    from = to;
    return line;
  });
  return { joins, tenant: tenantExpr(via.tenant, from) };
}

/**
 * The same for an old row, which may have lost its parent in this statement.
 *
 * PostgreSQL fires a parent's statement trigger before the cascade's child trigger, so the
 * parent's delete row of this transaction holds the tenant. The rows are read once, by `rel`
 * and `xid`, and joined: never a subquery per row.
 */
function oldPath(via: Via, alias: string, prefix: string): { joins: string[]; tenant: string } {
  const path = joinPath(via, alias, prefix);
  const first = via.joins[0];
  if (first === undefined) return path;
  const field = `key ->> ${quoteLiteral(via.gone.field)}`;
  const gone = `${prefix}gone`;
  return {
    joins: [
      ...path.joins,
      `    left join (`,
      `      select distinct on (${field}) ${field} as parent_key, tenant from ${FEED_CHANGES_REF}`,
      `      where rel = ${quoteLiteral(via.gone.rel)} and xid = pg_current_xact_id() and op = 'delete'`,
      `      order by ${field}, seq desc`,
      `    ) ${gone} on ${gone}.parent_key = (${keyText(`${alias}.${quoteIdent(first.local)}`, first.type)})`,
    ],
    tenant: `coalesce(${path.tenant}, ${gone}.tenant)`,
  };
}

/** The tenant text and joins of the rows of one transition table. */
function tenantOf(
  input: { readonly tenant: readonly string[] | undefined; readonly via?: Via | undefined },
  old: boolean,
): { joins: string[]; tenant: string } {
  if (input.via === undefined) return { joins: [], tenant: tenantExpr(input.tenant) };
  return old ? oldPath(input.via, "o", "p") : joinPath(input.via, "o", "p");
}

/**
 * Function body that inserts change rows and, when `push` is set, notifies.
 *
 * Every table the body names is schema-qualified ({@link FEED_CHANGES_REF}).
 *
 * Truncate has no transition table. It inserts one row and returns before any
 * read of `okm_new` or `okm_old` (transition tables take no schema). An update also writes a `delete` row for every
 * key of `okm_old` that `okm_new` no longer holds: a key change, or a row that
 * moved to another partition, fires no delete trigger, so the old key would stay
 * in the consumer's index. The test is an anti-join on the raw key columns, so
 * the planner hashes the new rows once.
 *
 * A `via()` table has no tenant column, so its rows join the path, and an update that points a
 * row at a parent of another tenant also writes a `delete` row for the old one.
 *
 * @param input - Table, channel, keys, tenant columns or path, and whether to notify
 * @returns The plpgsql body, without dollar quotes
 */
export function feedFunctionBody(input: {
  readonly rel: string;
  readonly channel: string;
  readonly keys: readonly FeedKey[];
  readonly tenant: readonly string[] | undefined;
  readonly via?: Via | undefined;
  readonly push: boolean;
}): string {
  const rel = quoteLiteral(input.rel);
  const channel = quoteLiteral(input.channel);
  // A via table joins its path, so its columns are qualified. Every other body is unqualified.
  const key = keyExpr(input.keys, input.via === undefined ? undefined : "o");
  // A via table's wake reads the tenants off the rows it wrote, so the path is joined once.
  const collect = input.push && input.via !== undefined;
  const insert = (
    op: string,
    from: string,
    path: { joins: string[]; tenant: string },
    where = "",
    indent = "    ",
  ): string => {
    if (input.via === undefined) {
      const source = where === "" ? from : `${from} o ${where}`;
      return [
        `${indent}insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
        `${indent}select pg_current_xact_id(), ${rel}, '${op}', ${key}, ${path.tenant}`,
        `${indent}from ${source};`,
      ].join("\n");
    }
    const lines = [
      `insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
      `select pg_current_xact_id(), ${rel}, '${op}', ${key}, ${path.tenant}`,
      `from ${from} o`,
      ...path.joins.map((line) => line.slice(4)),
      ...(where === "" ? [] : [where]),
    ];
    const text = lines.map((line) => indent + line).join("\n");
    if (!collect) return `${text};`;
    return [
      `${indent}with written as (`,
      text,
      `${indent}returning tenant`,
      `${indent}) select touched || coalesce(array_agg(distinct tenant), '{}') into touched from written;`,
    ].join("\n");
  };
  // A key in okm_old that okm_new lacks left the table: see decision:the-change-feed-and-close-tell-the-truth.
  const vanished = `where not exists (select 1 from okm_new n where ${sameKey(input.keys)})`;
  const moved = input.via === undefined ? [] : movedRows(input.via, input.keys, insert);
  const notify = !input.push
    ? []
    : input.via !== undefined
      ? collectedNotify(channel)
      : input.tenant !== undefined
        ? tenantNotify(channel, input.tenant)
        : [...UNTOUCHED_RETURNS, `  perform pg_notify(${channel}, '');`];
  const declared = !input.push
    ? []
    : input.via !== undefined
      ? ["declare", "  tenants text;", "  touched text[] := '{}';"]
      : input.tenant !== undefined
        ? ["declare", "  tenants text;"]
        : [];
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
    insert("insert", "okm_new", tenantOf(input, false)),
    "  elsif tg_op = 'DELETE' then",
    insert("delete", "okm_old", tenantOf(input, true)),
    "  else",
    ...moved,
    insert("update", "okm_new", tenantOf(input, false)),
    insert("delete", "okm_old", tenantOf(input, true), vanished),
    "  end if;",
    ...notify,
    "  return null;",
    "end",
  ].join("\n");
}

/**
 * The `delete` rows of a `via()` update that changed tenant, written before the `update` rows.
 *
 * Nothing runs unless a row's parent column changed.
 */
function movedRows(
  via: Via,
  keys: readonly FeedKey[],
  insert: (
    op: string,
    from: string,
    path: { joins: string[]; tenant: string },
    where: string,
    indent: string,
  ) => string,
): string[] {
  const first = via.joins[0];
  if (first === undefined) return [];
  const column = quoteIdent(first.local);
  const changed = `n.${column} is distinct from o.${column}`;
  const before = oldPath(via, "o", "p");
  const after = joinPath(via, "n", "q");
  return [
    `    if exists (select 1 from okm_old o join okm_new n on ${sameKey(keys)} where ${changed}) then`,
    insert(
      "delete",
      "okm_old",
      {
        joins: [`    join okm_new n on ${sameKey(keys)}`, ...before.joins, ...after.joins],
        tenant: before.tenant,
      },
      `where ${changed} and ${before.tenant} is distinct from ${after.tenant}`,
      "      ",
    ),
    "    end if;",
  ];
}

/**
 * The delete rows a table writes for the `via()` tables under it: see `markRel`.
 *
 * @param input - Marker name, the key fields children match on, and the table's tenant
 * @returns The plpgsql body of an after-delete statement trigger
 */
export function markFunctionBody(input: {
  readonly rel: string;
  readonly keys: readonly FeedKey[];
  readonly tenant: readonly string[] | undefined;
  readonly via?: Via | undefined;
}): string {
  const path = tenantOf(input, true);
  const keys = keyExpr(input.keys, "o");
  return [
    "begin",
    `  insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
    `  select pg_current_xact_id(), ${quoteLiteral(input.rel)}, 'delete', ${keys}, ${path.tenant}`,
    "  from okm_old o",
    ...path.joins.map((line) => line.slice(2)),
    "  ;",
    "  return null;",
    "end",
  ].join("\n");
}

/** Returns from a statement trigger whose statement touched no row. A truncate has no rows to count. */
export const UNTOUCHED_RETURNS: readonly string[] = [
  "  if tg_op = 'DELETE' then",
  "    if not exists (select 1 from okm_old) then return null; end if;",
  "  elsif tg_op <> 'TRUNCATE' then",
  "    if not exists (select 1 from okm_new) then return null; end if;",
  "  end if;",
];

/**
 * Notifies the tenants in `touched`, and nothing when no row was written.
 * `''` wakes every listener, which is what a row with no resolved tenant needs.
 */
function collectedNotify(channel: string): string[] {
  return [
    "  select case when bool_or(token is null) then '' else coalesce(json_agg(distinct token), '[]')::text end",
    "    into tenants from unnest(touched) token;",
    `  if octet_length(tenants) > ${String(WATCH_PAYLOAD_MAX)} then tenants := ''; end if;`,
    `  if tenants <> '[]' then perform pg_notify(${channel}, tenants); end if;`,
  ];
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
    "  if tenants is null then return null; end if;",
    `  if octet_length(tenants) > ${String(WATCH_PAYLOAD_MAX)} then`,
    `    perform pg_notify(${channel}, '');`,
    "  else",
    `    perform pg_notify(${channel}, tenants);`,
    "  end if;",
  ];
}

function keyExpr(keys: readonly FeedKey[], alias?: string): string {
  const prefix = alias === undefined ? "" : `${alias}.`;
  const parts = keys.flatMap((key) => [
    quoteLiteral(key.field),
    keyValue(`${prefix}${quoteIdent(key.sql)}`, key.type),
  ]);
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
function keyValue(column: string, type: string): string {
  if (!/^timestamptz|with time zone/.test(type)) return column;
  // to_char is null for an infinite value, which then keeps its own text.
  return `coalesce(to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), ${column}::text)`;
}

/** A column as `key ->> field` prints the value {@link keyValue} stored. */
function keyText(column: string, type: string): string {
  const value = keyValue(column, type);
  return value === column ? `${column}::text` : value;
}

/** The join condition between `o` (old rows) and `n` (new rows) on every key column. */
function sameKey(keys: readonly FeedKey[]): string {
  return keys.map((key) => `n.${quoteIdent(key.sql)} = o.${quoteIdent(key.sql)}`).join(" and ");
}

function tenantExpr(columns: readonly string[] | undefined, alias?: string): string {
  if (columns === undefined || columns.length === 0) return "null";
  const prefix = alias === undefined ? "" : `${alias}.`;
  return columns.map((name) => `${prefix}${quoteIdent(name)}::text`).join(" || chr(31) || ");
}

/** A fed `via()` table under a path table: how to reach its rows from a moved row. */
export type MovedChild = {
  readonly rel: string;
  /** Schema-qualified table, as {@link ViaJoin.ref} is. */
  readonly ref: string;
  readonly channel: string;
  readonly push: boolean;
  readonly keys: readonly FeedKey[];
  /**
   * The first joins of the child's path, ending on the moved table: the child's own join first.
   * The last one's `remote` is the column of the moved row the rows below point at.
   */
  readonly down: readonly ViaJoin[];
};

/**
 * The after-update statement trigger of a table a fed `via()` path reads
 * (decision:via-children-follow-a-moved-parent).
 *
 * When a row's tenant changed, every row under it gets a `delete` for the old tenant and then
 * an `update` for the new one. The transition tables are joined once, and the rows below come
 * from joins: never a subquery per row. A statement that moves nothing reads no child.
 *
 * A cached plpgsql plan is built for the size of the first statement of the session. The test
 * for a move is an `except`, which is never a nested loop, so it stays cached. The write joins
 * the transition tables, so it runs through `execute`, planned for the rows it has.
 *
 * @param input - The table's tenant columns or path, the columns that pair an old row with its
 *   new one, and the `via()` tables under it
 * @returns The plpgsql body
 */
export function moveFunctionBody(input: {
  readonly tenant: readonly string[] | undefined;
  readonly via?: Via | undefined;
  readonly pair: readonly string[];
  readonly children: readonly MovedChild[];
}): string {
  const pair = input.pair
    .map((column) => `n.${quoteIdent(column)} = o.${quoteIdent(column)}`)
    .join(" and ");
  const first = input.via?.joins[0];
  const before =
    input.via === undefined
      ? { joins: [], tenant: tenantExpr(input.tenant, "o") }
      : joinPath(input.via, "o", "p");
  const after =
    input.via === undefined
      ? { joins: [], tenant: tenantExpr(input.tenant, "n") }
      : joinPath(input.via, "n", "q");
  // A via table changes tenant only through its parent column; a tenant table through its own.
  const decides = first === undefined ? (input.tenant ?? []) : [first.local];
  const compared = [...input.pair, ...decides].map(quoteIdent).join(", ");
  const push = input.children.some((child) => child.push);
  const blocks = input.children.flatMap((child) => {
    const top = child.down[child.down.length - 1] as ViaJoin;
    // From the moved row down to the child: each table points at the one above it.
    let above = "m.moved_key";
    const down: string[] = [];
    for (let at = child.down.length - 1; at >= 0; at -= 1) {
      const step = child.down[at] as ViaJoin;
      const below = at === 0 ? undefined : (child.down[at - 1] as ViaJoin);
      const alias = below === undefined ? "o" : `c${String(at - 1)}`;
      down.push(
        `      join ${below?.ref ?? child.ref} ${alias} on ${alias}.${quoteIdent(step.local)} = ${above}`,
      );
      if (below !== undefined) above = `${alias}.${quoteIdent(below.remote)}`;
    }
    const insert = [
      `      insert into ${FEED_CHANGES_REF} (xid, rel, op, key, tenant)`,
      `      select pg_current_xact_id(), ${quoteLiteral(child.rel)}, w.op, ${keyExpr(child.keys, "o")},`,
      `        case w.op when 'delete' then m.was else m.now end`,
      "      from moved m",
      ...down,
      "      cross join (values ('delete'), ('update')) w(op)",
      "      order by w.op",
    ];
    return [
      "    execute $okm_move$",
      "    with moved as (",
      `      select n.${quoteIdent(top.remote)} as moved_key, ${before.tenant} as was, ${after.tenant} as now`,
      `      from okm_old o join okm_new n on ${pair}`,
      ...before.joins.map((line) => `  ${line}`),
      ...after.joins.map((line) => `  ${line}`),
      `      where ${before.tenant} is distinct from ${after.tenant}`,
      ...(child.push
        ? [
            "    ), written as (",
            ...insert,
            "      returning tenant",
            "    ) select coalesce(array_agg(distinct tenant), '{}') from written",
            "    $okm_move$ into touched;",
            ...collectedNotify(quoteLiteral(child.channel)),
          ]
        : ["    )", ...insert, "    $okm_move$;"]),
    ];
  });
  return [
    ...(push ? ["declare", "  tenants text;", "  touched text[];"] : []),
    "begin",
    `  if exists (select ${compared} from okm_old except select ${compared} from okm_new) then`,
    ...blocks,
    "  end if;",
    "  return null;",
    "end",
  ].join("\n");
}
