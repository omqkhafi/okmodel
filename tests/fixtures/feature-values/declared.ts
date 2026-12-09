/**
 * A table declared in a module that is not the schema's module.
 *
 * `watch()` and `partition()` are called here. The schema in the test imports
 * only the table. The values carry what the core needs, so nothing is looked up
 * by module or by name.
 */

import { table, t } from "../../../src/dialects/pg/index.js";
import { partition } from "../../../src/dialects/pg/partition.js";
import { watch } from "../../../src/runtime/pg/watch.js";

/** A watched table with a feed. */
export const watched = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch({ feed: { keep: "7d" } }) },
);

/** A hash-partitioned table. */
export const partitioned = table(
  "events",
  { id: t.integer(), tenantId: t.integer(), body: t.text() },
  {
    primaryKey: ["id", "tenantId"],
    partition: partition({ by: "hash", key: "tenantId", modulus: 2 }),
  },
);
