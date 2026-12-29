/**
 * A named watch on `unscoped()` under `rlsTenancy`, as a login that owns nothing.
 *
 * The feed writes its own lease, cursor, and floor, a typed write to a `global()` table is
 * allowed, and a write to a tenant table is refused before anything is sent.
 * See decision:unscoped-under-rls-writes-the-feed-and-global-tables.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { many, one, schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { archivable } from "../src/runtime/traits/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { fragment, raw } from "../src/dialects/pg/index.js";
import { trusted } from "../src/dialects/pg/ops/lane.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const PASSWORD = "unscopedapp";
const KEY = "watch-unscoped-signing-key-0123456789";

const session = sessionSettings(
  { kind: { type: "text" } },
  { signed: { keys: [KEY], maxAge: "30s" }, hatches: { by: "kind", unscoped: ["system"] } },
);

/** A tenancy object and its tables belong to one schema, so the signed one makes its own. */
function app(signs: boolean) {
  const feed = () => watch({ feed: { keep: "1d" } });
  const docs = table("docs", { id: t.integer().primaryKey(), title: t.text() }, { watch: feed() });
  const secrets = table(
    "secrets",
    { id: t.integer().primaryKey() },
    { watch: feed(), unscoped: false },
  );
  // The queue a consumer writes in the cursor's transaction.
  const jobs = table(
    "jobs",
    { id: t.integer().primaryKey(), doc: t.integer() },
    { tenancy: global("queue") },
  );
  // A global parent of a tenant table, so a write to it can reach tenant rows.
  const boards = table(
    "boards",
    { id: t.integer().primaryKey(), name: t.text() },
    {
      tenancy: global("shared"),
      relations: { cards: many("cards") },
      traits: [archivable({ cascade: ["cards"] })],
    },
  );
  const cards = table(
    "cards",
    { id: t.integer().primaryKey(), boardId: t.integer().nullable().references("boards") },
    { relations: { board: one("boards", "boardId") }, traits: [archivable()] },
  );
  return schema({
    casing: "snake",
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    ...(signs ? { session } : {}),
    tables: [docs, secrets, jobs, boards, cards],
  });
}

const built = app(false);
const signed = app(true);

type Change = {
  readonly op: string;
  readonly key: { readonly id: number };
  readonly tenant?: { readonly tenantId: string };
};
type Handle = { readonly state: string; run(): Promise<void>; stop(): Promise<void> };
type Ctx = { readonly tx: Db; read(): Promise<{ rows: readonly { title: string }[] }> };
type Api = {
  insert(row: object): Promise<unknown>;
  update(target: object): Promise<unknown>;
  delete(target: object): Promise<unknown>;
  archive(target: object): Promise<unknown>;
  restore(target: object): Promise<unknown>;
  sync(id: unknown, relation: string, ids: readonly unknown[]): Promise<unknown>;
  find(options?: object): Promise<readonly Record<string, unknown>[]>;
  count(): Promise<number>;
  watch(...args: unknown[]): Handle;
};
type Db = {
  docs: Api;
  secrets: Api;
  jobs: Api;
  boards: Api;
  cards: Api;
  for(scope: { tenantId: string }): Db;
  unscoped(reason: string): Db;
  with(values: object): Db;
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  batch(operations: readonly unknown[]): Promise<unknown>;
  close(): Promise<void>;
};

type World = {
  readonly url: string;
  readonly admin: ReturnType<typeof openPostgres>;
  /** A client of the application login. Closed with the database. */
  readonly client: () => Db;
};

/**
 * One migrated database and an application login with rights on every table of it.
 *
 * @param built - The schema to migrate
 * @param run - The case
 */
async function world(
  built: ReturnType<typeof app>,
  run: (world: World) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  const role = `okm_unscoped_${crypto.randomUUID().slice(0, 8)}`;
  const url = new URL(database.url);
  url.username = role;
  url.password = PASSWORD;
  const clients: Db[] = [];
  try {
    const plan = planMigration({
      before: schema({ tables: [] }).catalog,
      after: built.catalog,
      name: "init",
    });
    for (const step of plan.steps) await admin.unsafe(step.sql);
    const signing = built === signed;
    if (signing) {
      for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);
    }
    await admin.unsafe(`create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`);
    await admin.unsafe(`grant usage on schema public to ${role}`);
    await admin.unsafe(
      `grant select, insert, update, delete on all tables in schema public to ${role}`,
    );
    await admin.unsafe(`grant usage on all sequences in schema public to ${role}`);
    if (signing) await admin.unsafe(`revoke all on okm_session_keys from ${role}`);
    await run({
      url: url.toString(),
      admin,
      client() {
        const db = connect(open({ url: url.toString(), max: 4 }), {
          schema: built as never,
          ...(signing ? { session } : {}),
        }) as unknown as Db;
        clients.push(db);
        return db;
      },
    });
  } finally {
    for (const db of clients) await db.close();
    await admin.unsafe(`drop owned by ${role}`).catch(() => undefined);
    await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

/** Runs passes until `done`. The horizon waits for every open transaction of the cluster. */
async function until(sub: Handle, done: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 20_000;
  for (;;) {
    await sub.run();
    if (await done()) return;
    if (Date.now() > end) throw new Error("the feed did not deliver in 20s");
    await Bun.sleep(25);
  }
}

async function refusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** The options of a subscription whose errors the case reads. */
function heard(extra: object = {}): { readonly errors: unknown[]; readonly options: object } {
  const errors: unknown[] = [];
  return {
    errors,
    options: { from: From.now, onError: (error: unknown) => errors.push(error), ...extra },
  };
}

const seen = (list: Change[]) => list.map((change) => [change.key.id, change.tenant?.tenantId]);

async function scalar(admin: World["admin"], text: string): Promise<string> {
  const rows = await admin.unsafe(text);
  return String(Object.values(rows[0] ?? {})[0]);
}

postgresTest(
  gate,
  "one unscoped consumer gets every tenant, resumes, and a scoped one gets its own",
  async () => {
    await world(built, async ({ client }) => {
      const db = client();
      const got: Change[] = [];
      const first = heard();
      const sub = db.unscoped("cdc").docs.watch("all", first.options, (changes: Change[]) => {
        got.push(...changes);
      });
      const scoped: Change[] = [];
      const own = heard();
      const one = db.for({ tenantId: A }).docs.watch("own", own.options, (changes: Change[]) => {
        scoped.push(...changes);
      });
      await sub.run();
      await one.run();
      await db.for({ tenantId: A }).docs.insert({ id: 1, title: "a" });
      await db.for({ tenantId: B }).docs.insert({ id: 2, title: "b" });
      await until(sub, () => got.length >= 2);
      await until(one, () => scoped.length >= 1);
      expect(first.errors).toEqual([]);
      expect(seen(got)).toEqual([
        [1, A],
        [2, B],
      ]);
      expect(seen(scoped)).toEqual([[1, A]]);
      expect(own.errors).toEqual([]);
      await sub.stop();
      await one.stop();

      // A restart resumes from the cursor: nothing lost, nothing twice.
      await db.for({ tenantId: B }).docs.insert({ id: 3, title: "c" });
      const again = client();
      const next = again.unscoped("cdc").docs.watch("all", first.options, (changes: Change[]) => {
        got.push(...changes);
      });
      await until(next, () => got.length >= 3);
      await db.for({ tenantId: A }).docs.insert({ id: 4, title: "d" });
      await until(next, () => got.length >= 4);
      expect(got.map((change) => change.key.id)).toEqual([1, 2, 3, 4]);
      expect(first.errors).toEqual([]);
      await next.stop();
    });
  },
  120_000,
);

postgresTest(
  gate,
  "transaction: true commits the queue row with the cursor, and a throw rolls both back",
  async () => {
    await world(built, async ({ client, admin }) => {
      const db = client();
      const errors: unknown[] = [];
      let fail = true;
      let runs = 0;
      const sub = db.unscoped("cdc").docs.watch(
        "queue",
        {
          from: From.now,
          transaction: true,
          onError: (error: unknown) => errors.push(error),
        },
        async (changes: Change[], { tx }: Ctx) => {
          runs += 1;
          for (const change of changes) {
            await tx.jobs.insert({ id: change.key.id, doc: change.key.id });
          }
          // Not a failure to start: whatever the code, the next pass delivers again.
          if (fail) throw new OkmError("OKM1701", "the handler failed");
        },
      );
      await sub.run();
      const cursor = () => scalar(admin, "select xid::text || '/' || seq::text from okm_cursors");
      const before = await cursor();
      await db.for({ tenantId: A }).docs.insert({ id: 1, title: "a" });
      await until(sub, () => errors.length >= 1);
      expect(sub.state).not.toBe("stopped");
      expect(await scalar(admin, "select count(*) from jobs")).toBe("0");
      expect(await cursor()).toBe(before);

      fail = false;
      const failed = runs;
      await until(sub, () => runs > failed);
      expect(await scalar(admin, "select count(*) from jobs")).toBe("1");
      expect(await cursor()).not.toBe(before);
      await sub.stop();
    });
  },
  120_000,
);

postgresTest(
  gate,
  "row handlers, read(), From.snapshot, prune, and a standby work on an unscoped consumer",
  async () => {
    await world(built, async ({ client, admin }) => {
      const db = client();
      await db.for({ tenantId: A }).docs.insert({ id: 1, title: "a" });
      await db.for({ tenantId: B }).docs.insert({ id: 2, title: "b" });

      const rows: [string, unknown][] = [];
      const snapshot = heard({ from: From.snapshot, transaction: true });
      const handled = db.unscoped("index").docs.watch("rows", snapshot.options, {
        insert: (row: { title: string }, ctx: { tenant?: { tenantId: string } }) =>
          rows.push([row.title, ctx.tenant?.tenantId]),
      });
      await until(handled, () => rows.length >= 2);
      await db.for({ tenantId: B }).docs.insert({ id: 3, title: "c" });
      await until(handled, () => rows.length >= 3);
      expect(rows).toEqual([
        ["a", A],
        ["b", B],
        ["c", B],
      ]);
      expect(snapshot.errors).toEqual([]);
      await handled.stop();

      const titles: string[] = [];
      const one = heard();
      const holder = db
        .unscoped("cdc")
        .docs.watch("pair", one.options, async (_: Change[], ctx: Ctx) => {
          titles.push(...(await ctx.read()).rows.map((row) => row.title));
        });
      await holder.run();
      const other = heard();
      const standby = client()
        .unscoped("cdc")
        .docs.watch("pair", other.options, async (_: Change[], ctx: Ctx) => {
          titles.push(...(await ctx.read()).rows.map((row) => `standby ${row.title}`));
        });
      await standby.run();
      await db.for({ tenantId: A }).docs.insert({ id: 4, title: "d" });
      await until(holder, () => titles.length >= 1);
      await standby.run();
      expect(titles).toEqual(["d"]);

      // Stopping the holder releases the lease, and the standby takes the name.
      await holder.stop();
      expect(await scalar(admin, "select count(*) from okm_feed_leases where name = 'pair'")).toBe(
        "0",
      );

      await admin.unsafe("update okm_changes set at = at - interval '2 days'");
      await db.for({ tenantId: B }).docs.insert({ id: 5, title: "e" });
      await until(standby, () => titles.length >= 2);
      expect(titles).toEqual(["d", "standby e"]);
      // The pass after the delivery pruned what is older than `keep`, and moved the floor.
      await until(
        standby,
        async () => (await scalar(admin, "select count(*) from okm_changes")) === "1",
      );
      expect(await scalar(admin, "select count(*) from okm_feed_floor")).toBe("1");
      expect(one.errors).toEqual([]);
      expect(other.errors).toEqual([]);
      await standby.stop();
    });
  },
  120_000,
);

postgresTest(
  gate,
  "unscoped() writes a global table, and refuses a tenant table before anything is sent",
  async () => {
    await world(built, async ({ client, admin }) => {
      const db = client();
      await db.for({ tenantId: A }).docs.insert({ id: 1, title: "a" });
      await db.boards.insert({ id: 1, name: "one" });
      await db.for({ tenantId: A }).cards.insert({ id: 1, boardId: 1 });
      await db.for({ tenantId: B }).cards.insert({ id: 2, boardId: null });
      const all = db.unscoped("cdc");

      // A global table, in and out of a transaction.
      await all.jobs.insert({ id: 1, doc: 1 });
      await all.jobs.update({ where: { id: 1 }, set: { doc: 2 } });
      await all.tx(async (tx) => {
        await tx.jobs.insert({ id: 2, doc: 2 });
        await tx.jobs.delete({ where: { id: 1 } });
      });
      await all.batch([all.jobs.insert({ id: 3, doc: 3 })]);
      expect(await scalar(admin, "select string_agg(id::text, ',' order by id) from jobs")).toBe(
        "2,3",
      );

      const rows = () =>
        scalar(
          admin,
          `select json_build_array(
             (select json_agg(d order by id) from docs d),
             (select json_agg(c order by id) from cards c),
             (select json_agg(b order by id) from boards b))::text`,
        );
      const before = await rows();
      const writes: [string, string, (db: Db) => unknown][] = [
        ["insert", "docs", (db) => db.docs.insert({ id: 9, title: "x" })],
        ["update", "docs", (db) => db.docs.update({ where: { id: 1 }, set: { title: "x" } })],
        ["delete", "docs", (db) => db.docs.delete({ where: { id: 1 } })],
        ["upsert", "docs", (db) => db.docs.insert({ id: 1, title: "x" })],
        [
          "batch",
          "docs",
          (db) =>
            db.batch([db.jobs.insert({ id: 4, doc: 4 }), db.docs.delete({ where: { id: 1 } })]),
        ],
        // A write to a global table that reaches a tenant table is refused the same way.
        ["sync", "cards", (db) => db.boards.sync(1, "cards", [2])],
        ["archive cascade", "cards", (db) => db.boards.archive({ where: { id: 1 } })],
        ["restore cascade", "cards", (db) => db.boards.restore({ where: { id: 1 } })],
      ];
      for (const [name, at, write] of writes) {
        const outside = await refusal(() => write(all));
        const inside = await refusal(() => all.tx(async (tx) => write(tx)));
        for (const error of [outside, inside]) {
          expect([name, error.code]).toEqual([name, "OKM1701"]);
          expect(error.message).toContain(at);
        }
      }
      expect(await rows()).toBe(before);
      expect(await scalar(admin, "select count(*) from jobs")).toBe("2");

      // Raw text that writes stays refused, on a global table too: the client cannot tell what it touches.
      class Gone {
        id = 0;
      }
      const error = await refusal(() =>
        raw(
          trusted(all.jobs as object, "test"),
          Gone,
          "write",
          fragment`delete from jobs returning id`,
        ),
      );
      expect(error.code).toBe("OKM1701");
      expect(await scalar(admin, "select count(*) from jobs")).toBe("2");

      // A closed table has no unscoped feed either: nothing is delivered and nothing is written.
      const closed = heard();
      const got: unknown[] = [];
      const sub = all.secrets.watch("closed", closed.options, (changes: unknown) =>
        got.push(changes),
      );
      expect((await refusal(() => sub.run())).code).toBe("OKM1703");
      expect(closed.errors.length).toBe(1);
      expect(sub.state).toBe("stopped");
      expect(got).toEqual([]);
      expect(await scalar(admin, "select count(*) from okm_cursors")).toBe("0");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a login with no right on okm_cursors: run() rejects once and the subscription stops",
  async () => {
    await world(built, async ({ client, admin, url }) => {
      const role = new URL(url).username;
      await admin.unsafe(`revoke all on okm_cursors from ${role}`);
      const db = client();
      for (const scope of [db.unscoped("cdc"), db.for({ tenantId: A })]) {
        const failed = heard();
        const got: unknown[] = [];
        const sub = scope.docs.watch("denied", failed.options, (changes: unknown) =>
          got.push(changes),
        );
        const error = await refusal(() => sub.run());
        expect(error.kind).toBe("forbidden");
        expect(error.message).toContain("okm_cursors");
        expect(error.fix.summary).toContain("okm roles apply");
        expect(failed.errors).toEqual([error]);
        expect(sub.state).toBe("stopped");
        expect(got).toEqual([]);
        expect((await refusal(() => sub.run())).code).toBe(error.code);
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "signed session: a listed kind gets the unscoped feed, another kind is refused",
  async () => {
    await world(signed, async ({ client, admin }) => {
      const db = client();
      const user = db.with({ kind: "user" });
      const denied = await refusal(() => user.unscoped("cdc"));
      expect(denied.code).toBe("OKM1703");
      const system = db.with({ kind: "system" }).unscoped("cdc");
      const got: Change[] = [];
      const failed = heard({ transaction: true });
      const sub = system.docs.watch("all", failed.options, async (changes: Change[], ctx: Ctx) => {
        for (const change of changes)
          await ctx.tx.jobs.insert({ id: change.key.id, doc: change.key.id });
        got.push(...changes);
      });
      await sub.run();
      await user.for({ tenantId: A }).docs.insert({ id: 1, title: "a" });
      await user.for({ tenantId: B }).docs.insert({ id: 2, title: "b" });
      await until(sub, () => got.length >= 2);
      expect(failed.errors).toEqual([]);
      expect(seen(got)).toEqual([
        [1, A],
        [2, B],
      ]);
      expect(await scalar(admin, "select count(*) from jobs")).toBe("2");
      expect((await refusal(() => system.docs.delete({ where: { id: 1 } }))).code).toBe("OKM1701");
      await sub.stop();
    });
  },
  120_000,
);
