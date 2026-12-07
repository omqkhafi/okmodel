/**
 * What every rule `v` returns carries.
 *
 * The core holds a rule on the table model and calls these two members. It
 * never imports `okmodel/validate`, so the engine is in the graph of an app
 * that declares a rule, and in no other.
 */

import type { ValidateFeature } from "../../contracts/feature.js";
import { loadFeatureRefusal } from "../../dialects/pg/catalog-load.js";
import { prepare } from "./engine.js";

/** The handle members 0.11 had, by the member that carried them. */
const REMOVED = {
  insert: ["check", "validate", "pick", "omit", "strip", "~standard", "jsonSchema"],
  update: ["check", "validate", "pick", "omit", "strip", "~standard", "jsonSchema"],
} as const;

/**
 * Installs members on the table handle that refuse the removed ones.
 *
 * They are not enumerable, so the guard's wrapper does not copy them and a
 * `for in` over the handle does not list them.
 *
 * @param api - The table handle
 * @param table - Table name
 */
function refuseRemoved(api: Record<string, unknown>, table: string): void {
  for (const [method, members] of Object.entries(REMOVED)) {
    const target = api[method];
    if (typeof target !== "function") continue;
    for (const member of members) {
      Object.defineProperty(target, member, {
        configurable: true,
        get: () =>
          loadFeatureRefusal().refuseFeatureOption(
            `Table ${table} (${method}.${member})`,
            "handle",
            undefined,
          ),
      });
    }
  }
}

/** The members of a rule that the core calls. */
export const CARRY: Pick<ValidateFeature, "~feature" | "prepare" | "handle"> = {
  "~feature": "validate",
  prepare: prepare as ValidateFeature["prepare"],
  handle: refuseRemoved,
};
