/**
 * A named watch on `unscoped()` under `rlsTenancy`, on PGlite through `testing()`, which connects as
 * a role the policies apply to (decision:unscoped-under-rls-writes-the-feed-and-global-tables).
 */

import { expect, test } from "bun:test";
import { open } from "../src/adapters/pg/pglite.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { rlsTenancy } from "../src/runtime/tenancy/rls.js";
import { testing } from "../src/tooling/testing/index.js";

const ACME = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const GLOBEX = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";

const built = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [
    table("docs", { id: t.integer().primaryKey() }, { watch: watch({ feed: { keep: "1d" } }) }),
  ],
});

type Change = { readonly op: string; readonly tenant?: Record<string, unknown> };

test("on PGlite one unscoped subscription gets every tenant's changes, each with its tenant", async () => {
  const harness = await testing(open(), { schema: built });
  try {
    const db = harness.db as any;
    const got: Change[] = [];
    const errors: unknown[] = [];
    const sub = db
      .unscoped("cdc")
      .docs.watch(
        "all",
        { from: From.now, onError: (error: unknown) => errors.push(error) },
        (changes: readonly Change[]) => got.push(...changes),
      );
    await sub.run();
    await db.for({ tenantId: ACME }).docs.insert({ id: 1 });
    await db.for({ tenantId: GLOBEX }).docs.insert({ id: 2 });
    await sub.run();
    expect(errors).toEqual([]);
    expect(got.map((change) => change.tenant?.["tenantId"])).toEqual([ACME, GLOBEX]);
    await sub.stop();
  } finally {
    await harness.close();
  }
}, 60_000);
