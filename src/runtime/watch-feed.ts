/**
 * Durable change feed for a named `watch(name, ...)`.
 *
 * The active consumer holds a session advisory lock on a reserved connection.
 * A standby with the same name waits and takes the lock when the holder
 * leaves. The read is the truth: only rows with `xid` below the snapshot
 * horizon are delivered, in `(xid, seq)` order. The cursor is that pair, and the
 * first pass writes it even when it reads nothing. `transaction: true` runs the handler and the
 * cursor update in one transaction. A transaction-pooler URL, or a listen
 * connection that heard nothing, refuses that form: a session lock is lost
 * when the pooler resets the connection. The feed itself then uses a
 * transaction-scoped lock for the batch.
 */

import type {
  DriverConnection,
  DriverPool,
  ExecuteResult,
  WireValue,
} from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { poolerUrlSignal } from "../dialects/pg/pooler-url.js";
import { qualifiedIdent, quoteLiteral } from "../dialects/pg/quote.js";
import { parseKeep } from "../dialects/pg/watch-keep.js";
import type { Session } from "./client.js";
import type { FeedChange, FeedResync } from "./types.js";
import { deliverBatch, scanSnapshot, type Env, type NamedCall } from "./watch-rows.js";

const PAGE = 1_000;
const MAX_PAGES = 20;

type Pool = Pick<DriverPool, "execute">;

/** One feed pass. `owner` is the subscription token `stop` releases. */
export type FeedDelivery = {
  readonly session: Session;
  readonly table: string;
  readonly call: NamedCall;
  readonly owner: object;
  readonly token: string | undefined;
  readonly stopped: () => boolean;
  /** The push hub, for its self-test. Absent when the table does not push. */
  readonly hub:
    | {
        readonly connecting?: Promise<{ readonly silent?: boolean }> | undefined;
        readonly proof?: { readonly silent?: boolean } | undefined;
      }
    | undefined;
  /** Ends the subscription: `run()` rejects with `reason`. */
  readonly end: (reason: OkmError) => void;
};

type Lease = {
  readonly owner: object;
  readonly conn: DriverConnection;
};

const leases = new Map<string, Lease>();
const poolIds = new WeakMap<object, number>();
let nextPoolId = 1;

/**
 * Delivers one feed pass, or returns when another process holds the name.
 *
 * @param input - Subscription, handler, and scope token
 */
export async function deliverFeed(input: FeedDelivery): Promise<void> {
  const model = input.session.schema.model[input.table];
  const declared = model?.watch?.feed?.keep;
  if (declared === undefined) {
    throw new OkmError("OKM1121", `Table ${input.table} has no watch feed.`, {
      kind: "invalid",
    });
  }
  const keep = parseKeep(declared);
  if (keep === undefined) {
    throw new OkmError(
      "OKM1121",
      `Table ${input.table} watch.feed.keep must be a duration, for example "7d".`,
      { kind: "invalid" },
    );
  }
  const keepMs = keep.ms;
  const rel = model?.sql ?? input.table;
  const url = input.session.targetUrl ?? input.session.listenUrl;
  const pooled = url !== undefined ? poolerUrlSignal(url) : undefined;
  if (input.call.transactional) {
    const proof = await (input.hub?.connecting ?? input.hub?.proof);
    const why =
      pooled?.detail ?? (proof?.silent === true ? "the push self-test heard nothing" : "");
    if (why.length > 0) {
      throw new OkmError(
        "OKM1936",
        `watch feed cannot run its handler transaction on a transaction pooler (${why}). Use a direct or session connection.`,
        { kind: "unavailable" },
      );
    }
  }
  if (pooled !== undefined) {
    await pooledPass(input, rel, keepMs);
    return;
  }
  // A lease plus the feed's own reads need two connections. PGlite and `max: 1`
  // report size 1 (`stats().size` is the configured max on a pooled driver).
  // decision:one-spelling-per-idea-and-no-silent-form
  const room = input.session.pool.stats().size;
  if (room < 2) {
    const error = new OkmError(
      "OKM1120",
      `A named watch holds one connection for its lease and reads on another. This pool has ${String(room)}.`,
      {
        fix: {
          summary:
            "Use a pool whose max is at least 2. PGlite has one connection, so a named watch cannot run on it.",
        },
      },
    );
    input.end(error);
    throw error;
  }
  const held = await holdLease(input, rel);
  if (!held || input.stopped()) return;
  if (input.call.transactional) {
    const { tx } = await import("./transaction.js");
    await tx(input.session, [
      async (client: object) => {
        await pass(connectionPool(client, input.table), input, rel, keepMs, client);
      },
    ]);
    return;
  }
  await pass(input.session.pool, input, rel, keepMs, undefined);
}

/**
 * Drops the session lock when `owner` still holds it.
 *
 * @param session - Client session
 * @param table - Table name
 * @param name - Consumer name
 * @param owner - Subscription token passed to {@link deliverFeed}
 */
export async function releaseFeed(
  session: Session,
  table: string,
  name: string,
  owner: object,
): Promise<void> {
  const rel = session.schema.model[table]?.sql ?? table;
  const key = leaseKey(session.pool, rel, name);
  const slot = leases.get(key);
  if (slot === undefined || slot.owner !== owner) return;
  leases.delete(key);
  await slot.conn.release().catch(() => undefined);
}

/**
 * Doctor lines for feed lag, the snapshot horizon, and a cursor behind retention.
 *
 * Empty when `okm_changes` is absent. The host and the query text are not included.
 *
 * @param pool - A pool that can read `pg_stat_activity`
 * @param namespace - Schema of the feed tables, the catalog namespace
 * @returns Lines, each ending in a newline
 */
export async function feedDoctorText(pool: Pool, namespace = "public"): Promise<string> {
  const feed = feedOf(namespace);
  const exists = await pool.execute(`select to_regclass(${quoteLiteral(feed.changes)})::text`, [], {
    replay: true,
  });
  const name = cell(exists, 0);
  if (name === undefined || name.length === 0) return "";
  const consumers = await pool.execute(
    `select c.rel, c.name, c.xid::text, c.seq::text,
       coalesce(h.xid, c.xid)::text, coalesce(h.seq, c.seq)::text,
       coalesce(extract(epoch from (clock_timestamp() - u.at)), 0)::text
     from ${feed.cursors} c
     left join lateral (
       select ch.xid, ch.seq from ${feed.changes} ch
       where ch.rel = c.rel and ch.xid < pg_snapshot_xmin(pg_current_snapshot())
       order by ch.xid desc, ch.seq desc
       limit 1
     ) h on true
     left join lateral (
       select min(ch.at) as at from ${feed.changes} ch
       where ch.rel = c.rel
         and (ch.xid, ch.seq) > (c.xid, c.seq)
         and ch.xid < pg_snapshot_xmin(pg_current_snapshot())
     ) u on true
     order by c.rel, c.name`,
    [],
  );
  const behind = await pool.execute(
    `select c.rel, c.name, c.xid::text, c.seq::text, f.xid::text, f.seq::text
     from ${feed.cursors} c
     join ${feed.floor} f on f.rel = c.rel
     where (c.xid, c.seq) < (f.xid, f.seq)
     order by c.rel, c.name`,
    [],
  );
  const horizon = await pool.execute(
    `select pid::text, state, extract(epoch from (clock_timestamp() - xact_start))::text,
       backend_xid::text
     from pg_stat_activity
     where backend_xid is not null and pid <> pg_backend_pid()
     order by xact_start
     limit 1`,
    [],
  );
  const lines: string[] = [];
  if (consumers.rows.length === 0) lines.push("feed: no consumers.");
  const late = new Set(behind.rows.map((row) => `${text(row[0])}/${text(row[1])}`));
  for (const row of consumers.rows) {
    const label = `${text(row[0])}/${text(row[1])}`;
    if (late.has(label)) continue;
    lines.push(
      `feed ${label}: cursor ${pair(row[2], row[3])}, head ${pair(row[4], row[5])}, lag ${seconds(row[6])}.`,
    );
  }
  for (const row of behind.rows) {
    lines.push(
      `feed ${text(row[0])}/${text(row[1])}: cursor ${pair(row[2], row[3])} is behind the retention floor ${pair(row[4], row[5])}.`,
    );
  }
  const open = horizon.rows[0];
  lines.push(
    open === undefined
      ? "feed horizon: no open transaction holds the snapshot."
      : `feed horizon: oldest open transaction is pid ${text(open[0])} xid ${text(open[3])} (${text(open[1])}, ${seconds(open[2])}).`,
  );
  return `${lines.join("\n")}\n`;
}

async function pooledPass(input: FeedDelivery, rel: string, keepMs: number): Promise<void> {
  const conn = await checkout(input.session.pool);
  let open = false;
  try {
    await conn.execute("begin", []);
    open = true;
    const got = await conn.execute("select pg_try_advisory_xact_lock(hashtextextended($1, 0))", [
      lockToken(rel, input.call.name),
    ]);
    if (!locked(cell(got, 0))) {
      await conn.execute("rollback", []);
      open = false;
      return;
    }
    await pass(conn, input, rel, keepMs, undefined);
    await conn.execute("commit", []);
    open = false;
  } catch (error) {
    if (open) await conn.execute("rollback", []).catch(() => undefined);
    throw error;
  } finally {
    await releaseQuiet(conn);
  }
}

async function holdLease(input: FeedDelivery, rel: string): Promise<boolean> {
  const key = leaseKey(input.session.pool, rel, input.call.name);
  const existing = leases.get(key);
  if (existing !== undefined) {
    if (existing.owner !== input.owner) return false;
    try {
      await existing.conn.execute("select 1", []);
      return true;
    } catch {
      leases.delete(key);
      await releaseQuiet(existing.conn);
    }
  }
  const conn = await checkout(input.session.pool);
  try {
    const got = await conn.execute("select pg_try_advisory_lock(hashtextextended($1, 0))", [
      lockToken(rel, input.call.name),
    ]);
    if (!locked(cell(got, 0))) {
      await releaseQuiet(conn);
      return false;
    }
    leases.set(key, { owner: input.owner, conn });
    return true;
  } catch (error) {
    await releaseQuiet(conn);
    throw error;
  }
}

async function checkout(pool: DriverPool): Promise<DriverConnection> {
  const conn = await pool.reserve?.();
  if (conn === undefined) {
    throw new OkmError("OKM1111", "watch feed needs a pool that can reserve a connection.", {
      kind: "unavailable",
    });
  }
  return conn;
}

async function releaseQuiet(conn: DriverConnection): Promise<void> {
  try {
    await conn.release();
  } catch {
    // The connection is already finished. The lock leaves with it.
  }
}

type Mark = { readonly xid: string; readonly seq: string };

const ZERO: Mark = { xid: "0", seq: "0" };

/** The feed tables, schema-qualified, so a read never depends on the session `search_path`. */
type Feed = { readonly changes: string; readonly cursors: string; readonly floor: string };

const feeds = new Map<string, Feed>();

/**
 * The feed table names in one schema.
 *
 * The feed tables live in the catalog namespace, with the tables that opt in.
 * Built once per schema and kept.
 */
function feedOf(namespace: string): Feed {
  let feed = feeds.get(namespace);
  if (feed === undefined) {
    feed = {
      changes: qualifiedIdent(namespace, "okm_changes"),
      cursors: qualifiedIdent(namespace, "okm_cursors"),
      floor: qualifiedIdent(namespace, "okm_feed_floor"),
    };
    feeds.set(namespace, feed);
  }
  return feed;
}

type Stored = FeedChange & Mark;

async function pass(
  pool: Pool,
  input: FeedDelivery,
  rel: string,
  keepMs: number,
  txClient: object | undefined,
): Promise<void> {
  if (input.stopped()) return;
  const env: Env = {
    session: input.session,
    table: input.table,
    client: txClient,
    end: input.end,
  };
  const name = input.call.name;
  const feed = feedOf(input.session.schema.model[input.table]?.ns ?? "public");
  let cursor = await readCursor(pool, feed, rel, name);
  if (cursor === undefined) {
    // The first pass writes the cursor even when there is nothing to read, so a change committed
    // between this pass and the next is delivered and not lost to a later "now".
    const start = await firstMark(pool, feed, rel, input.call.from);
    if (input.call.from === "snapshot" && !(await scanSnapshot(input.call, env, input.stopped))) {
      return;
    }
    await advance(pool, feed, rel, name, start);
    cursor = start;
  }
  const floor = await readFloor(pool, feed, rel);
  if (floor !== undefined && later(floor, cursor)) {
    const visible = await readHead(pool, feed, rel);
    const head = later(visible, floor) ? visible : floor;
    const info: FeedResync = {
      table: input.table,
      feed: name,
      cursor: cursor.seq,
      floor: floor.seq,
    };
    if (input.call.onResync === undefined) {
      const error = new OkmError(
        "OKM1935",
        `watch feed ${input.table}/${name} cursor ${cursor.seq} is behind the oldest retained change ${floor.seq}.`,
        {
          kind: "invalid",
          fix: {
            summary:
              "Pass onResync to rebuild from the table, onResync: Resync.restart to continue from the retained floor, or raise keep.",
          },
        },
      );
      // A cursor behind retention cannot recover by trying again: the subscription ends here.
      input.end(error);
      throw error;
    }
    const again = input.call.onResync;
    if (typeof again === "function") await Promise.resolve(again(info));
    await advance(pool, feed, rel, name, head);
    cursor = head;
  }
  const changes = await readAll(
    pool,
    feed,
    rel,
    cursor,
    input.token,
    input.stopped,
    exactColumns(input.session, input.table),
  );
  if (changes.length > 0) {
    await deliverBatch(input.call, env, changes.map(publish));
    const last = changes[changes.length - 1];
    if (last !== undefined) await advance(pool, feed, rel, name, last);
  }
  if (!input.stopped()) await prune(pool, feed, rel, keepMs);
}

/**
 * Where a consumer with no cursor starts.
 *
 * `start` is the oldest retained change, so what retention already dropped is not a resync for a
 * consumer that never held it. `now` and `snapshot` are the oldest transaction still open: every
 * transaction below it has finished, and every one at or above it is read later. The floor wins
 * when it is ahead, because a change that old is not "after now".
 */
async function firstMark(
  pool: Pool,
  feed: Feed,
  rel: string,
  from: NamedCall["from"],
): Promise<Mark> {
  const floor = await readFloor(pool, feed, rel);
  if (from === "start") return floor ?? ZERO;
  const result = await pool.execute("select pg_snapshot_xmin(pg_current_snapshot())::text", []);
  const mark: Mark = { xid: text(result.rows[0]?.[0]), seq: "0" };
  return floor !== undefined && later(floor, mark) ? floor : mark;
}

async function readCursor(
  pool: Pool,
  feed: Feed,
  rel: string,
  name: string,
): Promise<Mark | undefined> {
  const result = await pool.execute(
    `select xid::text, seq::text from ${feed.cursors} where rel = $1 and name = $2`,
    [rel, name],
  );
  const row = result.rows[0];
  const xid = text(row?.[0]);
  const seq = text(row?.[1]);
  if (xid.length === 0 || seq.length === 0) return undefined;
  return { xid, seq };
}

/**
 * The highest pruned pair.
 *
 * A hole in `seq` is not a gap. A change that is still open can sit between
 * two visible sequences and arrive later with a higher xid. Only a floor
 * ahead of the cursor means retention dropped a row the cursor still needs.
 */
async function readFloor(pool: Pool, feed: Feed, rel: string): Promise<Mark | undefined> {
  const result = await pool.execute(
    `select xid::text, seq::text from ${feed.floor} where rel = $1`,
    [rel],
  );
  const row = result.rows[0];
  const xid = text(row?.[0]);
  const seq = text(row?.[1]);
  if (xid.length === 0 || seq.length === 0) return undefined;
  return { xid, seq };
}

async function readHead(pool: Pool, feed: Feed, rel: string): Promise<Mark> {
  const result = await pool.execute(
    `select xid::text, seq::text from ${feed.changes}
     where rel = $1 and xid < pg_snapshot_xmin(pg_current_snapshot())
     -- The casts are also named xid and seq. Qualify so the order is numeric.
     order by okm_changes.xid desc, okm_changes.seq desc
     limit 1`,
    [rel],
  );
  const row = result.rows[0];
  const xid = text(row?.[0]);
  const seq = text(row?.[1]);
  if (xid.length === 0 || seq.length === 0) return ZERO;
  return { xid, seq };
}

/** A key column JSON cannot carry exactly: `bigint` past 2^53 and `numeric`. */
type Exact = {
  readonly field: string;
  readonly decode: ((wire: string) => unknown) | undefined;
};

/**
 * The columns whose key is read as Postgres text and decoded the way `find` decodes them.
 *
 * `JSON.parse` rounds a `bigint` above 2^53 to the nearest double. The key is
 * stored exactly, so the read asks for its text with `->>` and applies the
 * column's own codec (`as: "string"`, `"number"`, or `"bigint"`).
 */
function exactColumns(session: Session, table: string): Exact[] {
  const columns = session.schema.model[table]?.columns ?? [];
  return columns
    .filter((column) => /^(bigint|numeric|decimal)\b/.test(column.dataType))
    .map((column) => ({ field: column.field, decode: column.decode }));
}

async function readAll(
  pool: Pool,
  feed: Feed,
  rel: string,
  cursor: Mark,
  token: string | undefined,
  stopped: () => boolean,
  exact: readonly Exact[],
): Promise<Stored[]> {
  const rows: Stored[] = [];
  let after = cursor;
  const extra = exact.map((_, at) => `, key ->> $${String(5 + at)}::text`).join("");
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (stopped()) return rows;
    const result = await pool.execute(
      `select xid::text, seq::text, op, key::text, tenant${extra}
       from ${feed.changes}
       where rel = $1 and (xid, seq) > ($2::xid8, $3::bigint)
         and xid < pg_snapshot_xmin(pg_current_snapshot())
         and ($4::text is null or tenant is null or tenant = $4)
       -- The casts are also named xid and seq. Qualify so the order is numeric.
       order by okm_changes.xid, okm_changes.seq
       limit ${String(PAGE)}`,
      [rel, after.xid, after.seq, token ?? null, ...exact.map((column) => column.field)],
    );
    if (result.rows.length === 0) break;
    for (const row of result.rows) {
      const op = readOp(row[2]);
      const xid = text(row[0]);
      const seq = text(row[1]);
      if (op === undefined || xid.length === 0 || seq.length === 0) continue;
      const tenant = text(row[4]);
      const stored: Stored = {
        xid,
        seq,
        op,
        key: readKey(row[3], exact, row),
        ...(tenant.length > 0 ? { tenant } : {}),
      };
      rows.push(stored);
      after = stored;
    }
    if (result.rows.length < PAGE) break;
  }
  return rows;
}

async function advance(
  pool: Pool,
  feed: Feed,
  rel: string,
  name: string,
  mark: Mark,
): Promise<void> {
  await pool.execute(
    `insert into ${feed.cursors} (rel, name, xid, seq)
     values ($1, $2, $3::xid8, $4::bigint)
     on conflict (rel, name) do update
     set xid = excluded.xid, seq = excluded.seq
     where (okm_cursors.xid, okm_cursors.seq) < (excluded.xid, excluded.seq)`,
    [rel, name, mark.xid, mark.seq],
  );
}

async function prune(pool: Pool, feed: Feed, rel: string, keepMs: number): Promise<void> {
  await pool.execute(
    `with doomed as (
       delete from ${feed.changes}
       where rel = $1
         and at < clock_timestamp() - ($2::double precision * interval '1 millisecond')
       returning xid, seq
     ), top as (
       select xid, seq from doomed order by xid desc, seq desc limit 1
     )
     insert into ${feed.floor} (rel, xid, seq)
     select $1, xid, seq from top
     on conflict (rel) do update
     set xid = excluded.xid, seq = excluded.seq
     where (okm_feed_floor.xid, okm_feed_floor.seq) < (excluded.xid, excluded.seq)`,
    [rel, String(keepMs)],
  );
}

function publish(row: Stored): FeedChange {
  return {
    op: row.op,
    key: row.key,
    ...(row.tenant !== undefined ? { tenant: row.tenant } : {}),
  };
}

function connectionPool(client: object, table: string): Pool {
  const api = (client as Record<string, unknown>)[table];
  if (typeof api !== "object" || api === null) {
    throw new OkmError("OKM1121", `watch feed cannot find ${table} on the handler transaction.`, {
      kind: "invalid",
    });
  }
  const lane = (api as Record<symbol, unknown>)[Symbol.for("okm.lane")];
  if (!Array.isArray(lane)) {
    throw new OkmError("OKM1121", "watch feed cannot use the handler transaction.", {
      kind: "invalid",
    });
  }
  const session = lane[0] as { readonly pool?: Pool } | undefined;
  if (session?.pool === undefined) {
    throw new OkmError("OKM1121", "watch feed cannot use the handler transaction.", {
      kind: "invalid",
    });
  }
  return session.pool;
}

function leaseKey(pool: object, rel: string, name: string): string {
  const found = poolIds.get(pool);
  const id = found ?? nextPoolId;
  if (found === undefined) {
    nextPoolId += 1;
    poolIds.set(pool, id);
  }
  return `${String(id)}\u0000${rel}\u0000${name}`;
}

function lockToken(rel: string, name: string): string {
  // Postgres text rejects a NUL byte. Unit separator stays out of an identifier.
  return `okm-feed\u001f${rel}\u001f${name}`;
}

function cell(result: ExecuteResult, index: number): string | undefined {
  const value = result.rows[0]?.[index];
  if (value === null || value === undefined) return undefined;
  return String(value);
}

function text(value: WireValue | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function locked(value: string | undefined): boolean {
  return value === "true" || value === "t" || value === "1";
}

function readOp(value: WireValue | undefined): FeedChange["op"] | undefined {
  if (value === "insert" || value === "update" || value === "delete" || value === "truncate") {
    return value;
  }
  return undefined;
}

function readKey(
  value: WireValue | undefined,
  exact: readonly Exact[],
  row: readonly WireValue[],
): Readonly<Record<string, unknown>> {
  if (typeof value !== "string" || value.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const key = parsed as Record<string, unknown>;
      exact.forEach((column, at) => {
        const wire = row[5 + at];
        if (wire === null || wire === undefined) return;
        key[column.field] =
          column.decode === undefined ? String(wire) : column.decode(String(wire));
      });
      return key;
    }
  } catch {
    return {};
  }
  return {};
}

function later(left: Mark, right: Mark): boolean {
  if (left.xid === right.xid) return BigInt(left.seq) > BigInt(right.seq);
  return BigInt(left.xid) > BigInt(right.xid);
}

function pair(xid: WireValue | undefined, seq: WireValue | undefined): string {
  return `${text(xid)}/${text(seq)}`;
}

function seconds(value: WireValue | undefined): string {
  const n = typeof value === "number" ? value : Number(text(value));
  if (!Number.isFinite(n) || n < 0) return "0s";
  return `${String(Math.floor(n))}s`;
}
