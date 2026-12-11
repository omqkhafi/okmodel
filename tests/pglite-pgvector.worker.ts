/**
 * Child process for `pglite-pgvector.test.ts`, run under Bun from source.
 *
 * A resolve hook watches `@electric-sql/pglite-pgvector`. `missing` makes the import fail, as when
 * the package is not installed. `count` runs a schema without `vector`, then one with it, and
 * prints how many times the package was loaded after each. The parent checks the JSON line.
 */

import { readFileSync } from "node:fs";

import { open } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import { index, schema, t, table } from "../src/dialects/pg/index.js";
import { testing } from "../src/tooling/testing/index.js";

const mode = process.argv[2];
let loaded = 0;

Bun.plugin({
  name: "watch-pglite-pgvector",
  setup(build) {
    if (mode === "missing") {
      build.module("@electric-sql/pglite-pgvector", () => {
        throw new Error("Cannot find package '@electric-sql/pglite-pgvector'");
      });
      return;
    }
    build.onLoad({ filter: /pglite-pgvector[\\/]dist[\\/]index\.js$/ }, ({ path }) => {
      loaded += 1;
      return { contents: readFileSync(path, "utf8"), loader: "js" };
    });
  },
});

const trgm = pgTrgm();
const plain = schema({
  tables: [
    table(
      "docs",
      { id: t.id(), body: t.text() },
      { indexes: (c) => [index(c.body.ops(trgm.ops.gin)).using("gin")] },
    ),
  ],
  extensions: [trgm],
});
const vec = pgvector();
const withVector = schema({
  tables: [table("docs", { id: t.id(), embedding: vec.vector(3) })],
  extensions: [vec],
});

async function applyTo(app: typeof plain | typeof withVector): Promise<void> {
  const harness = await testing(open(), { schema: app });
  await harness.close();
}

if (mode === "missing") {
  try {
    await applyTo(withVector);
    console.log(JSON.stringify({ outcome: "applied", loaded }));
  } catch (error) {
    console.log(
      JSON.stringify({
        outcome: "failed",
        okm: error instanceof OkmError,
        code: error instanceof OkmError ? error.code : undefined,
        kind: error instanceof OkmError ? error.kind : undefined,
        message: error instanceof Error ? error.message : String(error),
        fix: error instanceof OkmError ? error.fix : undefined,
        loaded,
      }),
    );
  }
} else {
  await applyTo(plain);
  const afterPlain = loaded;
  await applyTo(withVector);
  console.log(JSON.stringify({ afterPlain, afterVector: loaded }));
}
