/**
 * `watch()` and `partition()` are values the app imports.
 *
 * The table option holds the value. The value carries the compiler and the
 * runner, and the core calls them without importing the feature modules. These
 * tests cover: each accepted form (the catalog hash and planned SQL are those of
 * 0.11), the refusal of each old plain-data form, a value made in another
 * module, and two apps in one process, one with a feature and one without.
 */

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { serializeCatalog } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { watch } from "../src/runtime/pg/watch.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { partitioned, watched } from "./fixtures/feature-values/declared.js";
import { fixClock } from "./fixtures/feature-values/record.js";
import { build, PARTITION_FORMS, WATCH_FORMS } from "./fixtures/feature-values/forms.js";

const root = join(import.meta.dir, "fixtures/feature-values");
const recorded = JSON.parse(readFileSync(join(root, "hashes.json"), "utf8")) as Record<
  string,
  { catalog: string; plan: string }
>;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const wrap = {
  watch: (arg: unknown) => watch(arg as never),
  partition: (arg: unknown) => partition(arg as never),
};

for (const form of [...WATCH_FORMS, ...PARTITION_FORMS]) {
  test(`form: ${form.name} keeps the catalog hash and the planned SQL of 0.11`, () => {
    const restore = fixClock("2026-06-15T12:00:00Z");
    try {
      const app = schema({ casing: "snake", tables: [build(form, wrap) as never] });
      const plan = planMigration({
        before: catalog([]),
        after: app.catalog,
        schema: "public",
        name: "forms",
      });
      expect({
        catalog: sha(serializeCatalog(app.catalog)),
        plan: sha(plan.steps.map((step) => step.sql).join("\n;\n")),
      }).toEqual(recorded[form.name] as never);
    } finally {
      restore();
    }
  });
}

/** What the refusal must say: the import to add and the call to write. */
function refusal(options: Record<string, unknown>): OkmError {
  try {
    schema({ tables: [table("things", { id: t.integer().primaryKey() }, options as never)] });
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("the old form was not refused");
}

test("refusal: `watch: true` names the import and the call", () => {
  const error = refusal({ watch: true });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain("`watch: true` is no longer an option");
  expect(error.message).toContain('import `watch` from "okmodel/pg/watch"');
  expect(error.message).toContain("`watch: watch()`");
});

test("refusal: `watch: { push: false }` names the import and the call", () => {
  const error = refusal({ watch: { push: false } });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain("`watch: { ... }` is no longer an option");
  expect(error.message).toContain("`watch: watch({ ... })`");
});

test("refusal: `watch: { feed }` names the import and the call", () => {
  const error = refusal({ watch: { feed: { keep: "7d" } } });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain('"okmodel/pg/watch"');
});

test("refusal: `partition: { by: range }` names the import and the call", () => {
  const error = refusal({
    primaryKey: ["id"],
    partition: { by: "range", key: "id", every: "1000", from: "0", ahead: 1 },
  });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain("`partition: { ... }` is no longer an option");
  expect(error.message).toContain('import `partition` from "okmodel/pg/partition"');
  expect(error.message).toContain("`partition: partition({ ... })`");
});

test("refusal: `partition: { by: hash }` and the external and list forms are refused", () => {
  for (const option of [
    { by: "hash", key: "id", count: 4 },
    { by: "range", key: "id", children: "external" },
    { by: "list", key: "id" },
  ]) {
    expect(refusal({ primaryKey: ["id"], partition: option }).code).toBe("OKM1948");
  }
});

test("refusal: a feature option that is neither the old data nor a value is refused too", () => {
  expect(refusal({ watch: false }).code).toBe("OKM1948");
  expect(refusal({ watch: "yes" }).code).toBe("OKM1948");
  expect(refusal({ partition: 1 }).code).toBe("OKM1948");
});

test("refusal: a value of the other feature is refused on the wrong option", () => {
  expect(refusal({ watch: partition({ by: "hash", key: "id", count: 2 }) }).code).toBe("OKM1948");
  expect(refusal({ partition: watch() }).code).toBe("OKM1948");
});

test("refusal: an uncalled `watch` says it was not called, and does not print its source", () => {
  const error = refusal({ watch });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain("`watch` was passed a function that was not called");
  expect(error.message).toContain("`watch: watch()`");
  expect(error.message).not.toContain("function watch");
  expect(error.message).not.toContain("~feature");
  expect(error.fix?.summary).toContain("Call it");
});

test("refusal: `watch: null` says null and gives the one-line fix", () => {
  const error = refusal({ watch: null });
  expect(error.code).toBe("OKM1948");
  expect(error.message).toContain("`watch` was passed null");
  expect(error.message).not.toContain("watch({ ... })");
  expect(error.fix?.summary).toContain("leave the option out");
});

test("refusal: a feature value in the other slot names what it is", () => {
  const swapped = refusal({
    watch: partition({ by: "hash", key: "id", count: 2 }),
  });
  expect(swapped.message).toContain("`watch` was passed a partition() value");
  expect(swapped.message).not.toContain("watch: { ... }");
  expect(swapped.fix?.summary).toContain("belongs on the `partition` option");
  const other = refusal({ primaryKey: ["id"], partition: watch() });
  expect(other.message).toContain("`partition` was passed a watch() value");
  expect(other.message).toContain("`partition: partition({ ... })`");
});

test("refusal: a hand-built value with the mark and no members is refused at schema()", () => {
  for (const option of ["watch", "partition"] as const) {
    const error = refusal({
      primaryKey: ["id"],
      [option]: { "~feature": option },
    });
    expect(error.code).toBe("OKM1948");
    expect(error.message).toContain(`\`${option}\` was passed an object marked \`${option}\``);
    expect(error.message).toContain(`${option}()`);
  }
  // A value that has some members is still refused: every member the core calls must be there.
  const half = { ...watch(), until: undefined };
  expect(refusal({ watch: half }).code).toBe("OKM1948");
  expect(
    refusal({
      primaryKey: ["id"],
      partition: {
        ...partition({ by: "hash", key: "id", count: 2 }),
        fields: "id",
      },
    }).code,
  ).toBe("OKM1948");
});

test("`partitions` without `partition()` is OKM1932 and names the call", () => {
  const app = schema({
    tables: [
      table("things", { id: t.integer().primaryKey() }, { partitions: { a: { default: true } } }),
    ],
  });
  let error: unknown;
  try {
    void app.catalog;
  } catch (caught) {
    error = caught;
  }
  expect((error as OkmError).code).toBe("OKM1932");
  expect((error as OkmError).message).toContain("partitions without partition");
});

test("`watch(true)`, `watch()` and `watch({ push: false })` make values; other arguments are OKM1060", () => {
  expect(watch()).toMatchObject({ "~feature": "watch", push: true });
  expect(watch(true)).toMatchObject({ push: true });
  expect(watch({ push: false })).toMatchObject({ push: false });
  expect(() => watch({ push: true } as never)).toThrow(OkmError);
  expect(() => watch({ extra: 1 } as never)).toThrow(OkmError);
  expect(() => watch({ feed: { retain: "7d" } } as never)).toThrow(OkmError);
  expect(() => watch([] as never)).toThrow(OkmError);
});

test("a value made in another module compiles, plans, and runs", async () => {
  const app = schema({ tables: [watched, partitioned] });
  const names = app.catalog.objects.map(
    (object) => `${object.kind}:${(object.identity as { name?: string }).name}`,
  );
  expect(names).toContain("trigger:okm_watch_insert");
  expect(
    app.catalog.objects.find(
      (object) =>
        object.kind === "table" && (object.identity as { name?: string }).name === "events",
    )?.definition,
  ).toMatchObject({ partition: { method: "hash", count: 2 } });
  expect(app.model.orders?.watch?.feed).toEqual({ keep: "7d" });
  expect(app.model.events?.partitionKey).toEqual(["tenantId"]);
  const plan = planMigration({
    before: catalog([]),
    after: app.catalog,
    schema: "public",
    name: "declared",
  });
  const sql = plan.steps.map((step) => step.sql).join("\n");
  expect(sql).toContain("partition by hash");
  expect(sql).toContain("partition of");
  await withClient("PGlite", app, async (db) => {
    let runs = 0;
    const sub = db.orders.watch(() => {
      runs += 1;
    });
    await sub.run();
    await db.orders.insert({ id: 1, status: "open" });
    expect(runs).toBeGreaterThan(0);
    await sub.stop();
  });
});

test("two apps in one process: the app without the feature has no watch and is not touched", async () => {
  const withWatch = schema({
    tables: [
      table("orders", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() }),
    ],
  });
  const without = schema({
    tables: [table("orders", { id: t.integer().primaryKey(), status: t.text() })],
  });
  await withClient("PGlite", withWatch, async (left) => {
    await withClient("PGlite", without, async (right) => {
      expect(typeof left.orders.watch).toBe("function");
      expect(typeof left.orders.until).toBe("function");
      expect("watch" in right.orders).toBe(false);
      expect("until" in right.orders).toBe(false);
      let runs = 0;
      const sub = left.orders.watch(() => {
        runs += 1;
      });
      await sub.run();
      const before = runs;
      await right.orders.insert({ id: 1, status: "open" });
      expect(runs).toBe(before);
      await left.orders.insert({ id: 1, status: "open" });
      await sub.run();
      expect(runs).toBeGreaterThan(before);
      await sub.stop();
    });
  });
  expect(without.catalog.objects.some((object) => object.kind === "trigger")).toBe(false);
  expect(withWatch.catalog.objects.some((object) => object.kind === "trigger")).toBe(true);
});

test("two apps in one process: one partitioned, one plain", () => {
  const split = schema({
    tables: [
      table(
        "events",
        { id: t.integer(), tenantId: t.integer() },
        {
          primaryKey: ["id", "tenantId"],
          partition: partition({ by: "hash", key: "tenantId", count: 2 }),
        },
      ),
    ],
  });
  const plain = schema({ tables: [table("events", { id: t.integer(), tenantId: t.integer() })] });
  const part = (app: typeof split | typeof plain) =>
    app.catalog.objects.find((object) => object.kind === "table")?.definition;
  expect(part(split)).toMatchObject({ partition: { method: "hash", count: 2 } });
  expect(part(plain)).not.toHaveProperty("partition");
  expect(plain.model.events?.partitionKey).toBeUndefined();
});

test("`db.watch(channel)` needs a table that calls watch() and says how to add one", async () => {
  const bare = schema({ tables: [table("users", { id: t.integer().primaryKey() })] });
  await withClient("PGlite", bare, async (db) => {
    let error: unknown;
    try {
      db.watch("cache_users", () => undefined);
    } catch (caught) {
      error = caught;
    }
    expect((error as OkmError).code).toBe("OKM1948");
    expect((error as OkmError).fix?.summary).toContain("watch({ push: false })");
  });
  const quiet = schema({
    tables: [table("users", { id: t.integer().primaryKey() }, { watch: watch({ push: false }) })],
  });
  await withClient("PGlite", quiet, async (db) => {
    let calls = 0;
    const sub = db.watch("cache_users", () => {
      calls += 1;
    });
    await sub.run();
    expect(calls).toBe(1);
    await sub.stop();
  });
});
