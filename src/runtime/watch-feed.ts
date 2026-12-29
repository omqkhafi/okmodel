/**
 * Durable change feed for a named `watch(name, ...)`.
 *
 * The active consumer holds a row in `okm_feed_leases` (decision:feed-lease-is-a-fenced-row).
 * A pass checks or takes it in one statement on the server clock, and reads the cursor with it.
 * The row is written only to take it, or to renew it with two thirds or less of its time left
 * (decision:a-pass-writes-the-lease-row-only-near-expiry).
 * The cursor moves only while the row still names this holder and epoch. No connection is held,
 * so one path serves every driver, pool size, and pooler. The read is the truth: only rows with
 * `xid` below the snapshot horizon are delivered, in `(xid, seq)` order. The cursor is that pair,
 * and the first pass writes it even when it reads nothing. `transaction: true` runs the handler
 * and the fenced cursor update in one transaction.
 */

import type { DriverPool, ExecuteResult, WireValue } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { qualifiedIdent, quoteLiteral } from "../dialects/pg/quote.js";
import { parseKeep } from "../dialects/pg/watch-keep.js";
import { markRel, pathLinks } from "../dialects/pg/watch-path.js";
import type { Session } from "./client.js";
import { ownPool } from "./tx.js";
import type { FeedChange, FeedResync } from "./types.js";
import {
  deliverBatch,
  scanSnapshot,
  tenantDecoder,
  type Env,
  type NamedCall,
} from "./watch-rows.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let transactionModule: Promise<typeof import("./transaction.js")> | undefined;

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
  /** Whether a function of the caller has run in this pass. */
  readonly ran: () => boolean;
  /** Ends the subscription: `run()` rejects with `reason`. */
  readonly end: (reason: OkmError) => void;
  /** Nothing announced this pass: it writes nothing when there is nothing to deliver. */
  readonly floor: boolean;
};

/**
 * How long a lease lasts without a renewal, in milliseconds. Not an option.
 *
 * A pass renews it at a third of this, so a crashed holder is replaced after 15 s and a live one
 * keeps its name through a long handler. Mutable only so a test can lower it.
 */
export const feedLease = { ttlMs: 15_000 };

/** The lease this process holds on one name of one pool. */
type Lease = {
  readonly owner: object;
  readonly holder: string;
  /** A pass is running: a release waits for it to finish. */
  running: boolean;
  /** `stop()` came during the pass. The pass deletes the row when it ends. */
  released: boolean;
  /**
   * When this process last wrote `until`, on its own monotonic clock. A hint that picks the
   * statement a pass starts with; the server's `until` is what is checked.
   */
  written: number;
};

/** What one pass holds: the lease row as this pass took it. */
type Held = {
  readonly rel: string;
  readonly name: string;
  readonly holder: string;
  readonly epoch: string;
  readonly lease: Lease;
  /** A renewal found the row taken. */
  lost: boolean;
};

const leases = new Map<string, Lease>();
const poolIds = new WeakMap<object, number>();
let nextPoolId = 1;

/**
 * Delivers one feed pass, or returns when another process holds the name.
 *
 * A pass that cannot start, and would not on the next try either, ends the subscription before
 * the error leaves here: a refusal of the library, or a missing right on a feed table, with no
 * function of the caller run yet. Anything else is tried again at the next wake.
 *
 * @param input - Subscription, handler, and scope token
 * @returns False when this pass did not hold the name to the end, so the WAL gate must not
 *   skip the next one: a standby has to keep asking for the name
 */
export async function deliverFeed(input: FeedDelivery): Promise<boolean> {
  try {
    return await feedPass(input);
  } catch (error) {
    const reason = input.ran() ? undefined : refusalOf(error, input);
    if (reason === undefined) throw error;
    input.end(reason);
    throw reason;
  }
}

/**
 * The reason a pass that failed like this never starts, or `undefined` when a later one may.
 *
 * A library code is a refusal unless its category says it is passing: a lost connection, a
 * timeout, or a lost reply. A database error that is not mapped yet is one of the feed's own
 * statements, and only a missing right on a feed table ends it.
 */
function refusalOf(error: unknown, input: FeedDelivery): OkmError | undefined {
  if (error instanceof OkmError) {
    const passing = error.category === "transient" || error.kind === "outcome_unknown";
    return error.code.startsWith("OKM") && !passing ? error : undefined;
  }
  const driver = error as { readonly sqlstate?: unknown; readonly message?: unknown } | null;
  if (driver?.sqlstate !== "42501") return undefined;
  const table = /\bokm_(changes|cursors|feed_floor|feed_leases)\b/.exec(
    String(driver.message),
  )?.[0];
  if (table === undefined) return undefined;
  return new OkmError(
    "forbidden",
    `watch feed ${input.table}/${input.call.name} cannot start: the connected role lacks a right on ${table}.`,
    {
      kind: "forbidden",
      table,
      sqlstate: "42501",
      cause: error,
      fix: { summary: `Run okm roles apply, which grants the app role its rights on ${table}.` },
    },
  );
}

async function feedPass(input: FeedDelivery): Promise<boolean> {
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
  const rel = model?.sql ?? input.table;
  const name = input.call.name;
  const feed = feedOf(model?.ns ?? "public");
  const key = leaseKey(input.session.pool, rel, name);
  // Two subscriptions of one name on one pool: the second is a standby with no statement.
  const slot = leases.get(key);
  if (slot !== undefined && slot.owner !== input.owner) return false;
  // Every statement of the pass on the feed's tables goes through this pool.
  const pool = ownPool(input.session.pool, [], input.table);
  // A lease write moves the WAL, and every other floor run on the database would see it.
  if (input.floor && !(await pending(pool, feed, rel, name, input.token))) return true;
  const holder = slot?.holder ?? crypto.randomUUID();
  const lease = slot ?? {
    owner: input.owner,
    holder,
    running: false,
    released: false,
    written: Number.NEGATIVE_INFINITY,
  };
  lease.running = true;
  let held: Held | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const taken = await takeLease(pool, feed, rel, name, lease);
    if (taken === undefined) return false;
    held = { rel, name, holder, epoch: taken.epoch, lease, lost: false };
    leases.set(key, lease);
    timer = renewWhileRunning(pool, feed, held);
    await pass(input, feed, held, taken.cursor, keep.ms);
    return !held.lost;
  } finally {
    clearInterval(timer);
    lease.running = false;
    // Not held (a standby, a failed statement, a lost lease) or released: the pool lets go.
    if (leases.get(key) === lease && (lease.released || held === undefined || held.lost)) {
      leases.delete(key);
      if (lease.released) await deleteLease(pool, feed, rel, name, holder);
    }
  }
}

/**
 * Deletes the lease row when `owner` still holds it, so a standby takes over at its next wake.
 *
 * During a pass (`stop()` from inside the handler) the pass deletes it after its cursor moved.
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
  const model = session.schema.model[table];
  const rel = model?.sql ?? table;
  const key = leaseKey(session.pool, rel, name);
  const slot = leases.get(key);
  if (slot === undefined || slot.owner !== owner) return;
  if (slot.running) {
    slot.released = true;
    return;
  }
  leases.delete(key);
  await deleteLease(
    ownPool(session.pool, [], table),
    feedOf(model?.ns ?? "public"),
    rel,
    name,
    slot.holder,
  );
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
  const leased = await leaseLines(pool, feed);
  const lines: string[] = [];
  if (consumers.rows.length === 0 && leased.size === 0) lines.push("feed: no consumers.");
  const late = new Set(behind.rows.map((row) => `${text(row[0])}/${text(row[1])}`));
  for (const row of consumers.rows) {
    const label = `${text(row[0])}/${text(row[1])}`;
    if (late.has(label)) continue;
    lines.push(
      `feed ${label}: cursor ${pair(row[2], row[3])}, head ${pair(row[4], row[5])}, lag ${seconds(row[6])}.`,
    );
  }
  for (const [label, line] of leased) lines.push(`feed ${label}: ${line}.`);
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

/** `rel/name` to its holder, expiry, and epoch. Empty before the lease table is migrated. */
async function leaseLines(pool: Pool, feed: Feed): Promise<Map<string, string>> {
  const lines = new Map<string, string>();
  const exists = await pool.execute(`select to_regclass(${quoteLiteral(feed.leases)})::text`, [], {
    replay: true,
  });
  if ((cell(exists, 0) ?? "").length === 0) return lines;
  const result = await pool.execute(
    `select rel, name, holder::text, epoch::text,
       extract(epoch from (until - clock_timestamp()))::text
     from ${feed.leases} order by rel, name`,
    [],
  );
  for (const row of result.rows) {
    const left = Number(text(row[4]));
    const expiry =
      left > 0 ? `expires in ${seconds(String(left))}` : `expired ${seconds(String(-left))} ago`;
    lines.set(
      `${text(row[0])}/${text(row[1])}`,
      `lease holder ${text(row[2]).slice(0, 8)}, ${expiry}, epoch ${text(row[3])}`,
    );
  }
  return lines;
}

/**
 * Whether a pass has something to do: no cursor yet, a change this consumer can read past it,
 * or a retention floor ahead of it. It reads and writes nothing.
 */
async function pending(
  pool: Pool,
  feed: Feed,
  rel: string,
  name: string,
  token: string | undefined,
): Promise<boolean> {
  const result = await pool.execute(
    `select 1 where not exists (
       select 1 from ${feed.cursors} c where c.rel = $1 and c.name = $2
         and not exists (
           select 1 from ${feed.changes} ch
           where ch.rel = c.rel and (ch.xid, ch.seq) > (c.xid, c.seq)
             and ch.xid < pg_snapshot_xmin(pg_current_snapshot())
             and ($3::text is null or ch.op = 'truncate' or ch.tenant = $3))
         and not exists (
           select 1 from ${feed.floor} f where f.rel = c.rel and (f.xid, f.seq) > (c.xid, c.seq)))`,
    [rel, name, token ?? null],
  );
  return result.rows.length > 0;
}

/**
 * Checks or takes the lease and reads the cursor, in one statement on the server clock.
 *
 * A holder that wrote the row less than a third of the lease ago only reads it: no write, so no
 * commit to flush. The read still asks the server for more than two thirds left, and a row that
 * does not have it, or is no longer this holder's, goes to the upsert. Taking, taking over, and
 * renewing near expiry are the upsert. The fenced advance stays what decides.
 *
 * @returns `undefined` when another live holder has the name
 */
async function takeLease(
  pool: Pool,
  feed: Feed,
  rel: string,
  name: string,
  lease: Lease,
): Promise<{ readonly epoch: string; readonly cursor: Mark | undefined } | undefined> {
  const ttl = feedLease.ttlMs;
  let row: readonly WireValue[] | undefined;
  if (performance.now() - lease.written < ttl / 3) {
    const fresh = await pool.execute(
      `select l.epoch::text, c.xid::text, c.seq::text
       from ${feed.leases} l left join ${feed.cursors} c on c.rel = l.rel and c.name = l.name
       where l.rel = $1 and l.name = $2 and l.holder = $3::uuid
         and l.until > clock_timestamp() + ($4::double precision * interval '1 millisecond')`,
      [rel, name, lease.holder, String((ttl * 2) / 3)],
    );
    row = fresh.rows[0];
  }
  if (row === undefined) {
    const at = performance.now();
    const result = await pool.execute(
      `with lease as (
         insert into ${feed.leases} as l (rel, name, holder, until)
         values ($1, $2, $3::uuid, clock_timestamp() + ($4::double precision * interval '1 millisecond'))
         on conflict (rel, name) do update
         set holder = excluded.holder, until = excluded.until,
           epoch = l.epoch + (l.holder <> excluded.holder)::int
         where l.holder = excluded.holder or l.until < clock_timestamp()
         returning epoch
       )
       select lease.epoch::text, c.xid::text, c.seq::text
       from lease left join ${feed.cursors} c on c.rel = $1 and c.name = $2`,
      [rel, name, lease.holder, String(ttl)],
    );
    row = result.rows[0];
    if (row !== undefined) lease.written = at;
  }
  if (row === undefined) return undefined;
  const xid = text(row[1]);
  const seq = text(row[2]);
  return {
    epoch: text(row[0]),
    cursor: xid.length === 0 || seq.length === 0 ? undefined : { xid, seq },
  };
}

/**
 * Extends the lease while a pass runs. An idle feed writes nothing.
 *
 * A renewal that cannot run (one connection, held by the handler's transaction) waits or fails.
 * The fenced cursor update is what decides, so a late renewal is never wrong.
 */
function renewWhileRunning(pool: Pool, feed: Feed, held: Held): ReturnType<typeof setInterval> {
  let pending = false;
  return setInterval(() => {
    if (pending) return;
    pending = true;
    pool
      .execute(
        `update ${feed.leases}
         set until = clock_timestamp() + ($5::double precision * interval '1 millisecond')
         where rel = $1 and name = $2 and holder = $3::uuid and epoch = $4::bigint
         returning 1`,
        [held.rel, held.name, held.holder, held.epoch, String(feedLease.ttlMs)],
      )
      .then((result) => {
        if (result.rows.length === 0) held.lost = true;
      })
      .catch(() => undefined)
      .finally(() => {
        pending = false;
      });
  }, feedLease.ttlMs / 3);
}

/** Best effort: a row that stays expires by itself. */
async function deleteLease(
  pool: Pool,
  feed: Feed,
  rel: string,
  name: string,
  holder: string,
): Promise<void> {
  await pool
    .execute(`delete from ${feed.leases} where rel = $1 and name = $2 and holder = $3::uuid`, [
      rel,
      name,
      holder,
    ])
    .catch(() => undefined);
}

type Mark = { readonly xid: string; readonly seq: string };

const ZERO: Mark = { xid: "0", seq: "0" };

/** The feed tables, schema-qualified, so a read never depends on the session `search_path`. */
type Feed = {
  readonly changes: string;
  readonly cursors: string;
  readonly floor: string;
  readonly leases: string;
};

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
      leases: qualifiedIdent(namespace, "okm_feed_leases"),
    };
    feeds.set(namespace, feed);
  }
  return feed;
}

type Stored = FeedChange & Mark;

/** One delivery under a held lease. A refused cursor update ends it: the name moved on. */
async function pass(
  input: FeedDelivery,
  feed: Feed,
  held: Held,
  stored: Mark | undefined,
  keepMs: number,
): Promise<void> {
  if (input.stopped()) return;
  const pool = ownPool(input.session.pool, [], input.table);
  const { rel, name } = held;
  const env: Env = {
    session: input.session,
    table: input.table,
    client: undefined,
    end: input.end,
  };
  let cursor = stored;
  if (cursor === undefined) {
    // The first pass writes the cursor even when there is nothing to read, so a change committed
    // between this pass and the next is delivered and not lost to a later "now".
    const start = await firstMark(pool, feed, rel, input.call.from);
    if (input.call.from === "snapshot") {
      const stop = (): boolean => input.stopped() || held.lost;
      const scanned = await deliver(input, feed, held, undefined, start, (scan) =>
        scanSnapshot(input.call, scan, stop),
      );
      if (!scanned) return;
    } else if (!(await advance(pool, feed, held, undefined, start))) return;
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
      env.end(error);
      throw error;
    }
    const again = input.call.onResync;
    if (typeof again === "function") await Promise.resolve(again(info));
    if (!(await advance(pool, feed, held, cursor, head))) return;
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
    tenantDecoder(input.session, input.table),
  );
  const last = changes[changes.length - 1];
  if (last !== undefined) {
    const moved = await deliver(input, feed, held, cursor, last, async (batch) => {
      await deliverBatch(input.call, batch, changes.map(publish));
      return true;
    });
    if (!moved) return;
  }
  if (!input.stopped()) {
    await prune(pool, feed, rel, keepMs, markers(input.session, input.table));
  }
}

/**
 * Runs `run`, then moves the cursor from `from` to `to` under the lease.
 *
 * With `transaction: true` both are one transaction, and a refused update rolls the handler's
 * writes back. The lease row is locked only from that update to the commit.
 *
 * @returns False when the cursor did not move: `run` ended early, or the lease is lost
 */
async function deliver(
  input: FeedDelivery,
  feed: Feed,
  held: Held,
  from: Mark | undefined,
  to: Mark,
  run: (env: Env) => Promise<boolean>,
): Promise<boolean> {
  const env = { session: input.session, table: input.table, end: input.end };
  if (!input.call.transactional) {
    if (!(await run({ ...env, client: undefined }))) return false;
    return advance(ownPool(input.session.pool, [], input.table), feed, held, from, to);
  }
  const { tx } = await (transactionModule ??= import("./transaction.js"));
  const refused = new Error("The feed lease is lost.");
  try {
    return (await tx(input.session, [
      async (client: object) => {
        if (!(await run({ ...env, client }))) return false;
        const pool = ownPool(connectionPool(client, input.table), [], input.table);
        if (!(await advance(pool, feed, held, from, to))) throw refused;
        return true;
      },
    ])) as boolean;
  } catch (error) {
    if (error === refused) return false;
    throw error;
  }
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
  tenantOf: ReturnType<typeof tenantDecoder>,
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
         and ($4::text is null or op = 'truncate' or tenant = $4)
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
      const tenant = tenantOf(text(row[4]));
      const stored: Stored = {
        xid,
        seq,
        op,
        key: readKey(row[3], exact, row),
        ...(tenant !== undefined ? { tenant } : {}),
      };
      rows.push(stored);
      after = stored;
    }
    if (result.rows.length < PAGE) break;
  }
  return rows;
}

/**
 * The fenced cursor update.
 *
 * It writes only while the lease row names this holder and epoch, extends the lease, and moves
 * only from the position this pass read, so a pass that read an older cursor cannot pass.
 */
async function advance(
  pool: Pool,
  feed: Feed,
  held: Held,
  from: Mark | undefined,
  to: Mark,
): Promise<boolean> {
  const at = performance.now();
  const result = await pool.execute(
    `with held as (
       update ${feed.leases}
       set until = clock_timestamp() + ($9::double precision * interval '1 millisecond')
       where rel = $1 and name = $2 and holder = $3::uuid and epoch = $4::bigint
       returning 1
     )
     insert into ${feed.cursors} (rel, name, xid, seq)
     select $1, $2, $5::xid8, $6::bigint from held
     on conflict (rel, name) do update
     set xid = excluded.xid, seq = excluded.seq
     where (okm_cursors.xid, okm_cursors.seq) = ($7::xid8, $8::bigint)
     returning 1`,
    [
      held.rel,
      held.name,
      held.holder,
      held.epoch,
      to.xid,
      to.seq,
      from?.xid ?? null,
      from?.seq ?? null,
      String(feedLease.ttlMs),
    ],
  );
  if (result.rows.length > 0) {
    held.lease.written = at;
    return true;
  }
  held.lost = true;
  return false;
}

/** The marker names a `via()` table's tenants are resolved through, pruned with its feed. */
function markers(session: Session, table: string): string[] {
  const pathOf = (name: string) => session.schema.tenancy?.pathOf?.(name);
  return pathLinks(table, pathOf).flatMap((link) => {
    const parent = session.schema.model[link.parent];
    if (parent === undefined) return [];
    const fed = parent.watch?.feed !== undefined;
    const found = markRel(parent.sql, fed, parent.primary, link.field);
    return found.marker ? [found.rel] : [];
  });
}

async function prune(
  pool: Pool,
  feed: Feed,
  rel: string,
  keepMs: number,
  marks: readonly string[],
): Promise<void> {
  // A marker row has no consumer, so it moves no retention floor.
  const marked =
    marks.length === 0
      ? ""
      : `marked as (
       delete from ${feed.changes}
       where rel in (${marks.map((_, at) => `$${String(3 + at)}`).join(", ")})
         and at < clock_timestamp() - ($2::double precision * interval '1 millisecond')
     ), `;
  await pool.execute(
    `with ${marked}doomed as (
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
    [rel, String(keepMs), ...marks],
  );
}

function publish(row: Stored): FeedChange {
  return {
    op: row.op,
    key: row.key,
    ...(row.tenant !== undefined ? { tenant: row.tenant } : {}),
  };
}

function connectionPool(client: object, table: string): DriverPool {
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
  const session = lane[0] as { readonly pool?: DriverPool } | undefined;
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

function cell(result: ExecuteResult, index: number): string | undefined {
  const value = result.rows[0]?.[index];
  if (value === null || value === undefined) return undefined;
  return String(value);
}

function text(value: WireValue | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value);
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
