/**
 * pgvector on PGlite (decision:pglite-loads-pgvector-on-demand).
 *
 * `testing()` with a PGlite driver installs `vector` from `@electric-sql/pglite-pgvector`, a
 * devDependency here, and the query forms run on the real wasm database. The missing-package and
 * no-vector cases run in a child process that watches the package.
 */

import { expect, test } from "bun:test";

import { loadPgvector } from "../src/adapters/pg/pglite-pgvector.js";
import { open } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { testing } from "../src/tooling/testing/index.js";

const vec = pgvector();
const docs = table(
  "docs",
  { id: t.id(), body: t.text(), embedding: vec.vector(3) },
  {
    indexes: (column) => [
      vec.hnsw(column.embedding, { metric: "cosine", m: 16, efConstruction: 64 }),
    ],
  },
);
const app = schema({ tables: [docs], extensions: [vec] });
const query = [1, 0, 0];

test("testing() on PGlite installs pgvector and runs distance, within, nearest, and the hnsw index", async () => {
  const driver = await open();
  const harness = await testing(driver, { schema: app });
  try {
    await harness.db.docs.insert([
      { body: "far", embedding: [-1, 0, 0] },
      { body: "side", embedding: [0, 1, 0] },
      { body: "mid", embedding: [1, 1, 0] },
      { body: "near", embedding: [1, 0, 0] },
    ]);
    const ranked = await harness.db.docs.find({
      select: ["body", vec.distance("embedding", query, "cosine").as("distance")],
      orderBy: { embedding: vec.nearest(query, "cosine") },
      limit: 4,
    });
    expect(ranked.map((row) => row.body)).toEqual(["near", "mid", "side", "far"]);
    expect(ranked.map((row) => Number(row.distance.toFixed(6)))).toEqual([0, 0.292893, 1, 2]);

    const close = await harness.db.docs.find({
      select: ["body"],
      where: { embedding: vec.within(query, { metric: "cosine", max: 0.35 }) },
      orderBy: { embedding: vec.nearest(query, "cosine") },
      limit: 10,
    });
    expect(close).toEqual([{ body: "near" }, { body: "mid" }]);

    const index = await driver.execute(
      "select indexdef from pg_indexes where tablename = 'docs' and indexdef like '%hnsw%'",
    );
    expect(String(index.rows[0]?.[0])).toContain("USING hnsw (embedding vector_cosine_ops)");
    await driver.execute("set enable_seqscan = off");
    const plan = await driver.execute(
      "explain select id from docs order by embedding <=> '[1,0,0]' limit 2",
    );
    await driver.execute("reset enable_seqscan");
    expect(plan.rows.map((row) => String(row[0])).join("\n")).toContain("Index Scan using");
  } finally {
    await harness.close();
  }
});

async function child(mode: string): Promise<Record<string, unknown>> {
  const proc = Bun.spawn(["bun", "tests/pglite-pgvector.worker.ts", mode], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

test("a schema with vector and no pgvector package fails with OKM1946, not a driver error", async () => {
  const outcome = await child("missing");
  expect(outcome.outcome).toBe("failed");
  expect(outcome.okm).toBe(true);
  expect(outcome.code).toBe("OKM1946");
  expect(outcome.kind).toBe("invalid");
  expect(String(outcome.message)).toContain("@electric-sql/pglite-pgvector");
  expect(String(outcome.message)).not.toContain("is not available");
  expect(outcome.fix).toEqual({
    summary: "Install it with bun add @electric-sql/pglite-pgvector.",
  });
});

test("a schema without vector never imports the pgvector package, and one with it does", async () => {
  expect(await child("count")).toEqual({ afterPlain: 0, afterVector: 1 });
  // A cold process that starts PGlite twice: about 3 s alone, past 5 s on a loaded runner.
}, 30_000);

test("loadPgvector names the package when the import fails or has no bundle", async () => {
  for (const load of [
    () => Promise.reject(new Error("Cannot find package")),
    () => Promise.resolve({}),
  ]) {
    const error = await loadPgvector(load).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1946");
    expect((error as OkmError).fix.summary).toContain("bun add @electric-sql/pglite-pgvector");
  }
  const bundle = { name: "vector" };
  expect(await loadPgvector(() => Promise.resolve({ vector: bundle }))).toBe(bundle);
});
