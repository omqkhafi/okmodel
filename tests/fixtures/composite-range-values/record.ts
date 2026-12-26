/**
 * Prints the catalog hash and the planned SQL hash of every form, as JSON.
 *
 * In `hashes.json` the catalog hashes are those of 0.11, recorded there with `OKM_FORMS=old`: the
 * forms were built with `t.composite` and `t.range`. The plan hashes were recorded when types got
 * their schema, with `OKM_FORMS=new`, which builds the value forms.
 *
 * `range domain subtype` is the exception: both of its hashes were recorded again, because the
 * 0.11 catalog lacked the domain the range is over, so the plan never created `pos_int`.
 */

import { createHash } from "node:crypto";

import { serializeCatalog } from "../../../src/contracts/catalog/document.js";
import { catalog } from "../../../src/contracts/catalog/build.js";
import { schema, t } from "../../../src/dialects/pg/index.js";
import { planMigration } from "../../../src/tooling/migrate/plan.js";
import { ALL_FORMS, type Ctors } from "./forms.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The hash of the catalog and of the planned SQL for one list of tables. */
export function hashes(tables: readonly object[]): { catalog: string; plan: string } {
  const app = schema({ casing: "snake", tables: tables as never });
  const plan = planMigration({
    before: catalog([]),
    after: app.catalog,
    schema: "public",
    name: "forms",
  });
  return {
    catalog: sha(serializeCatalog(app.catalog)),
    plan: sha(plan.steps.map((step) => step.sql).join("\n;\n")),
  };
}

if (import.meta.main) {
  const mode = process.env.OKM_FORMS ?? "old";
  const old = t as unknown as { composite: Ctors["composite"]; range: Ctors["rangeType"] };
  const ctors: Ctors =
    mode === "old"
      ? { composite: old.composite, rangeType: old.range }
      : {
          composite: (await import("../../../src/dialects/pg/composite.js")).composite as never,
          rangeType: (await import("../../../src/dialects/pg/range-type.js")).rangeType as never,
        };
  const out: Record<string, { catalog: string; plan: string }> = {};
  for (const form of ALL_FORMS) out[form.name] = hashes(form.build(ctors));
  console.log(JSON.stringify(out, null, 2));
}
