/**
 * Prints the catalog hash and the planned SQL hash of every form, as JSON.
 *
 * Run on 0.11 with `OKM_FORMS=old` it records `hashes.json`. The same file runs
 * the value forms with `OKM_FORMS=new`. The clock is fixed so a rule's window
 * does not move.
 */

import { createHash } from "node:crypto";

import { serializeCatalog } from "../../../src/contracts/catalog/document.js";
import { catalog } from "../../../src/contracts/catalog/build.js";
import { schema } from "../../../src/dialects/pg/index.js";
import { planMigration } from "../../../src/tooling/migrate/plan.js";
import { build, PARTITION_FORMS, WATCH_FORMS } from "./forms.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Fixes `Temporal.Now.instant()` so a rule expands the same children on every run. */
export function fixClock(iso: string): () => void {
  const now = (globalThis as unknown as { Temporal: { Now: { instant: () => unknown }; Instant: { from: (text: string) => unknown } } })
    .Temporal;
  const original = Object.getOwnPropertyDescriptor(now.Now, "instant");
  Object.defineProperty(now.Now, "instant", { value: () => now.Instant.from(iso), configurable: true });
  return () => {
    if (original !== undefined) Object.defineProperty(now.Now, "instant", original);
  };
}

if (import.meta.main) {
  const mode = process.env.OKM_FORMS ?? "old";
  const wrap =
    mode === "old"
      ? { watch: (arg: unknown) => arg, partition: (arg: unknown) => arg }
      : {
          watch: (await import("../../../src/runtime/pg/watch.js")).watch as (arg: unknown) => unknown,
          partition: (await import("../../../src/dialects/pg/partition.js")).partition as (arg: unknown) => unknown,
        };
  fixClock("2026-06-15T12:00:00Z");
  const out: Record<string, { catalog: string; plan: string }> = {};
  for (const form of [...WATCH_FORMS, ...PARTITION_FORMS]) {
    const app = schema({ casing: "snake", tables: [build(form, wrap) as never] });
    const plan = planMigration({
      before: catalog([]),
      after: app.catalog,
      schema: "public",
      name: "forms",
    });
    out[form.name] = {
      catalog: sha(serializeCatalog(app.catalog)),
      plan: sha(plan.steps.map((step) => step.sql).join("\n;\n")),
    };
  }
  console.log(JSON.stringify(out, null, 2));
}
