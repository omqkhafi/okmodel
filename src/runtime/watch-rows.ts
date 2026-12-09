/**
 * What a named watch does with a batch of changes.
 *
 * The feed stores keys, not rows. A batch is turned into rows by one typed `find` per 200 keys
 * (an OR chain over the key columns). A key that comes back is a row as it is now. A key that does
 * not is gone: deleted, outside `where`, or not visible to this client. That is a set difference,
 * never `op === "delete"`, because the table is the truth and a change can be old.
 *
 * Per key in a batch: gone is a `delete`. Otherwise `insert` when the batch holds an insert for
 * the key after the last truncate, else `update`; `upsert` takes both. A batch runs `truncate`,
 * then the rows, then the deletes. Everything here loads with the first named subscription and
 * not before.
 */

import { OkmError } from "../contracts/error.js";
import { tag } from "../dialects/pg/operators.js";
import { runRead, type Session } from "./client.js";
import type { FeedChange, FeedResync } from "./types.js";

/** How many keys one row read carries. Measured on PostgreSQL: 200 keys 5 ms, 1000 keys 40 ms. */
const CHUNK = 200;

/** Primary keys one snapshot page reads. A page is delivered, then the next is read. */
const SCAN_PAGE = 500;

/** A change op. */
export type Op = FeedChange["op"];

type Row = Record<string, unknown>;
type Key = Readonly<Record<string, unknown>>;

/** The handler object of a named subscription, after the shape check. */
export type RowHandlers = {
  readonly insert?: (row: never, ctx: object) => unknown;
  readonly update?: (row: never, ctx: object) => unknown;
  readonly upsert?: (row: never, ctx: object) => unknown;
  readonly delete?: (key: Key, ctx: object) => unknown;
  readonly truncate?: (ctx: object) => unknown;
};

/** The function form of a named subscription. */
export type FeedFn = (changes: readonly FeedChange[], ctx: object) => unknown;

/** What the parser hands the runner for a named subscription. */
export type NamedCall = {
  readonly name: string;
  readonly from: "now" | "start" | "snapshot";
  readonly where: unknown;
  readonly select: readonly string[] | undefined;
  readonly transactional: boolean;
  readonly onResync:
    | { readonly "~resync": "restart" }
    | ((info: FeedResync) => unknown)
    | undefined;
  /** The ops the handler sees (function form) or is derived from the handler keys (rows form). */
  readonly ops: ReadonlySet<Op>;
  /** `truncate: false`: a truncate is read and dropped. */
  readonly ignoreTruncate: boolean;
  readonly fn: FeedFn | undefined;
  readonly rows: RowHandlers | undefined;
};

/** Where the batch is read and which handler context it gets. */
export type Env = {
  readonly session: Session;
  readonly table: string;
  /** The transaction client in `transaction: true` mode. The read then goes through it. */
  readonly client: object | undefined;
  /** Ends the subscription: `run()` rejects with the error. */
  readonly end: (reason: OkmError) => void;
};

type Wanted = { readonly key: Key; readonly id: string; insert: boolean };

type Prepared = {
  readonly truncated: boolean;
  /** The distinct keys after the last truncate, in the order they first appear. */
  readonly keys: readonly Wanted[];
};

/** The names of the key columns that carry a time, whose key is text and whose row is a `Date`. */
type Shape = {
  /** The primary-key fields: what a key and a row are matched on. */
  readonly fields: readonly string[];
  /** The fields a `where` may name. A scoped client leaves out the tenant key: the scope sets it. */
  readonly seek: readonly string[];
  readonly times: ReadonlySet<string>;
  readonly max: number;
};

/**
 * Delivers one batch of changes to a named subscription's handler.
 *
 * @param call - The parsed subscription
 * @param env - The session, the table, and the transaction client when there is one
 * @param changes - Every change read since the cursor, in `(xid, seq)` order
 */
export async function deliverBatch(
  call: NamedCall,
  env: Env,
  changes: readonly FeedChange[],
): Promise<void> {
  const seen = changes.filter((change) => call.ops.has(change.op));
  if (call.fn !== undefined) {
    if (seen.length === 0) return;
    await runFunction(call, env, call.fn, seen);
    return;
  }
  const rows = call.rows;
  if (rows === undefined || seen.length === 0) return;
  const ctx = env.client === undefined ? {} : { tx: env.client };
  const shape = shapeOf(env);
  const batch = prepare(seen, shape);
  if (batch.truncated) {
    if (rows.truncate !== undefined) await rows.truncate(ctx);
    else if (!call.ignoreTruncate) throw stopped(call, env);
  }
  if (batch.keys.length === 0) return;
  // A delete-only consumer needs to know which keys are gone, not what the rows hold: the key
  // columns are all it reads.
  const got = await readKeys(call, env, shape, batch.keys, call.select, !wantsRows(rows));
  for (const wanted of batch.keys) {
    const row = got.found.get(wanted.id);
    if (row === undefined) continue;
    const handler = rows.upsert ?? (wanted.insert ? rows.insert : rows.update);
    if (handler !== undefined) await handler(row as never, ctx);
  }
  if (rows.delete !== undefined) {
    for (const wanted of got.gone) await rows.delete(wanted.key, ctx);
  }
}

/**
 * Runs the function form: `(changes, { read, tx })`.
 *
 * `read()` is lazy and is read once for the same options. A handler that never calls it pays
 * nothing.
 */
async function runFunction(
  call: NamedCall,
  env: Env,
  fn: FeedFn,
  seen: readonly FeedChange[],
): Promise<void> {
  const shape = shapeOf(env);
  const batch = prepare(seen, shape);
  let whole: Promise<unknown> | undefined;
  const load = async (select: readonly string[] | undefined): Promise<unknown> => {
    const got = await readKeys(call, env, shape, batch.keys, select);
    return {
      rows: batch.keys.flatMap((wanted) => {
        const row = got.found.get(wanted.id);
        return row === undefined ? [] : [row];
      }),
      gone: got.gone.map((wanted) => wanted.key),
      truncated: batch.truncated,
    };
  };
  const read = (options?: unknown): Promise<unknown> => {
    const select = (options as { readonly select?: unknown } | null | undefined)?.select;
    if (select === undefined) {
      whole ??= load(call.select);
      return whole;
    }
    if (!Array.isArray(select)) {
      return Promise.reject(
        invalid("read() takes { select }.", "Pass read({ select: [...] }) or no argument."),
      );
    }
    return load(select as readonly string[]);
  };
  await fn(seen, env.client === undefined ? { read } : { read, tx: env.client });
}

/**
 * The scan behind `From.snapshot`: the table in primary-key pages, each page delivered as inserts.
 *
 * A page is only keys. Delivery then reads the rows like any batch, so `where`, `select`, and the
 * handler choice are the same as for a change. A row deleted between the two reads is a `delete`.
 *
 * @param call - The parsed subscription
 * @param env - The session, the table, and the transaction client when there is one
 * @param stop - True once the subscription stopped; the scan then ends without delivering
 * @returns False when it ended on `stop`
 */
export async function scanSnapshot(
  call: NamedCall,
  env: Env,
  stop: () => boolean,
): Promise<boolean> {
  const op = scanOp(call);
  if (op === undefined) return true;
  const shape = shapeOf(env);
  const read = readerFor(env);
  const order = Object.fromEntries(shape.seek.map((field) => [field, "asc"] as const));
  let after: Key | undefined;
  for (;;) {
    if (stop()) return false;
    const rows = (await read({
      where: after === undefined ? call.where : withWhere(call.where, past(shape.seek, after)),
      select: shape.fields,
      orderBy: order,
      limit: SCAN_PAGE,
    })) as readonly Row[];
    if (rows.length === 0) return true;
    const keys = rows.map((row) => keyOf(shape.fields, row));
    await deliverBatch(
      call,
      env,
      keys.map((key) => ({ op, key })),
    );
    after = keys[keys.length - 1];
    if (rows.length < SCAN_PAGE) return true;
  }
}

/** The op a snapshot row is delivered as, or `undefined` when no handler takes a row. */
function scanOp(call: NamedCall): "insert" | "update" | undefined {
  if (call.rows !== undefined && !wantsRows(call.rows)) return undefined;
  if (call.ops.has("insert")) return "insert";
  return call.ops.has("update") ? "update" : undefined;
}

function prepare(seen: readonly FeedChange[], shape: Shape): Prepared {
  let cut = -1;
  for (let index = seen.length - 1; index >= 0; index -= 1) {
    if (seen[index]?.op === "truncate") {
      cut = index;
      break;
    }
  }
  const keys = new Map<string, Wanted>();
  for (let index = cut + 1; index < seen.length; index += 1) {
    const change = seen[index];
    if (change === undefined || change.op === "truncate") continue;
    const id = idOf(shape, change.key);
    const found = keys.get(id);
    if (found === undefined) keys.set(id, { key: change.key, id, insert: change.op === "insert" });
    else if (change.op === "insert") found.insert = true;
  }
  return { truncated: cut >= 0, keys: [...keys.values()] };
}

/**
 * The key as one string, the same for a key from the feed and for a row. Field order is the schema's.
 *
 * A time field is text with microseconds on both sides by default, and the text is compared as it
 * is, once the fraction is six digits. A column read as a `Date` has milliseconds only, so `millis`
 * cuts the key to milliseconds for the second try.
 */
function idOf(shape: Shape, key: Key, millis = false): string {
  return shape.fields
    .map((field) => canon(key[field], shape.times.has(field), millis))
    .join("\u001f");
}

function canon(value: unknown, time: boolean, millis: boolean): string {
  if (!time) return String(value);
  const text = value instanceof Date ? value.toISOString() : String(value);
  const parts = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d(?::?\d\d)?)?$/.exec(
    text,
  );
  if (parts === null) return text;
  // The feed trims trailing zeros of a `timestamp` and `find` pads to six digits: both become six.
  const fraction = (parts[3] ?? "").padEnd(6, "0").slice(0, 6);
  const kept = millis ? `${fraction.slice(0, 3)}000` : fraction;
  return `${parts[1] ?? ""}T${parts[2] ?? ""}.${kept}${parts[4] ?? ""}`;
}

type Got = {
  /** The rows that exist now, by the id of their key. */
  readonly found: ReadonlyMap<string, Row>;
  /** The wanted keys with no row, in the order they were asked for. */
  readonly gone: readonly Wanted[];
};

/**
 * Reads the rows for `keys` in chunks and splits them into found and gone.
 *
 * `select` is a list of field names or `undefined` for every field. The key fields are added to
 * it when it leaves them out, so a row can be matched to its key, and they are taken off the row
 * the handler gets. `keysOnly` reads the key columns and nothing else.
 */
async function readKeys(
  call: NamedCall,
  env: Env,
  shape: Shape,
  keys: readonly Wanted[],
  select: readonly string[] | undefined,
  keysOnly = false,
): Promise<Got> {
  const found = new Map<string, Row>();
  if (keys.length === 0) return { found, gone: [] };
  const read = readerFor(env);
  const list = keysOnly ? [] : select;
  const asked = list === undefined ? undefined : [...new Set([...list, ...shape.fields])];
  const added = list === undefined ? [] : shape.fields.filter((field) => !list.includes(field));
  const size = Math.min(CHUNK, shape.max);
  for (let from = 0; from < keys.length; from += size) {
    const chunk = keys.slice(from, from + size);
    const rows = (await read({
      where: withWhere(
        call.where,
        tag(
          "or",
          chunk.map((wanted) => keyOf(shape.seek, wanted.key)),
        ),
      ),
      ...(asked === undefined ? {} : { select: asked }),
      limit: chunk.length,
    })) as readonly Row[];
    for (const row of rows) {
      const own = { ...row };
      for (const field of added) delete own[field];
      found.set(idOf(shape, row), own);
    }
  }
  // A key meets its row exactly, or by milliseconds when the column is read as a `Date`.
  const matched = new Map<string, Row>();
  for (const wanted of keys) {
    const row =
      found.get(idOf(shape, wanted.key)) ??
      (shape.times.size > 0 ? found.get(idOf(shape, wanted.key, true)) : undefined);
    if (row !== undefined) matched.set(wanted.id, row);
  }
  return { found: matched, gone: keys.filter((wanted) => !matched.has(wanted.id)) };
}

function wantsRows(rows: RowHandlers): boolean {
  return rows.insert !== undefined || rows.update !== undefined || rows.upsert !== undefined;
}

function shapeOf(env: Env): Shape {
  const model = env.session.schema.model[env.table];
  const times = new Set<string>();
  for (const column of model?.columns ?? []) {
    if (/^(timestamp|date$)/.test(column.dataType)) times.add(column.field);
  }
  const scope = env.session.scope;
  const tenant = scope === undefined || "unscoped" in scope ? [] : (model?.watch?.tenant ?? []);
  const fields = model?.primary ?? [];
  return {
    fields,
    seek: fields.filter((field) => !tenant.includes(field)),
    times,
    max: env.session.l?.max ?? CHUNK,
  };
}

function keyOf(fields: readonly string[], row: Row): Key {
  const key: Record<string, unknown> = {};
  for (const field of fields) key[field] = row[field];
  return key;
}

/** The rows after `key` in primary-key order: `a > a0 or (a = a0 and b > b0) or ...`. */
function past(fields: readonly string[], key: Key): unknown {
  return tag(
    "or",
    fields.map((field, at) => {
      const branch: Record<string, unknown> = {};
      for (const head of fields.slice(0, at)) branch[head] = key[head];
      branch[field] = tag("gt", key[field]);
      return branch;
    }),
  );
}

function withWhere(where: unknown, extra: unknown): unknown {
  return where === undefined ? extra : tag("and", [where, extra]);
}

/** One typed `find`. In `transaction: true` mode it goes through the transaction's client. */
function readerFor(env: Env): (query: object) => Promise<unknown> {
  const client = env.client;
  if (client === undefined) return (query) => runRead(env.session, env.table, query);
  const api = (client as Record<string, { find(query: object): Promise<unknown> }>)[env.table];
  if (api === undefined) {
    throw invalid(
      `watch cannot find ${env.table} on the handler transaction.`,
      "Use a table of this schema.",
    );
  }
  return (query) => api.find(query);
}

function stopped(call: NamedCall, env: Env): OkmError {
  const error = invalid(
    `watch ${env.table}/${call.name} saw a truncate and has no truncate handler.`,
    "Add a truncate handler, or pass truncate: false to ignore a truncate.",
  );
  // A truncate cannot be skipped by trying again: the subscription ends, and the cursor stays put.
  env.end(error);
  return error;
}

function invalid(message: string, fix: string): OkmError {
  return new OkmError("OKM1120", message, {
    kind: "invalid",
    fix: { summary: fix },
  });
}
