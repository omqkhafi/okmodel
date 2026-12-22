/**
 * Statement-level watch triggers.
 *
 * One function per watched table. PostgreSQL refuses transition tables on a
 * trigger that lists more than one event, and it refuses them on truncate, so
 * a watched table gets four triggers (insert, update, delete, truncate). A
 * tenant function branches on `TG_OP` and notifies `''` for truncate before it
 * reads a transition table. A table with no tenant column uses the same four
 * triggers and a body that only notifies. A statement that touched no row
 * notifies nothing. `push: false` emits nothing.
 * `watch.feed` keeps those four triggers, always with transition tables, and
 * inserts one row per key into `okm_changes`. The managed tables are emitted
 * once per schema.
 *
 * A `via()` table has no tenant column, so its bodies join the path to the tenant
 * table. When it has a feed, every table its path reads writes its delete rows too:
 * a fed one already does, and an unfed one gets an `okm_via_mark` trigger. Each of
 * them also gets `okm_via_move`, which follows a row that changed tenant.
 *
 * The payload is `''` (wake every listener) or a JSON array of distinct tenant
 * keys. It is never row data. A payload longer than {@link WATCH_PAYLOAD_MAX}
 * bytes is sent as `''`.
 */

import { fitIdentifier } from "../../contracts/catalog/identifier.js";
import { functionObject, triggerObject } from "../../contracts/catalog/routine.js";
import type { CatalogObject, Provenance } from "../../contracts/catalog/types.js";
import type { WatchFeature } from "../../contracts/feature.js";
import type { CatalogCompileInput } from "./catalog-draft.js";
import { qualifiedIdent, quoteIdent, quoteLiteral } from "./quote.js";
import { definition } from "./misuse.js";
import { WATCH_PAYLOAD_MAX, watchChannel } from "./watch-channel.js";
import {
  feedFunctionBody,
  feedKeepComment,
  markFunctionBody,
  moveFunctionBody,
  managedFeedObjects,
  UNTOUCHED_RETURNS,
  type MovedChild,
  type FeedKey,
  type Via,
} from "./watch-feed-ddl.js";
import { parseKeep } from "./watch-keep.js";
import { markRel, pathLinks, VIA_MARK, VIA_MOVE } from "./watch-path.js";

export { isWatchFunctionName } from "./watch-path.js";

const TRIGGER_INSERT = "okm_watch_insert";
const TRIGGER_UPDATE = "okm_watch_update";
const TRIGGER_DELETE = "okm_watch_delete";
const TRIGGER_TRUNCATE = "okm_watch_truncate";

/** A prepared table the compiler can see. */
type WatchTable = CatalogCompileInput["prepared"][number];

/**
 * Whether `name` is a watch trigger this compiler emits.
 *
 * @param name - Trigger name
 * @returns True for the four watch trigger names
 */
export function isWatchTriggerName(name: string): boolean {
  return (
    name === TRIGGER_INSERT ||
    name === TRIGGER_UPDATE ||
    name === TRIGGER_DELETE ||
    name === TRIGGER_TRUNCATE
  );
}

/**
 * Function and trigger objects for every table that sets `watch`.
 *
 * @param input - Prepared tables and the schema's tenant fields
 * @returns Catalog objects, or an empty list
 */
export function watchObjects(input: CatalogCompileInput): CatalogObject[] {
  const objects: CatalogObject[] = [];
  let feedProvenance: Provenance | undefined;
  for (const item of input.prepared) {
    const declared = readWatch(item);
    if (declared === undefined || (declared.push === false && declared.keep === undefined))
      continue;
    const channel = watchChannel(item.sqlName);
    const tenant = tenantColumns(item, input);
    const via = viaOf(item, input);
    const name = fitIdentifier(`okm_watch_${item.sqlName}`);
    const provenance = item.provenance;
    const keep = declared.keep;
    const keys = keep === undefined ? [] : keyColumns(item);
    if (keep !== undefined && keys.length === 0) {
      definition(`Table ${item.tsName} watch.feed needs a primary key.`);
    }
    if (keep !== undefined) feedProvenance ??= provenance;
    const feed = keep !== undefined;
    objects.push(
      functionObject({
        namespace: item.parent.namespace,
        name,
        returns: "trigger",
        language: "plpgsql",
        volatility: "volatile",
        security: "invoker",
        body:
          keep === undefined
            ? via !== undefined
              ? viaBody(channel, via)
              : tenant === undefined
                ? plainBody(channel)
                : tenantBody(channel, tenant)
            : feedFunctionBody({
                rel: item.sqlName,
                channel,
                keys,
                tenant,
                via,
                push: declared.push,
              }),
        ...(keep === undefined ? {} : { comment: feedKeepComment(keep.text) }),
        ...(feed
          ? {
              dependencies: [
                { kind: "table" as const, namespace: item.parent.namespace, name: "okm_changes" },
              ],
            }
          : {}),
        provenance,
      }),
    );
    const call = {
      namespace: item.parent.namespace,
      name,
      argTypes: [] as readonly string[],
    };
    objects.push(
      triggerObject({
        parent: item.parent,
        name: TRIGGER_INSERT,
        timing: "after",
        events: ["insert"],
        level: "statement",
        calls: call,
        referencing: { new: "okm_new" },
        provenance,
      }),
      triggerObject({
        parent: item.parent,
        name: TRIGGER_UPDATE,
        timing: "after",
        events: ["update"],
        level: "statement",
        calls: call,
        referencing: { old: "okm_old", new: "okm_new" },
        provenance,
      }),
      triggerObject({
        parent: item.parent,
        name: TRIGGER_DELETE,
        timing: "after",
        events: ["delete"],
        level: "statement",
        calls: call,
        referencing: { old: "okm_old" },
        provenance,
      }),
      triggerObject({
        parent: item.parent,
        name: TRIGGER_TRUNCATE,
        timing: "after",
        events: ["truncate"],
        level: "statement",
        calls: call,
        provenance,
      }),
    );
  }
  if (feedProvenance !== undefined) {
    objects.push(...markObjects(input));
    objects.push(...moveObjects(input));
    objects.push(...managedFeedObjects(input.namespace, feedProvenance));
  }
  return objects;
}

function readWatch(
  item: WatchTable,
):
  | { readonly push: boolean; readonly keep?: { readonly text: string; readonly ms: number } }
  | undefined {
  const watch = (item.options as { readonly watch?: WatchFeature } | undefined)?.watch;
  if (watch === undefined) return undefined;
  if (watch.feed === undefined) return { push: watch.push };
  const keep = parseKeep(watch.feed.keep);
  if (keep === undefined) {
    definition(`Table ${item.tsName} watch.feed.keep must be a duration, for example "7d".`);
  }
  return { push: watch.push, keep };
}

function keyColumns(item: WatchTable): FeedKey[] {
  const columns = item.primaryKey?.columns ?? [];
  const fields = [...item.byField.entries()];
  return columns.map((sql) => {
    const found = fields.find(([, column]) => column.sqlName === sql);
    return { field: found?.[0] ?? sql, sql, type: found?.[1].dataType ?? "" };
  });
}

function tenantColumns(
  item: WatchTable,
  input: CatalogCompileInput,
): readonly string[] | undefined {
  const fields = input.tenancyFields;
  if (fields === undefined || fields.length === 0) return undefined;
  if (input.isPath?.(item.tsName) === true) return undefined;
  const tenancy = (
    item.options as { readonly tenancy?: { readonly kind?: string; readonly via?: string } }
  ).tenancy;
  if (tenancy?.kind === "global" || tenancy?.via !== undefined) return undefined;
  const sql = fields.flatMap((field) => {
    const column = item.byField.get(field);
    return column === undefined ? [] : [column.sqlName];
  });
  return sql.length > 0 ? sql : undefined;
}

/** The joins of a `via()` table, and where its first parent's delete rows are. */
function viaOf(item: WatchTable, input: CatalogCompileInput): Via | undefined {
  const steps = input.pathOf?.(item.tsName);
  const fields = input.tenancyFields;
  if (steps === undefined || steps.length === 0 || fields === undefined) return undefined;
  let child = item;
  const joins = steps.map((step) => {
    const parent = preparedOf(input, step.parent);
    const local = child.byField.get(step.localField);
    const remote = parent.byField.get(step.remoteField);
    if (local === undefined || remote === undefined) {
      definition(`Table ${item.tsName} tenancy via names a column that is not in the schema.`);
    }
    child = parent;
    return {
      // `schema()` compiles every table in `public`; `placeCatalog` moves this name with it.
      ref: qualifiedIdent("public", parent.sqlName),
      local: local.sqlName,
      remote: remote.sqlName,
      type: local.dataType,
    };
  });
  const tenant = fields.flatMap((field) => {
    const column = child.byField.get(field);
    return column === undefined ? [] : [column.sqlName];
  });
  const first = steps[0];
  if (first === undefined) return undefined;
  const parent = preparedOf(input, first.parent);
  const { rel } = markRel(parent.sqlName, isFed(parent), primaryFields(parent), first.remoteField);
  return { joins, tenant, gone: { rel, field: first.remoteField } };
}

/** The `okm_via_mark` objects of every table a fed `via()` table resolves its tenant through. */
function markObjects(input: CatalogCompileInput): CatalogObject[] {
  const pathOf = input.pathOf;
  if (pathOf === undefined) return [];
  // Parent table to the marker it writes and the key fields its children match on.
  const marks = new Map<string, { rel: string; fields: Set<string> }>();
  for (const item of input.prepared) {
    if (!isFed(item)) continue;
    for (const link of pathLinks(item.tsName, pathOf)) {
      const parent = preparedOf(input, link.parent);
      const found = markRel(parent.sqlName, isFed(parent), primaryFields(parent), link.field);
      if (!found.marker) continue;
      const mark = marks.get(link.parent) ?? { rel: found.rel, fields: new Set<string>() };
      mark.fields.add(link.field);
      marks.set(link.parent, mark);
    }
  }
  const objects: CatalogObject[] = [];
  for (const [table, mark] of marks) {
    const item = preparedOf(input, table);
    const name = fitIdentifier(`${VIA_MARK}_${item.sqlName}`);
    const provenance = item.provenance;
    const keys = [...mark.fields].sort().map((field) => {
      const column = item.byField.get(field);
      return { field, sql: column?.sqlName ?? field, type: column?.dataType ?? "" };
    });
    objects.push(
      functionObject({
        namespace: item.parent.namespace,
        name,
        returns: "trigger",
        language: "plpgsql",
        volatility: "volatile",
        security: "invoker",
        body: markFunctionBody({
          rel: mark.rel,
          keys,
          tenant: tenantColumns(item, input),
          via: viaOf(item, input),
        }),
        dependencies: [
          { kind: "table" as const, namespace: item.parent.namespace, name: "okm_changes" },
        ],
        provenance,
      }),
      triggerObject({
        parent: item.parent,
        name: VIA_MARK,
        timing: "after",
        events: ["delete"],
        level: "statement",
        calls: { namespace: item.parent.namespace, name, argTypes: [] },
        referencing: { old: "okm_old" },
        provenance,
      }),
    );
  }
  return objects;
}

/** The `okm_via_move` objects of every table a fed `via()` table resolves its tenant through. */
function moveObjects(input: CatalogCompileInput): CatalogObject[] {
  const pathOf = input.pathOf;
  if (pathOf === undefined) return [];
  // Parent table to the fed via() tables under it.
  const moves = new Map<string, MovedChild[]>();
  for (const item of input.prepared) {
    const declared = readWatch(item);
    if (declared?.keep === undefined) continue;
    const via = viaOf(item, input);
    if (via === undefined) continue;
    pathLinks(item.tsName, pathOf).forEach((link, at) => {
      const children = moves.get(link.parent) ?? [];
      children.push({
        rel: item.sqlName,
        ref: qualifiedIdent("public", item.sqlName),
        channel: watchChannel(item.sqlName),
        push: declared.push,
        keys: keyColumns(item),
        down: via.joins.slice(0, at + 1),
      });
      moves.set(link.parent, children);
    });
  }
  const objects: CatalogObject[] = [];
  for (const [table, children] of moves) {
    const item = preparedOf(input, table);
    const name = fitIdentifier(`${VIA_MOVE}_${item.sqlName}`);
    const provenance = item.provenance;
    const tenant = tenantColumns(item, input);
    // Tenancy adds its column to a tenant table's primary key, and a move changes it. The
    // declared key is unique without it, and so is the column the rows below point at.
    const declared = (item.primaryKey?.columns ?? []).filter((c) => tenant?.includes(c) !== true);
    objects.push(
      functionObject({
        namespace: item.parent.namespace,
        name,
        returns: "trigger",
        language: "plpgsql",
        volatility: "volatile",
        security: "invoker",
        body: moveFunctionBody({
          tenant,
          via: viaOf(item, input),
          pair: declared.length > 0 ? declared : [children[0]!.down.at(-1)!.remote],
          children,
        }),
        dependencies: [
          { kind: "table" as const, namespace: item.parent.namespace, name: "okm_changes" },
        ],
        provenance,
      }),
      triggerObject({
        parent: item.parent,
        name: VIA_MOVE,
        timing: "after",
        events: ["update"],
        level: "statement",
        calls: { namespace: item.parent.namespace, name, argTypes: [] },
        referencing: { old: "okm_old", new: "okm_new" },
        provenance,
      }),
    );
  }
  return objects;
}

function preparedOf(input: CatalogCompileInput, name: string): WatchTable {
  const found = input.prepared.find((item) => item.tsName === name);
  if (found === undefined) definition(`Table ${name} is named by tenancy via and is not listed.`);
  return found;
}

function isFed(item: WatchTable): boolean {
  return readWatch(item)?.keep !== undefined;
}

function primaryFields(item: WatchTable): string[] {
  return keyColumns(item).map((key) => key.field);
}

/** A push-only `via()` table: the tenants of the rows, joined along the path. */
function viaBody(channel: string, via: Via): string {
  const notify = quoteLiteral(channel);
  const rows = (from: string): string => {
    let alias = "o";
    const joins = via.joins.map((step, at) => {
      const to = `p${String(at)}`;
      const line = `left join ${step.ref} ${to} on ${to}.${quoteIdent(step.remote)} = ${alias}.${quoteIdent(step.local)}`;
      alias = to;
      return line;
    });
    const token = via.tenant.map((name) => `${alias}.${quoteIdent(name)}::text`);
    return `select ${token.join(" || chr(31) || ")} as token from ${from} o ${joins.join(" ")}`;
  };
  return [
    "declare tenants text;",
    "begin",
    "  if tg_op = 'TRUNCATE' then",
    `    perform pg_notify(${notify}, '');`,
    "    return null;",
    "  end if;",
    "  if tg_op = 'INSERT' then",
    `    ${tokens(rows("okm_new"))}`,
    "  elsif tg_op = 'DELETE' then",
    `    ${tokens(rows("okm_old"))}`,
    "  else",
    `    ${tokens(`${rows("okm_new")} union all ${rows("okm_old")}`)}`,
    "  end if;",
    `  if octet_length(tenants) > ${String(WATCH_PAYLOAD_MAX)} then tenants := ''; end if;`,
    `  if tenants <> '[]' then perform pg_notify(${notify}, tenants); end if;`,
    "  return null;",
    "end",
  ].join("\n");
}

/** `''` wakes every listener: a parent a cascade removed leaves no tenant to name. */
function tokens(rows: string): string {
  return `select case when bool_or(token is null) then '' else coalesce(json_agg(distinct token), '[]')::text end into tenants from (${rows}) s;`;
}

function plainBody(channel: string): string {
  return [
    "begin",
    ...UNTOUCHED_RETURNS,
    `  perform pg_notify(${quoteLiteral(channel)}, '');`,
    "  return null;",
    "end",
  ].join("\n");
}

function tenantBody(channel: string, columns: readonly string[]): string {
  const notify = quoteLiteral(channel);
  const expr = columns.map((name) => `${quoteIdent(name)}::text`).join(" || chr(31) || ");
  return [
    "declare tenants text;",
    "begin",
    "  if tg_op = 'TRUNCATE' then",
    `    perform pg_notify(${notify}, '');`,
    "    return null;",
    "  end if;",
    "  if tg_op = 'INSERT' then",
    `    select json_agg(distinct ${expr})::text into tenants from okm_new;`,
    "  elsif tg_op = 'DELETE' then",
    `    select json_agg(distinct ${expr})::text into tenants from okm_old;`,
    "  else",
    `    select json_agg(distinct token)::text into tenants from (select ${expr} as token from okm_new union select ${expr} from okm_old) s;`,
    "  end if;",
    "  if tenants is null then return null; end if;",
    `  if octet_length(tenants) > ${String(WATCH_PAYLOAD_MAX)} then`,
    `    perform pg_notify(${notify}, '');`,
    "  else",
    `    perform pg_notify(${notify}, tenants);`,
    "  end if;",
    "  return null;",
    "end",
  ].join("\n");
}
