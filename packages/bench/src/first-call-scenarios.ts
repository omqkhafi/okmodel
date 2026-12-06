/**
 * The lazy modules `first-call.ts` measures, one scenario each.
 *
 * A row says what the call is, which source module it loads, the condition in
 * the code that loads it (`evidence`), and the class that condition suggests.
 * The class is a reading of the condition, not a decision.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import type { Build, Loose } from "./first-call-probe.js";

/** What loads the module. */
export type Class =
  /** Every ordinary typed read or write loads it. */
  | "ordinary"
  /** Only an app that declares an option, a trait, or a feature loads it. */
  | "declared"
  /** Only a call that fails, or a refused call, loads it. */
  | "error";

/** One lazy module and the call that loads it. */
export type Scenario = {
  readonly id: string;
  /** The public call the probe times. */
  readonly call: string;
  /** What the app declares before that call, or `-` for nothing. */
  readonly declares: string;
  /** Source modules the row is about, as `src/runtime/x`. The probe lists what loaded. */
  readonly modules: readonly string[];
  readonly class: Class;
  /** The condition in the code that loads the module, as `file:line condition`. */
  readonly evidence: string;
  /** The row measures the call after an ordinary read, not the app's first call. */
  readonly build: Build;
};

/** A table every scenario can use. */
async function basic(dist: (p: string) => Promise<Loose>, options: Loose = {}, extra: Loose = {}) {
  const { schema, table, t } = await dist("dialects/pg/index");
  const items = table(
    "items",
    { id: t.integer().primaryKey(), name: t.text(), qty: t.integer() },
    extra.table ?? {},
  );
  return { items, app: schema({ tables: [items], ...options }), t, table, schema };
}

/** Connects the schema to a stub pool and waits for the version check. */
async function open(
  dist: (p: string) => Promise<Loose>,
  app: Loose,
  options: Loose = {},
  pool?: Loose,
) {
  const { connect } = await dist("runtime/pg/pglite");
  const { stub } = await import("./first-call-probe.js");
  const db = await connect(pool ?? stub.pool(), { schema: app, ...options });
  await db.connected;
  return db;
}

/** A self-referencing table: a tree walk and `sync` need a relation to itself. */
async function nodes(dist: (p: string) => Promise<Loose>) {
  const { schema, table, t, many } = await dist("dialects/pg/index");
  const tree = table(
    "nodes",
    { id: t.integer().primaryKey(), parentId: t.integer().nullable().references("nodes") },
    { relations: { children: many("nodes", "parentId") } },
  );
  return schema({ tables: [tree] });
}

/** One table with the given traits. The key is `id`. */
async function traited(dist: (p: string) => Promise<Loose>, traits: Loose[], extra: Loose = {}) {
  const { schema, table, t } = await dist("dialects/pg/index");
  const items = table(
    "items",
    { id: t.integer().primaryKey(), name: t.text(), qty: t.integer(), ...extra.columns },
    { traits, ...extra.table },
  );
  return schema({ tables: [items], ...extra.schema });
}

/** Two tables with a to-one relation: `items.author`. */
async function linked(dist: (p: string) => Promise<Loose>) {
  const { schema, table, t, one } = await dist("dialects/pg/index");
  const authors = table("authors", { id: t.integer().primaryKey(), name: t.text() });
  const items = table(
    "items",
    {
      id: t.integer().primaryKey(),
      name: t.text(),
      qty: t.integer(),
      authorId: t.integer().nullable().references("authors"),
    },
    { relations: { author: one("authors", "authorId") } },
  );
  return schema({ tables: [authors, items] });
}

/** Connects a second client with the given option and closes it: the call is the connect. */
const connecting =
  (dist: (p: string) => Promise<Loose>, app: Loose, options: Loose = {}, pool?: () => Loose) =>
  async () =>
    (await open(dist, app, options, pool?.())).close();

/** A driver error as the Postgres adapters throw it: a message and a SQLSTATE. */
const driverFailure = () =>
  Object.assign(new Error("duplicate key value violates unique constraint"), {
    sqlstate: "23505",
    constraint: "items_pkey",
    table: "items",
  });

/** A pool whose `okm_meta` row records `hash`, as a database a migration ran on does. */
const recorded = (stub: Loose, hash: string) => () =>
  stub.pool((text: string) =>
    text.includes("server_version_num")
      ? { rows: [stub.versionRow(hash)], count: 1, notices: [] }
      : undefined,
  );

/** A directory holding `catalog.hash`, or an empty one, so the default `.okm` is never read. */
function artifactDir(hash?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-first-call-"));
  if (hash !== undefined) writeFileSync(join(dir, "catalog.hash"), hash);
  return dir;
}

/** A logger that prints nothing, so a warning does not reach the output. */
const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

const read = (db: Loose) => () => db.items.one({ where: { id: 1 } });

/**
 * An ordinary read, then an ordinary write, so the write chunk is not in the row.
 *
 * A write the table refuses has still loaded the chunk, so a refusal is ignored.
 */
const warmed = (db: Loose) => async () => {
  await read(db)();
  try {
    await db.items.delete({ where: { id: 1 } });
  } catch {
    // The chunk is loaded before the table can refuse.
  }
};

/** Every scenario, in report order. */
export const SCENARIOS: readonly Scenario[] = [
  {
    id: "read-one",
    call: "db.items.one({ where: { id: 1 } })",
    declares: "-",
    modules: [],
    class: "ordinary",
    evidence: "control: no import() on this path (client.ts start -> readHandle)",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return { call: read(db), close: () => db.close() };
    },
  },
  {
    id: "insert",
    call: "db.items.insert({ id, name, qty })",
    declares: "-",
    modules: ["src/runtime/write"],
    class: "ordinary",
    evidence:
      "client.ts:483 loadWrite(): every insert, update and delete awaits import('./write.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.items.insert({ id: 1, name: "a", qty: 1 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "update",
    call: "db.items.update({ where, set })",
    declares: "-",
    modules: ["src/runtime/write"],
    class: "ordinary",
    evidence:
      "client.ts:483 loadWrite(): every insert, update and delete awaits import('./write.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.items.update({ where: { id: 1 }, set: { name: "b" } }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "delete",
    call: "db.items.delete({ where })",
    declares: "-",
    modules: ["src/runtime/write"],
    class: "ordinary",
    evidence:
      "client.ts:483 loadWrite(): every insert, update and delete awaits import('./write.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.items.delete({ where: { id: 1 } }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "tx",
    call: "db.tx(async (tx) => tx.items.one(...))",
    declares: "-",
    modules: ["src/runtime/transaction"],
    class: "ordinary",
    evidence: "client.ts:316 tx: import('./transaction.js') on every db.tx call",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.tx((tx: Loose) => tx.items.one({ where: { id: 1 } })),
        close: () => db.close(),
      };
    },
  },
  {
    id: "page",
    call: "db.items.page({ orderBy, limit })",
    declares: "-",
    modules: ["src/runtime/page"],
    class: "declared",
    evidence: "client.ts:393 page(): lazyRead(import('./page.js')), only a page() call",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.items.page({ orderBy: { id: "asc" }, limit: 2 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "validate",
    call: "db.items.insert({ ... }) on a table with rules",
    declares: "import okmodel/validate, validation: true, t.varchar().validate([...])",
    modules: ["src/runtime/validate/engine"],
    class: "declared",
    evidence:
      "validate/load.ts:20 loadEngine(): import('./engine.js'), called by a write the schema validates",
    async build(dist) {
      const { v } = await dist("runtime/validate/index");
      const { schema, table, t } = await dist("dialects/pg/index");
      const items = table(
        "items",
        {
          id: t.integer().primaryKey(),
          name: t.varchar(80).validate([v.trim(), v.min(1, "name_required")]),
          qty: t.integer(),
        },
        { validation: true },
      );
      const db = await open(dist, schema({ tables: [items], validation: true }));
      return {
        prime: warmed(db),
        call: () => db.items.insert({ id: 1, name: " a ", qty: 1 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "named",
    call: "db.items.one(...) on a pool that offers named statements",
    declares: "a driver pool with okm.statements (Bun.sql, prepared: 'named')",
    modules: ["src/runtime/named"],
    class: "declared",
    evidence:
      "client.ts:251 session.n is set when the pool has Symbol.for('okm.statements'); client.ts:959 readOptions",
    async build(dist, stub) {
      const { app } = await basic(dist);
      const pool = stub.pool(undefined, {
        [Symbol.for("okm.statements")]: { report: () => ({}) },
      });
      const db = await open(dist, app, {}, pool);
      return { call: read(db), close: () => db.close() };
    },
  },
  {
    id: "statements",
    call: "db.statements()",
    declares: "-",
    modules: ["src/runtime/named"],
    class: "declared",
    evidence: "client.ts:315 statements(): import('./named.js'), only the call",
    async build(dist, stub) {
      const { app } = await basic(dist);
      const pool = stub.pool(undefined, {
        [Symbol.for("okm.statements")]: { report: () => ({}) },
      });
      const db = await open(dist, app, {}, pool);
      return { call: () => db.statements(), close: () => db.close() };
    },
  },
  {
    id: "watch",
    call: "db.items.watch(handler); await w.run()",
    declares: "table option watch: true",
    modules: ["src/runtime/watch"],
    class: "declared",
    evidence:
      "client.ts:718 watchCall(): import('./watch.js'); the method exists only on a table with watch",
    async build(dist) {
      const { app } = await basic(dist, {}, { table: { watch: true } });
      const db = await open(dist, app, { logger: QUIET });
      return {
        prime: read(db),
        call: async () => {
          const w = db.items.watch(async () => undefined);
          await w.run();
          await w.stop();
        },
        close: () => db.close(),
      };
    },
  },
  {
    id: "aggregate",
    call: "db.items.aggregate({ count: true })",
    declares: "-",
    modules: ["src/runtime/aggregate"],
    class: "declared",
    evidence:
      "client.ts:396 aggregate(): lazyRead(import('./aggregate.js')), only an aggregate() call",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.items.aggregate({ count: true }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "distinct",
    call: "db.items.find({ distinct: true, orderBy, limit })",
    declares: "-",
    modules: ["src/runtime/distinct"],
    class: "declared",
    evidence: "client.ts:378 find(): 'distinct' in options -> import('./distinct.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () =>
          db.items.find({ distinct: true, select: ["name"], orderBy: { name: "asc" }, limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "lock",
    call: "db.items.find({ lock: 'update', limit }) in a transaction",
    declares: "-",
    modules: ["src/runtime/lock"],
    class: "declared",
    evidence: "client.ts:375 find(): 'lock' in options -> import('./lock.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () =>
          db.tx((tx: Loose) => tx.items.find({ lock: "update", where: { id: 1 }, limit: 1 })),
        close: () => db.close(),
      };
    },
  },
  {
    id: "tree",
    call: "db.nodes.descendants(1, { limit })",
    declares: "a table with a relation to itself",
    modules: ["src/runtime/tree"],
    class: "declared",
    evidence:
      "client.ts:411 descendants/ancestors: lazyRead(import('./tree.js')), only a tree call",
    async build(dist) {
      const db = await open(dist, await nodes(dist));
      return {
        prime: () => db.nodes.one({ where: { id: 1 } }),
        call: () => db.nodes.descendants(1, { limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "sync",
    call: "db.nodes.sync(1, 'children', [2, 3])",
    declares: "a table with a to-many relation",
    modules: ["src/runtime/sync"],
    class: "declared",
    evidence: "client.ts:416 sync: lazyRead(import('./sync.js')), only a sync call",
    async build(dist, stub) {
      const pool = stub.pool((text) =>
        text.startsWith("with locked")
          ? {
              rows: [
                ["p", "1"],
                ["a", "2"],
                ["a", "3"],
              ],
              count: 3,
              notices: [],
            }
          : undefined,
      );
      const db = await open(dist, await nodes(dist), {}, pool);
      return {
        prime: () => db.nodes.one({ where: { id: 1 } }),
        call: () => db.nodes.sync(1, "children", [2, 3]),
        close: () => db.close(),
      };
    },
  },
  {
    id: "version",
    call: "db.items.update({ where, set, version }) on a versioned table",
    declares: "traits: [versioned()]",
    modules: ["src/runtime/version"],
    class: "declared",
    evidence:
      "write.ts:587-588 op === 'update' && traitNamed(table, 'versioned') -> import('./version.js')",
    async build(dist, stub) {
      const { versioned } = await dist("runtime/traits/index");
      const pool = stub.pool((text) =>
        text.includes("select (select n from gate)")
          ? { rows: [["0", "1"]], count: 1, notices: [] }
          : undefined,
      );
      const db = await open(dist, await traited(dist, [versioned()]), {}, pool);
      return {
        prime: warmed(db),
        call: () => db.items.update({ where: { id: 1 }, set: { name: "b" }, version: 1 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "sort",
    call: "db.items.insert({ ... }) on a sortable table",
    declares: "traits: [sortable()]",
    modules: ["src/runtime/sort"],
    class: "declared",
    evidence:
      "write.ts:670 const sortMod = sorting ? await import('./sort.js') (sorting = sortable trait)",
    async build(dist) {
      const { sortable } = await dist("runtime/traits/index");
      const db = await open(dist, await traited(dist, [sortable()]));
      return {
        prime: warmed(db),
        call: () => db.items.insert({ id: 1, name: "a", qty: 1 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "sort-move",
    call: "db.items.move(1, { after: 2 }) on a sortable table",
    declares: "traits: [sortable()]",
    modules: ["src/runtime/sort"],
    class: "declared",
    evidence: "traits/index.ts:378 target.move: import('../sort.js'), only a move call",
    async build(dist, stub) {
      const { sortable } = await dist("runtime/traits/index");
      const pool = stub.pool((text) =>
        text.startsWith("with members")
          ? { rows: [["1", "1", "1", "1"]], count: 1, notices: [] }
          : undefined,
      );
      const db = await open(dist, await traited(dist, [sortable()]), {}, pool);
      return {
        prime: read(db),
        call: () => db.items.move(1, { after: 2 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "archive",
    call: "db.items.archive({ where: { id: 1 } }) on an archivable table",
    declares: "traits: [archivable()]",
    modules: ["src/runtime/archive"],
    class: "declared",
    evidence:
      "archive-handle.ts:129 loadArchive(): import('./archive.js'), only an archive or restore call (archive-handle.ts itself is a static import of runtime/traits)",
    async build(dist) {
      const { archivable } = await dist("runtime/traits/index");
      const db = await open(dist, await traited(dist, [archivable()]));
      return {
        prime: async () => {
          await db.items.one({ where: { id: 1 }, select: ["id", "name"] });
          try {
            await db.items.delete({ where: { id: 1 } });
          } catch {
            // The write chunk is loaded before the table can refuse.
          }
        },
        call: () => db.items.archive({ where: { id: 1 } }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "paths",
    call: "db.items.find({ where: { 'author.name': 'a' }, limit })",
    declares: "a to-one relation",
    modules: ["src/runtime/paths"],
    class: "declared",
    evidence:
      "client.ts:894 (readMarks & 4) !== 0 -> import('./paths.js'): a dotted key in where, select, orderBy, or groupBy",
    async build(dist) {
      const db = await open(dist, await linked(dist));
      return {
        prime: read(db),
        call: () => db.items.find({ where: { "author.name": "a" }, select: ["id"], limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "computed",
    call: "db.nodes.find({ computed: { n: (u) => u.children.count() }, limit })",
    declares: "a table with a to-many relation",
    modules: ["src/runtime/computed", "src/runtime/window"],
    class: "declared",
    evidence:
      "client.ts:902-903 lazyBuild(call) (call.computed set) -> import('./window.js'); window.ts:83-84 call.computed !== undefined -> import('./computed.js')",
    async build(dist) {
      const db = await open(dist, await nodes(dist));
      return {
        prime: () => db.nodes.one({ where: { id: 1 } }),
        call: () =>
          db.nodes.find({
            select: ["id"],
            computed: { n: (u: Loose) => u.children.count() },
            limit: 5,
          }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "window",
    call: "db.items.find({ select: ['id', rowNumber({ orderBy })], limit })",
    declares: "-",
    modules: ["src/runtime/window"],
    class: "declared",
    evidence:
      "client.ts:902-903 call.build === undefined && lazyBuild(call) (a non-string select entry) -> import('./window.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const { rowNumber } = await dist("dialects/pg/index");
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () =>
          db.items.find({
            select: ["id", rowNumber({ orderBy: { qty: "desc" }, as: "n" })],
            orderBy: { id: "asc" },
            limit: 5,
          }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "order-relation",
    call: "db.items.find({ orderBy: { author: { name: 'asc' } }, limit })",
    declares: "a to-one relation",
    modules: ["src/runtime/order-relation"],
    class: "declared",
    evidence:
      "client.ts:895 (readMarks & 2) !== 0 && call.rel === undefined -> import('./order-relation.js'): orderBy names a relation",
    async build(dist) {
      const db = await open(dist, await linked(dist));
      return {
        prime: read(db),
        call: () =>
          db.items.find({ orderBy: { author: { name: "asc" } }, select: ["id"], limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "include",
    call: "db.items.find({ include: { author: true }, limit })",
    declares: "a to-one relation",
    modules: ["src/runtime/include"],
    class: "declared",
    evidence:
      "client.ts:1151 hooksFor(): call.include !== undefined -> import('./include.js'); client.ts:855 decodeRows when plan.outputs.includes.length > 0",
    async build(dist) {
      const db = await open(dist, await linked(dist));
      return {
        prime: read(db),
        call: () => db.items.find({ include: { author: true }, select: ["id"], limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "presets",
    call: "connect(pool, { schema }) with a table that declares presets",
    declares: "table option presets: { big: (q) => q.where(...) }",
    modules: ["src/runtime/presets"],
    class: "declared",
    evidence:
      "server-check.ts:172-174 a table has presets -> import('./presets.js') at connect; the preset call (client.ts:888 mods.uses !== undefined) then finds it loaded",
    async build(dist) {
      const { app } = await basic(dist);
      const { gt } = await dist("dialects/pg/index");
      const { app: withPreset } = await basic(
        dist,
        {},
        {
          table: { presets: { big: (q: Loose) => q.where({ qty: gt(5) }) } },
        },
      );
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, withPreset),
        close: () => db.close(),
      };
    },
  },
  {
    id: "search",
    call: "db.docs.find({ search: 'deploy', limit })",
    declares: "a tsvector column",
    modules: ["src/runtime/text-search"],
    class: "declared",
    evidence: "client.ts:890 'search' in call -> import('./text-search.js')",
    async build(dist) {
      const { schema, table, t, sql } = await dist("dialects/pg/index");
      const docs = table("docs", {
        id: t.integer().primaryKey(),
        title: t.text(),
        body: t.tsvector().generated((c: Loose) => sql`to_tsvector('english', ${c.title})`),
      });
      const db = await open(dist, schema({ tables: [docs] }));
      return {
        prime: () => db.docs.one({ where: { id: 1 }, select: ["id"] }),
        call: () => db.docs.find({ search: "deploy", select: ["id", "title"], limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "limits",
    call: "connect(pool, { schema, limits: { find: 50 } })",
    declares: "connect option limits",
    modules: ["src/runtime/limits"],
    class: "declared",
    evidence:
      "server-check.ts:152 source.limits !== undefined -> import('./limits.js') at connect; client.ts:906 call.limits !== undefined then finds it loaded",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, app, { limits: { find: 50 } }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "operator-sql",
    call: "db.items.find({ where: { meta: hasKey('a') }, limit })",
    declares: "a jsonb column",
    modules: ["src/runtime/operator-sql"],
    class: "declared",
    evidence:
      "client.ts:899 (readMarks & 1) !== 0 -> loadOperatorSql() (client.ts:1138): a tagged operator outside lt/lte/gt/gte/between/inList/notIn and text patterns on text",
    async build(dist) {
      const { schema, table, t, hasKey } = await dist("dialects/pg/index");
      const docs = table("docs", { id: t.integer().primaryKey(), meta: t.jsonb() });
      const db = await open(dist, schema({ tables: [docs] }));
      return {
        prime: () => db.docs.one({ where: { id: 1 }, select: ["id"] }),
        call: () => db.docs.find({ where: { meta: hasKey("a") }, select: ["id"], limit: 5 }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "conflict",
    call: "db.items.insert({ ... }, { onConflict: 'ignore' })",
    declares: "-",
    modules: ["src/runtime/conflict"],
    class: "declared",
    evidence:
      "write.ts:646-649 options.onConflict !== undefined && !== 'error' -> import('./conflict.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: warmed(db),
        call: () => db.items.insert({ id: 1, name: "a", qty: 1 }, { onConflict: "ignore" }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "batch",
    call: "db.batch([db.items.insert(...), db.items.delete(...)])",
    declares: "-",
    modules: ["src/runtime/batch"],
    class: "declared",
    evidence: "client.ts:462 batchHandle(): import('./batch.js') when the handle is awaited",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: warmed(db),
        call: () =>
          db.batch([
            db.items.insert({ id: 1, name: "a", qty: 1 }),
            db.items.delete({ where: { id: 2 } }),
          ]),
        close: () => db.close(),
      };
    },
  },
  {
    id: "raw",
    call: "raw(db, 'select id, name from items where id = $1', [1])",
    declares: "a raw lock registered with registerRawLock",
    modules: ["src/runtime/raw", "src/dialects/pg/time-codec"],
    class: "declared",
    evidence:
      "client.ts:478 loadRaw(): import('./raw.js') from the lane, only a typed raw(db, sql, params) call; raw.ts:85 then loads the time codecs",
    async build(dist) {
      const { raw, registerRawLock } = await dist("dialects/pg/index");
      const sql = "select id, name from items where id = $1";
      const key = createHash("sha256").update(`postgres\n${sql}`).digest("hex");
      registerRawLock({
        version: 1,
        dialect: "postgres",
        catalogHash: "h",
        statements: {
          [key]: {
            sql,
            kind: "read",
            params: [{ pgType: "integer" }],
            columns: [
              { name: "id", pgType: "integer", nullable: false },
              { name: "name", pgType: "text", nullable: false },
            ],
          },
        },
      });
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => raw(db.items, sql, [1]),
        close: () => db.close(),
      };
    },
  },
  {
    id: "procedure",
    call: "closeOrder.run(db, { order_id })",
    declares: "fn(name, { kind: 'procedure', arguments, body })",
    modules: ["src/runtime/procedure"],
    class: "declared",
    evidence:
      "client.ts:327 Symbol.for('okm.procedure') slot: import('./procedure.js'), only a procedure run",
    async build(dist, stub) {
      const { fn } = await dist("dialects/pg/fn/index");
      const { t } = await dist("dialects/pg/index");
      const { app } = await basic(dist);
      const pool = stub.pool((text) =>
        text.startsWith("call ") ? { rows: [["1"]], count: 1, notices: [] } : undefined,
      );
      const close = fn("close_order", {
        kind: "procedure",
        arguments: [
          { name: "order_id", type: t.text() },
          { name: "closed", type: t.integer(), mode: "out" },
        ],
        body: "select 1",
      });
      const db = await open(dist, app, {}, pool);
      return {
        prime: read(db),
        call: () => close.run(db, { order_id: "o-1" }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "exposure",
    call: "db.items.find({ limit }).inspect() on a table with a hidden column",
    declares: "t.text().hidden()",
    modules: ["src/runtime/exposure"],
    class: "declared",
    evidence:
      "client.ts:1170 finish(): schema.model[table].conceal === true -> import('./exposure.js'), only an inspect() of a concealed table",
    async build(dist) {
      const { t } = await dist("dialects/pg/index");
      const db = await open(
        dist,
        await traited(dist, [], { columns: { secret: t.text().hidden() } }),
      );
      return {
        prime: read(db),
        call: () => db.items.find({ limit: 5 }).inspect(),
        close: () => db.close(),
      };
    },
  },
  {
    id: "exposure-error",
    call: "db.items.find({ limit }) that fails, on a table with a hidden column",
    declares: "t.text().hidden(); the driver throws a SQLSTATE error",
    modules: ["src/runtime/exposure", "src/dialects/pg/errors"],
    class: "error",
    evidence:
      "client.ts:1090 failRead(): conceal === true -> import('./exposure.js'); client.ts:1101 mapError() -> import('../dialects/pg/errors.js')",
    async build(dist, stub) {
      const { t } = await dist("dialects/pg/index");
      let failing = false;
      const pool = stub.pool((text) => {
        if (failing && text.startsWith("select ")) throw driverFailure();
        return undefined;
      });
      const db = await open(
        dist,
        await traited(dist, [], { columns: { secret: t.text().hidden() } }),
        {},
        pool,
      );
      return {
        prime: read(db),
        call: () => {
          failing = true;
          return db.items.find({ limit: 5 });
        },
        rejects: true,
        close: () => db.close(),
      };
    },
  },
  {
    id: "param-limit",
    call: "db.items.find({ where: or([...65,534 branches]), limit })",
    declares: "-",
    modules: ["src/runtime/param-limit"],
    class: "error",
    evidence:
      "client.ts:940-941 params.length > 65_533 -> import('./param-limit.js'): the call is refused",
    async build(dist) {
      const { app } = await basic(dist);
      const { or } = await dist("dialects/pg/index");
      const db = await open(dist, app);
      const where = or(Array.from({ length: 65_534 }, (_, id) => ({ id })));
      return {
        prime: read(db),
        call: () => db.items.find({ where, select: ["id"], limit: 5 }),
        rejects: true,
        close: () => db.close(),
      };
    },
  },
  {
    id: "stream",
    call: "for await (const row of db.items.find({ orderBy, limit }).stream({ batch }))",
    declares: "-",
    modules: ["src/runtime/read-stream"],
    class: "declared",
    evidence:
      "client.ts:1008 streamLazy(): import('./read-stream.js'), only when a .stream() is iterated",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: async () => {
          for await (const row of db.items
            .find({ orderBy: { id: "asc" }, limit: 2 })
            .stream({ batch: 1 })) {
            void row;
          }
        },
        close: () => db.close(),
      };
    },
  },
  {
    id: "observe-write",
    call: "db.items.insert({ ... }) with onWrite: writeObserver({})",
    declares: "import okmodel/observe, connect option onWrite",
    modules: [],
    class: "declared",
    evidence:
      "control: tx.ts:104 and transaction.ts:284 import('./observe-emit.js') when an observer is set, but okmodel/observe imports it statically; server-check.ts:157 loads observe-keys at connect",
    async build(dist) {
      const { writeObserver } = await dist("runtime/observe");
      const { app } = await basic(dist);
      const onWrite = writeObserver({});
      const plain = await open(dist, app);
      const db = await open(dist, app, { onWrite });
      return {
        prime: warmed(plain),
        call: async () => {
          await db.items.insert({ id: 1, name: "a", qty: 1 });
          await onWrite.flush();
        },
        close: async () => {
          await db.close();
          await plain.close();
        },
      };
    },
  },
  {
    id: "observe-query",
    call: "db.items.one(...) with onQuery: queryObserver({ query })",
    declares: "import okmodel/observe, connect option onQuery",
    modules: ["src/runtime/observe-query"],
    class: "declared",
    evidence:
      "client.ts:943-944 session.q !== undefined -> import('./observe-query.js'), every read and write once onQuery is set",
    async build(dist) {
      const { queryObserver } = await dist("runtime/observe");
      const { app } = await basic(dist);
      const onQuery = queryObserver({ query() {} });
      const plain = await open(dist, app);
      const db = await open(dist, app, { onQuery });
      return {
        prime: read(plain),
        call: async () => {
          await read(db)();
          await onQuery.flush();
        },
        close: async () => {
          await db.close();
          await plain.close();
        },
      };
    },
  },
  {
    id: "hookm",
    call: "db.tx(...) with hookm: [{ onTransaction }]",
    declares: "connect option hookm",
    modules: ["src/runtime/hookm"],
    class: "declared",
    evidence:
      "transaction.ts:289-290 session.hookm !== undefined || session.logger !== undefined -> import('./hookm.js'), on a transaction; also on a notice (client.ts:962)",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app, { hookm: [{ onTransaction() {} }] });
      return {
        prime: read(db),
        call: () => db.tx((tx: Loose) => tx.items.one({ where: { id: 1 } })),
        close: () => db.close(),
      };
    },
  },
  {
    id: "otel",
    call: "db.tx(...) with hookm: [otel({ tracer }).hookm]",
    declares: "import okmodel/otel, connect option hookm",
    modules: ["src/runtime/hookm"],
    class: "declared",
    evidence:
      "transaction.ts:289-290 session.hookm !== undefined -> import('./hookm.js'); okmodel/otel returns a hookm",
    async build(dist) {
      const { otel } = await dist("runtime/otel");
      const span = {
        setAttribute() {},
        setStatus() {},
        recordException() {},
        addEvent() {},
        end() {},
      };
      const observers = otel({ tracer: { startSpan: () => span } });
      const { app } = await basic(dist);
      const db = await open(dist, app, { hookm: [observers.hookm] });
      return {
        prime: read(db),
        call: () => db.tx((tx: Loose) => tx.items.one({ where: { id: 1 } })),
        close: () => db.close(),
      };
    },
  },
  {
    id: "tenancy-for",
    call: "db.for({ tenantId }).items.one(...)",
    declares: "schema option tenancy: columnTenancy({ key, type })",
    modules: [],
    class: "declared",
    evidence:
      "client.ts:411 tableApi has no import() on a tenant read; control row for columnTenancy (the runtime/tenancy entry is a static import)",
    async build(dist) {
      const { columnTenancy } = await dist("runtime/tenancy/index");
      const { schema, table, t } = await dist("dialects/pg/index");
      const items = table("items", { id: t.integer().primaryKey(), name: t.text() });
      const app = schema({
        tables: [items],
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      });
      const db = await open(dist, app);
      const tenant = db.for({ tenantId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d" });
      return {
        prime: () =>
          db
            .for({ tenantId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e" })
            .items.one({ where: { id: 1 }, select: ["id", "name"] }),
        call: () => tenant.items.one({ where: { id: 1 }, select: ["id", "name"] }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "session",
    call: "db.with({ userId }).items.one(...)",
    declares: "import okmodel/session, connect option session: sessionSettings({ ... })",
    modules: [],
    class: "declared",
    evidence:
      "runtime/session/index.ts statically imports tenancy/scope-pool.js; no import() on the call",
    async build(dist) {
      const { sessionSettings } = await dist("runtime/session/index");
      const { app } = await basic(dist);
      const session = sessionSettings({
        userId: { name: "app.user_id", type: "text", required: true },
      });
      const db = await open(dist, app, { session });
      const me = db.with({ userId: "u1" });
      return {
        prime: read(db.with({ userId: "u0" })),
        call: read(me),
        close: () => db.close(),
      };
    },
  },
  {
    id: "time",
    call: "connect(pool, { schema }) with a timestamptz column",
    declares: "t.timestamptz()",
    modules: ["src/dialects/pg/time-codec"],
    class: "declared",
    evidence:
      "server-check.ts:154 some column has .time -> loadTimeCodecs() (time.ts:286 import('./time-codec.js')) at connect",
    async build(dist) {
      const { schema, table, t } = await dist("dialects/pg/index");
      const { app } = await basic(dist);
      const stamped = schema({
        tables: [table("events", { id: t.integer().primaryKey(), at: t.timestamptz() })],
      });
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, stamped),
        close: () => db.close(),
      };
    },
  },
  {
    id: "errors",
    call: "db.items.one(...) when the driver throws a SQLSTATE error",
    declares: "-",
    modules: ["src/dialects/pg/errors"],
    class: "error",
    evidence:
      "client.ts:1101 mapError(): a driver error that is not an OkmError -> import('../dialects/pg/errors.js')",
    async build(dist, stub) {
      const { app } = await basic(dist);
      let failing = false;
      const pool = stub.pool((text) => {
        if (failing && text.startsWith("select ")) throw driverFailure();
        return undefined;
      });
      const db = await open(dist, app, {}, pool);
      return {
        prime: read(db),
        call: () => {
          failing = true;
          return read(db)();
        },
        rejects: true,
        close: () => db.close(),
      };
    },
  },
  {
    id: "observe-keys",
    call: "connect(pool, { schema, onWrite: writeObserver({ keys: ['items'] }) })",
    declares: "import okmodel/observe, connect option onWrite",
    modules: ["src/runtime/observe-keys"],
    class: "declared",
    evidence:
      "server-check.ts:157 onWrite !== undefined -> import('./observe-keys.js') at connect, with or without keys",
    async build(dist) {
      const { writeObserver } = await dist("runtime/observe");
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, app, { onWrite: writeObserver({ keys: ["items"] }) }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "view-refresh",
    call: "await db.views.noteCounts.refresh()",
    declares: "materializedView(name, { tables }, body)",
    modules: ["src/dialects/pg/view/refresh"],
    class: "declared",
    evidence:
      "dialects/pg/view/client.ts:188 refreshHandle(): import('./refresh.js'), only an awaited refresh() of a materialized view",
    async build(dist) {
      const { materializedView } = await dist("dialects/pg/view/index");
      const { schema, table, t } = await dist("dialects/pg/index");
      const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
      const counts = materializedView("note_counts", { tables: [notes] }, (q: Loose) =>
        q.notes.aggregate({ groupBy: ["title"], select: { n: { count: true } }, limit: 100 }),
      );
      const db = await open(dist, schema({ tables: [notes], views: [counts] }));
      return {
        prime: () => db.notes.one({ where: { id: 1 } }),
        call: () => db.views.noteCounts.refresh(),
        close: () => db.close(),
      };
    },
  },
  {
    id: "filters",
    call: "notes.filters({ allow: { title: ['eq'] } }).parse({ title })",
    declares: "-",
    modules: ["src/dialects/pg/filter-parse"],
    class: "declared",
    evidence:
      "dialects/pg/filters.ts:39 parse(): import('./filter-parse.js'), only a request parse",
    async build(dist) {
      const { items } = await basic(dist);
      return {
        call: () => items.filters({ allow: { name: ["eq"] } }).parse({ name: "a" }),
      };
    },
  },
  {
    id: "lazy-errors",
    call: "db.tx({ timeout: 1000 }, fn) on a driver that cannot cancel",
    declares: "-",
    modules: ["src/adapters/lazy-errors"],
    class: "error",
    evidence:
      "inflight.ts:21 pool.capabilities.cancel !== true && timeout > 0 -> import('../adapters/lazy-errors.js')",
    async build(dist) {
      const { app } = await basic(dist);
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: () => db.tx({ timeout: 1000 }, (tx: Loose) => tx.items.one({ where: { id: 1 } })),
        rejects: true,
        close: () => db.close(),
      };
    },
  },
  {
    id: "until",
    call: "db.items.until({ where }, { timeout: '5s' })",
    declares: "table option watch: true",
    modules: ["src/runtime/watch"],
    class: "declared",
    evidence:
      "client.ts:439-440 api.until = import('./watch.js').then(mod.tableUntil): the method exists only on a table with watch",
    async build(dist) {
      const { app } = await basic(dist, {}, { table: { watch: true } });
      const db = await open(dist, app, { logger: QUIET });
      return {
        prime: read(db),
        call: () => db.items.until({ where: { id: 1 } }, { timeout: "5s" }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "drift",
    call: "connect(pool, { schema, catalogDir }) against an okm_meta that records the same hash",
    declares: "a database a migration ran on, and .okm/catalog.hash from okm build",
    modules: ["src/runtime/drift"],
    class: "declared",
    evidence:
      "server-check.ts:204 okm_meta has a catalog hash -> import('./drift.js') at connect; equal hashes return before catalog.json or history are read",
    async build(dist, stub) {
      const { app } = await basic(dist);
      const dir = artifactDir("abc123");
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, app, { catalogDir: dir }, recorded(stub, "abc123")),
        close: async () => {
          await db.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    id: "drift-compute",
    call: "connect(pool, { schema }) against an okm_meta that records another hash",
    declares: "a database a migration ran on, and no catalog.hash file",
    modules: [
      "src/runtime/drift",
      "src/runtime/drift-detail",
      "src/dialects/pg/catalog-compile",
      "src/dialects/pg/generated-print",
    ],
    class: "error",
    evidence:
      "drift.ts:96 no catalog.hash -> import generated-print and catalog-compile and hash the schema; drift.ts:75 hashes differ -> import('./drift-detail.js'); a gap is OKM1520",
    async build(dist, stub) {
      const { app } = await basic(dist);
      const dir = artifactDir();
      const db = await open(dist, app);
      return {
        prime: read(db),
        call: connecting(dist, app, { catalogDir: dir }, recorded(stub, "stale")),
        rejects: true,
        close: async () => {
          await db.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    id: "connect",
    call: "connect(pool, { schema }); await db.connected",
    declares: "-",
    modules: ["src/runtime/server-check"],
    class: "ordinary",
    evidence:
      "client.ts:1079 checkServer(): import('./server-check.js') in createClient, for every connect",
    async build(dist) {
      const { app } = await basic(dist);
      return { call: connecting(dist, app) };
    },
  },
  {
    id: "validate-closed",
    call: "db.items.insert(...) with validation: true and no okmodel/validate import",
    declares: "schema({ validation: true }) without importing okmodel/validate",
    modules: ["src/runtime/validate/closed"],
    class: "error",
    evidence:
      "write.ts:208 requireValidationImport(): the write would validate and no hook is registered -> import('./validate/closed.js') and refuse (OKM1201)",
    async build(dist) {
      const { app } = await basic(dist, { validation: true });
      const db = await open(dist, app);
      return {
        prime: warmed(db),
        call: () => db.items.insert({ id: 1, name: "a", qty: 1 }),
        rejects: true,
        close: () => db.close(),
      };
    },
  },
  {
    id: "bucket",
    call: "db.events.aggregate({ groupBy: [bucket('at', 'day')], count: true, limit })",
    declares: "a timestamptz column",
    modules: ["src/runtime/bucket-group"],
    class: "declared",
    evidence:
      "aggregate.ts:71 loadBucketGroup(): import('./bucket-group.js'), only a groupBy that holds a bucket()",
    async build(dist, stub) {
      const { schema, table, t, bucket } = await dist("dialects/pg/index");
      const events = table("events", { id: t.integer().primaryKey(), at: t.timestamptz() });
      const pool = stub.pool((text) =>
        text.includes("date_trunc") || text.includes("group by")
          ? { rows: [["2024-01-01", "1"]], count: 1, notices: [] }
          : undefined,
      );
      const db = await open(dist, schema({ tables: [events] }), {}, pool);
      return {
        prime: () => db.events.aggregate({ count: true }),
        call: () =>
          db.events.aggregate({
            groupBy: [bucket("at", "day", { tz: "UTC", as: "day" })],
            count: true,
            limit: 5,
          }),
        close: () => db.close(),
      };
    },
  },
  {
    id: "watch-feed",
    call: "db.items.watch({ feed: 'search' }, handler); await w.run()",
    declares: "table option watch: { feed: { keep } }",
    modules: ["src/runtime/watch-feed"],
    class: "declared",
    evidence:
      "watch.ts:375 and :448 import('./watch-feed.js'): only a watch that names a feed consumer. The stub answers the lease and cursor reads with one row of '1'",
    async build(dist) {
      const { app } = await basic(dist, {}, { table: { watch: { feed: { keep: "1d" } } } });
      const db = await open(dist, app, { logger: QUIET });
      return {
        prime: read(db),
        call: async () => {
          const w = db.items.watch({ feed: "search", every: "30s" }, () => undefined);
          await w.run();
          await w.stop();
        },
        close: () => db.close(),
      };
    },
  },
];
