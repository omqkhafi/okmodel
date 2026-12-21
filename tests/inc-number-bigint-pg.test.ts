/**
 * R3-05: `inc()` on a `bigint({ as: "number" })` column cannot store a value
 * the column then refuses to read.
 *
 * The write is one statement. `case when col + n not between -MAX and MAX then
 * <raise> else col + n end` leaves the row unchanged and fails with OKM1210,
 * the code a read of such a value and `max` already give. NULL stays NULL. An
 * integer, a string-mode bigint, and a native-bigint column keep the plain
 * `col + n`. Every path that emits that sum has its own test: update, bulk
 * update, batch, tx, update with `returning`, a claim, a tree move, and a
 * versioned update (one row and a list). An upsert has no such path.
 *
 * Each case runs on PGlite and on the Docker topology.
 */

import { Wait } from "../src/runtime/pg/lock.js";
import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { inc, many, schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectNode } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { versioned } from "../src/runtime/traits/index.js";
import type { Connected } from "../src/runtime/types.js";

const gate = await loadPostgresGate();

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

const nodes = table(
  "nodes",
  {
    id: t.integer().primaryKey(),
    parentId: t.integer().nullable().references("nodes"),
    seq: t.bigint({ as: "number" }).nullable(),
    exact: t.bigint({ as: "string" }).nullable(),
    nat: t.bigint({ as: "bigint" }).nullable(),
    n: t.integer().default(0),
  },
  { relations: { children: many("nodes", "parentId") } },
);
const stamped = table(
  "stamped",
  { id: t.integer().primaryKey(), seq: t.bigint({ as: "number" }).nullable() },
  { traits: [versioned()] },
);
const vault = table("vault", {
  id: t.integer().primaryKey(),
  seq: t.bigint({ as: "number" }).sensitive(),
  tally: t.bigint({ as: "number" }).hidden(),
});
const app = schema({ tables: [nodes, stamped, vault] });

type Db = Connected<typeof app>;
type Step = (db: Db, id: number, by: number) => Promise<unknown>;

/** Runs `body` on PGlite. */
async function onPglite(body: (db: Db) => Promise<void>): Promise<void> {
  const pool = await openPglite();
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
    const db = await connectPglite(pool, { schema: app });
    try {
      await db.connected;
      await body(db);
    } finally {
      await db.close();
    }
  } finally {
    await pool.close();
  }
}

/** Runs `body` on the Docker topology in a scratch schema. */
async function onPostgres(body: (db: Db) => Promise<void>): Promise<void> {
  await withPostgresSchema(async (admin, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
    const db = connectPostgres(primaryUrl(), { schema: app, max: 1, searchPath: name });
    try {
      await db.connected;
      await body(db);
    } finally {
      await db.close();
    }
  });
}

/** Runs `body` on the Docker topology through one driver, in a scratch schema. */
async function onDriver(
  open: (url: string, options: { schema: typeof app; max: number; searchPath: string }) => Db,
  body: (db: Db) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (admin, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
    const db = open(primaryUrl(), { schema: app, max: 1, searchPath: name });
    try {
      await db.connected;
      await body(db);
    } finally {
      await db.close();
    }
  });
}

/** Registers one case on both backends. */
function both(name: string, body: (db: Db) => Promise<void>): void {
  test(`${name} on pglite`, () => onPglite(body), 120_000);
  postgresTest(gate, `${name} on postgres`, () => onPostgres(body), 60_000);
}

async function refused(run: Promise<unknown>): Promise<OkmError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the write to be refused");
}

async function seqOf(db: Db, id: number): Promise<number | null | undefined> {
  return (await db.nodes.one({ where: { id } }))?.seq;
}

/**
 * The contract of one path: the edge of the range is allowed, one past it is
 * refused with the row unchanged, both signs, and NULL stays NULL.
 */
async function prove(db: Db, step: Step): Promise<void> {
  await db.nodes.insert([
    { id: 1, seq: MAX - 1 },
    { id: 2, seq: MIN + 1 },
    { id: 3, seq: null },
    { id: 9, seq: 0 },
  ]);
  await step(db, 1, 1);
  expect(await seqOf(db, 1)).toBe(MAX);
  const over = await refused(step(db, 1, 1));
  expect(over.code).toBe("OKM1210");
  expect(over.kind).toBe("invalid");
  expect(over.message).toContain("seq");
  expect(over.message).toContain(String(MAX));
  expect(over.message).toContain(String(MIN));
  expect(await seqOf(db, 1)).toBe(MAX);

  await step(db, 2, -1);
  expect(await seqOf(db, 2)).toBe(MIN);
  expect((await refused(step(db, 2, -1))).code).toBe("OKM1210");
  expect(await seqOf(db, 2)).toBe(MIN);

  await step(db, 3, 5);
  expect(await seqOf(db, 3)).toBeNull();
}

const update: Step = (db, id, by) => db.nodes.update({ where: { id }, set: { seq: inc(by) } });

both("update refuses a total outside the safe range and keeps the row", (db) => prove(db, update));

postgresTest(
  gate,
  "every driver maps the refusal to OKM1210 and leaves the row",
  async () => {
    for (const open of [connectNode, connectBun] as const) {
      await onDriver(open as never, (db) => prove(db, update));
    }
  },
  60_000,
);

both("a bulk update refuses the whole statement", async (db) => {
  await prove(db, (d, id, by) => d.nodes.update([{ id, set: { seq: inc(by) } }]));
  await db.nodes.insert({ id: 4, seq: 7 });
  const failed = await refused(
    db.nodes.update([
      { id: 4, set: { seq: inc(1) } },
      { id: 1, set: { seq: inc(1) } },
    ]),
  );
  expect(failed.code).toBe("OKM1210");
  expect(await seqOf(db, 4)).toBe(7);
});

both("a batch refuses a total outside the safe range", async (db) => {
  await prove(db, async (d, id, by) => {
    await d.batch([d.nodes.update({ where: { id }, set: { seq: inc(by) } })]);
  });
});

both("a transaction rolls back on a total outside the safe range", async (db) => {
  await prove(db, (d, id, by) =>
    d.tx(async (tx) => tx.nodes.update({ where: { id }, set: { seq: inc(by) } })),
  );
  await db
    .tx(async (tx) => {
      await tx.nodes.update({ where: { id: 9 }, set: { seq: inc(1) } });
      await tx.nodes.update({ where: { id: 1 }, set: { seq: inc(1) } });
    })
    .catch(() => undefined);
  expect(await seqOf(db, 9)).toBe(0);
});

both("update with returning refuses a total outside the safe range", (db) =>
  prove(db, async (d, id, by) => {
    const rows = await d.nodes.update(
      { where: { id }, set: { seq: inc(by) } },
      { returning: ["id", "seq"] },
    );
    expect(rows).toHaveLength(1);
  }),
);

both("a claim with limit and lock skip refuses a total outside the safe range", (db) =>
  prove(db, (d, id, by) =>
    d.nodes.update({ where: { id }, set: { seq: inc(by) }, limit: 1, wait: Wait.skip }),
  ),
);

both("a tree move refuses a total outside the safe range", (db) =>
  prove(db, (d, id, by) => d.nodes.update({ where: { id }, set: { parentId: 9, seq: inc(by) } })),
);

both("a versioned update refuses a total outside the safe range", async (db) => {
  await db.stamped.insert([
    { id: 1, seq: MAX - 1 },
    { id: 2, seq: null },
  ]);
  const one = async (id: number, by: number): Promise<unknown> => {
    const row = await db.stamped.one({ where: { id } });
    return db.stamped.update({ where: { id }, set: { seq: inc(by) }, version: row?.version ?? 0 });
  };
  await one(1, 1);
  expect((await db.stamped.one({ where: { id: 1 } }))?.seq).toBe(MAX);
  expect((await refused(one(1, 1))).code).toBe("OKM1210");
  expect((await db.stamped.one({ where: { id: 1 } }))?.seq).toBe(MAX);
  await one(2, 3);
  expect((await db.stamped.one({ where: { id: 2 } }))?.seq).toBeNull();
});

both("a versioned list update refuses a total outside the safe range", async (db) => {
  await db.stamped.insert([{ id: 1, seq: MAX }]);
  const row = await db.stamped.one({ where: { id: 1 } });
  const failed = await refused(
    db.stamped.update([{ id: 1, version: row?.version ?? 0, set: { seq: inc(1) } }]),
  );
  expect(failed.code).toBe("OKM1210");
  expect((await db.stamped.one({ where: { id: 1 } }))?.seq).toBe(MAX);
});

both("a sensitive or hidden column keeps the total out of the message", async (db) => {
  await db.vault.insert({ id: 1, seq: MAX, tally: MAX });
  for (const field of ["seq", "tally"] as const) {
    const error = await refused(db.vault.update({ where: { id: 1 }, set: { [field]: inc(1) } }));
    expect(error.code).toBe("OKM1210");
    expect(error.message).toContain(field);
    expect(error.message).toContain("total");
    expect(JSON.stringify(error.log())).not.toContain(String(MAX + 1));
    expect(error.message).not.toContain(String(MAX + 1));
  }
  const row = (await db.vault.one({
    where: { id: 1 },
    select: ["id", "seq", "tally"] as never,
  })) as unknown as { seq: number; tally: number } | undefined;
  expect([row?.seq, row?.tally]).toEqual([MAX, MAX]);
});

both("an upsert has no col + n path", async (db) => {
  await db.nodes.insert({ id: 1, seq: MAX, n: 1 });
  await db.nodes.insert(
    { id: 1, seq: 5, n: 2 },
    { onConflict: { on: "id", update: ["seq", "n"] } },
  );
  expect((await db.nodes.one({ where: { id: 1 } }))?.seq).toBe(5);
  const operator = await refused(
    db.nodes.insert({ id: 1, seq: inc(1) as never }, { onConflict: { on: "id", update: ["seq"] } }),
  );
  expect(operator).toBeInstanceOf(OkmError);
  expect((await db.nodes.one({ where: { id: 1 } }))?.seq).toBe(5);
});

both("other columns keep the plain sum", async (db) => {
  const text = async (set: Record<string, unknown>): Promise<string> =>
    (await db.nodes.update({ where: { id: 1 }, set }).sql()).statements[0]?.text.replace(
      /"[^"]+"\."nodes"/,
      '"public"."nodes"',
    ) ?? "";
  expect(await text({ n: inc(1) })).toBe(
    'update "public"."nodes" as t set "n" = t."n" + $1::integer where t."id" = $2',
  );
  expect(await text({ exact: inc("1") })).toBe(
    'update "public"."nodes" as t set "exact" = t."exact" + $1::bigint where t."id" = $2',
  );
  expect(await text({ nat: inc(1n) })).toBe(
    'update "public"."nodes" as t set "nat" = t."nat" + $1::bigint where t."id" = $2',
  );
  expect(await text({ seq: inc(1) })).toContain(" case when ");
  await db.nodes.insert({ id: 1, exact: String(MAX), nat: BigInt(MAX), n: 1 });
  await db.nodes.update({ where: { id: 1 }, set: { exact: inc("10") as never, nat: inc(10n) } });
  const row = await db.nodes.one({ where: { id: 1 } });
  expect(row?.exact).toBe((BigInt(MAX) + 10n).toString());
  expect(row?.nat).toBe(BigInt(MAX) + 10n);
});
