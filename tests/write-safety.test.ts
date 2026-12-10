/**
 * A where with no effective predicate is the same as `{}` (D210).
 *
 * Reads still match every row. `delete` and `update` are OKM1102.
 * `.all(reason)` stays the way to name that on purpose.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError, safe } from "../src/contracts/error.js";
import { t, eq, has, many, not, or, schema, table } from "../src/dialects/pg/index.js";
import { tag } from "../src/dialects/pg/operators.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { effectivePredicate } from "../src/runtime/predicate.js";
import { app as archiveApp } from "./archive-schema.js";

const NOTE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";

const comments = table("comments", {
  id: t.id({ supplied: true }),
  noteId: t.uuid().references("notes"),
  body: t.text(),
});

const notes = table(
  "notes",
  { id: t.id({ supplied: true }), title: t.text() },
  { relations: { comments: many("comments", "noteId") } },
);

const app = schema({ casing: "snake", tables: [notes, comments], defaults: { time: "temporal" } });

const pool = {
  capabilities: {
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: () => Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

function client() {
  return connect(pool, { schema: app });
}

async function codeOf(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a refusal");
}

test("QA-C1: an undefined key in a write where is OKM1129", async () => {
  const db = client();
  await db.connected;
  const deleted = await codeOf(() => db.notes.delete({ where: { id: undefined } as never }));
  expect(deleted.code).toBe("OKM1129");
  expect(deleted.message).toContain("notes");
  expect(deleted.message).toContain("where.id");
  const updated = await codeOf(() =>
    db.notes.update({ where: { id: undefined, title: undefined } as never, set: { title: "x" } }),
  );
  expect(updated.code).toBe("OKM1129");
  const listed = await codeOf(() =>
    db.notes.update([{ where: { title: undefined } as never, set: { title: "x" } }]),
  );
  expect(listed.code).toBe("OKM1129");
  const empty = await codeOf(() => db.notes.delete({ where: {} }));
  expect(empty.code).toBe("OKM1102");
  const kept = await db.notes.delete({}).all("reset notes").sql();
  expect(kept.statements[0]?.text.includes("where true")).toBe(false);
  const one = await db.notes.update({ where: { id: NOTE }, set: { title: "next" } }).sql();
  expect(one.statements[0]?.text).toContain('"id" = ');
});

test("QA-C1: find drops an undefined key; one and exists refuse it", async () => {
  const db = client();
  await db.connected;
  const empty = db.notes.find({ where: {}, limit: 1 }).sql();
  const missing = db.notes.find({ where: { id: undefined, title: undefined }, limit: 1 }).sql();
  if (empty instanceof Promise || missing instanceof Promise) {
    throw new Error("a read without include plans synchronously");
  }
  expect(empty.text.includes("where")).toBe(false);
  expect(missing.text).toContain("where true");
  const oneEmpty = db.notes.one({ where: {} }).sql();
  if (oneEmpty instanceof Promise) throw new Error("one() planned asynchronously");
  expect(oneEmpty.text.includes("where")).toBe(false);
  const oneMissing = await codeOf(() => db.notes.one({ where: { id: undefined } }).sql());
  expect(oneMissing.code).toBe("OKM1129");
  const existsMissing = await codeOf(() => db.notes.exists({ where: { id: undefined } }).sql());
  expect(existsMissing.code).toBe("OKM1129");
});

test("QA-H1: an or() branch with no predicate is OKM1121", async () => {
  const db = client();
  await db.connected;
  const cases: [ReturnType<typeof or>, string][] = [
    [or([{}]), "OKM1121"],
    [or([{ id: undefined }]), "OKM1129"],
    [or([{ id: NOTE }, {}]), "OKM1121"],
  ];
  for (const [where, writeCode] of cases) {
    const read = await codeOf(() => db.notes.find({ where: where as never, limit: 1 }).sql());
    expect(read.code).toBe("OKM1121");
    expect(read.message).toContain("or() branch is empty");
    const write = await codeOf(() => db.notes.delete({ where: where as never }));
    expect(write.code).toBe(writeCode);
    if (writeCode === "OKM1121") expect(write.message).toContain("or() branch is empty");
  }
  const none = db.notes.find({ where: or([]), limit: 1 }).sql();
  if (none instanceof Promise) throw new Error("or([]) planned asynchronously");
  expect(none.text).toContain("where false");
  const nested = await codeOf(() =>
    db.notes.find({ where: { comments: has(or([{}])) } as never, limit: 1 }).sql(),
  );
  expect(nested.code).toBe("OKM1121");
  const kept = db.notes.find({ where: or([{ title: "a" }, { title: "b" }]), limit: 1 }).sql();
  if (kept instanceof Promise) throw new Error("or planned asynchronously");
  expect(kept.text).toContain(" or ");
});

test("QA-M4: or() without one array is OKM1121", async () => {
  const spread = or as (left: unknown, right?: unknown) => unknown;
  for (const run of [
    () => spread({ id: NOTE }, { title: "a" }),
    () => spread([{ id: NOTE }], { title: "b" }),
    () => (or as () => unknown)(),
    () => spread("nope"),
  ]) {
    const error = await codeOf(run);
    expect(error.code).toBe("OKM1121");
    expect(error.message).toContain("Pass an array: or([a, b])");
  }
  const db = client();
  await db.connected;
  const planned = await codeOf(() =>
    db.notes.find({ where: tag("or", { id: NOTE }) as never, limit: 1 }).sql(),
  );
  expect(planned.code).toBe("OKM1121");
  expect(planned.message).toContain("Pass an array: or([a, b])");
  expect(planned.message.includes("false")).toBe(false);
});

test("QA-M2: unknown update keys and swapped tx options are OKM1120", async () => {
  const db = client();
  await db.connected;
  const timeout = await codeOf(() =>
    db.notes.update({ where: { id: NOTE }, set: { title: "x" }, timeout: 5 } as never).sql(),
  );
  expect(timeout.code).toBe("OKM1120");
  expect(timeout.message).toContain("does not accept the option `timeout`");
  expect(timeout.fix?.summary).toContain("signal, timeout, and validate go in the second argument");
  const typo = await codeOf(() =>
    db.notes.update({ where: { id: NOTE }, set: { title: "x" }, retruning: ["id"] } as never),
  );
  expect(typo.code).toBe("OKM1120");
  expect(typo.message).toContain("does not accept the option `retruning`");
  expect(typo.fix?.summary).toContain("Accepted options: set, where");
  const swapped = await codeOf(() =>
    (db.tx as (fn: unknown, options: unknown) => Promise<unknown>)(async () => 1, { timeout: 5 }),
  );
  expect(swapped.code).toBe("OKM1120");
  expect(swapped.message).toContain("options go first: tx(options, fn)");
  const kept = await db.notes
    .update({ where: { id: NOTE }, set: { title: "x" } }, { timeout: 5 })
    .sql();
  expect(kept.statements[0]?.text).toContain('"id" = ');
});

test("QA-M11: a bad read option rejects the query", async () => {
  const db = client();
  await db.connected;
  const bad = { limt: 1 } as never;
  for (const run of [
    () => db.notes.find(bad),
    () => db.notes.one(bad),
    () => db.notes.count(bad),
  ]) {
    let sync = false;
    let query: Promise<unknown> & { catch: Promise<unknown>["catch"] };
    try {
      query = run() as Promise<unknown> & { catch: Promise<unknown>["catch"] };
    } catch {
      sync = true;
      throw new Error("the call threw before returning a query");
    }
    expect(sync).toBe(false);
    const settled = await safe(query);
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error.code).toBe("OKM1120");
      expect(settled.error.message).toContain("limt");
    }
    const caught = await query.catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(OkmError);
    expect((caught as OkmError).code).toBe("OKM1120");
  }
  const late: readonly (() => Promise<unknown>)[] = [
    () => db.notes.page(bad),
    () => db.notes.aggregate(bad),
  ];
  for (const run of late) {
    const query = run();
    const settled = await safe(query);
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect(settled.error.code).toBe("OKM1120");
  }
});

test("QA-H2: archive and restore refuse an undefined-only where", async () => {
  const db = connect(pool, { schema: archiveApp });
  await db.connected;
  const archived = await codeOf(() =>
    db.lists.archive({ where: { id: undefined } as never }).sql(),
  );
  expect(archived.code).toBe("OKM1129");
  const restored = await codeOf(() => db.lists.restore({ where: { name: undefined } as never }));
  expect(restored.code).toBe("OKM1129");
  const branch = await codeOf(() => db.lists.archive({ where: or([{}]) }));
  expect(branch.code).toBe("OKM1121");
  const every = await db.lists.archive({}).all("clear the inbox").sql();
  expect(every.statements[0]?.text.includes("and true")).toBe(false);
  expect(every.statements[0]?.text).toContain("archived_at");
});

test("QA-C1: an eq object value stays in the compiled where", async () => {
  const stamps = table("stamps", {
    id: t.id({ supplied: true }),
    createdAt: t.timestamptz(),
    day: t.date(),
    blob: t.bytea(),
    meta: t.jsonb(),
  });
  const stampsApp = schema({ casing: "snake", tables: [stamps], defaults: { time: "temporal" } });
  const db = connect(pool, { schema: stampsApp });
  await db.connected;
  const instant = Temporal.Instant.from("2020-01-02T03:04:05Z");
  const plain = Temporal.PlainDate.from("2020-02-29");
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const cases = [
    db.stamps.find({ where: { createdAt: eq(instant) }, limit: 1 }).sql(),
    db.stamps.count({ where: { day: eq(plain) } }).sql(),
    db.stamps.find({ where: { blob: eq(bytes) }, limit: 1 }).sql(),
    db.stamps.find({ where: { meta: eq({}) }, limit: 1 }).sql(),
    db.stamps.find({ where: { meta: eq({ a: 1 }) }, limit: 1 }).sql(),
    db.stamps.delete({ where: { day: eq(plain) } }).sql(),
    db.stamps.update({ where: { createdAt: eq(instant) }, set: { meta: { a: 1 } } }).sql(),
  ];
  for (const pending of cases) {
    const value = await pending;
    const text =
      "text" in value ? value.text : value.statements.map((statement) => statement.text).join("\n");
    const params = "params" in value ? value.params : value.statements[0]?.params;
    expect(text).toContain(" = ");
    expect(params?.length ?? 0).toBeGreaterThan(0);
  }
});

test("QA-C1: a bare object is a predicate, then OKM1121", async () => {
  const stamps = table("stamps", {
    id: t.id({ supplied: true }),
    createdAt: t.timestamptz(),
    day: t.date(),
    blob: t.bytea(),
    meta: t.jsonb(),
  });
  const db = connect(pool, {
    schema: schema({ casing: "snake", tables: [stamps], defaults: { time: "temporal" } }),
  });
  await db.connected;
  const instant = Temporal.Instant.from("2020-01-02T03:04:05Z");
  const plain = Temporal.PlainDate.from("2020-02-29");
  expect(effectivePredicate({ createdAt: instant })).toBe(true);
  expect(effectivePredicate({ day: plain })).toBe(true);
  expect(effectivePredicate({ blob: new Uint8Array([1]) })).toBe(true);
  expect(effectivePredicate({ meta: {} })).toBe(true);
  expect(effectivePredicate({ createdAt: eq(instant) })).toBe(true);
  expect(effectivePredicate({ meta: eq({}) })).toBe(true);
  expect(effectivePredicate({ title: tag("lt", 1) })).toBe(true);
  expect(effectivePredicate({ title: tag("inList", ["a"]) })).toBe(true);
  const bare = await codeOf(() => db.stamps.delete({ where: { day: plain } as never }).sql());
  expect(bare.code).toBe("OKM1121");
  const empty = await codeOf(() => db.stamps.delete({ where: { meta: {} } }).sql());
  expect(empty.code).toBe("OKM1121");
});

test("effective predicate ignores undefined through and, not, relations, and operators", () => {
  expect(effectivePredicate(undefined)).toBe(false);
  expect(effectivePredicate({})).toBe(false);
  expect(effectivePredicate({ id: undefined })).toBe(false);
  expect(effectivePredicate({ id: undefined, title: undefined })).toBe(false);
  expect(effectivePredicate({ id: NOTE, title: undefined })).toBe(true);
  expect(effectivePredicate(tag("and", [{ id: undefined }, { title: undefined }]))).toBe(false);
  expect(effectivePredicate(tag("and", [{ id: undefined }, { title: "next" }]))).toBe(true);
  expect(effectivePredicate(tag("and", []))).toBe(false);
  expect(effectivePredicate(not(undefined))).toBe(false);
  expect(effectivePredicate(not(null))).toBe(true);
  expect(effectivePredicate({ title: not("x") })).toBe(true);
  expect(effectivePredicate({ title: not(undefined) })).toBe(true);
  expect(effectivePredicate({ day: Temporal.PlainDate.from("2020-02-29") })).toBe(true);
  expect(effectivePredicate({ createdAt: Temporal.Instant.from("2020-01-02T03:04:05Z") })).toBe(
    true,
  );
  expect(effectivePredicate({ meta: {} })).toBe(true);
  expect(effectivePredicate({ blob: new Uint8Array([1]) })).toBe(true);
  expect(effectivePredicate({ comments: has({}) })).toBe(true);
  expect(effectivePredicate({ comments: has({ body: undefined }) })).toBe(true);
  expect(effectivePredicate({ comments: undefined })).toBe(false);
  expect(effectivePredicate({ title: eq("next") })).toBe(true);
  expect(effectivePredicate({ title: eq(undefined) })).toBe(true);
});
