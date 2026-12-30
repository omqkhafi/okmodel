/** The tenancy record line `okm check` prints. */

import postgres from "postgres";

import type { AnyTable } from "../../dialects/pg/table.js";
import type { BuiltSchema } from "../../dialects/pg/schema.js";
import { driverUrl } from "./driver-url.js";
import { finishQuiet } from "./lost.js";
import { readTenancyRecord, sameTenancyRecord, tenancyRecordOf } from "./tenancy-record.js";

/**
 * Says when the database has no tenancy record, or one the schema no longer matches.
 *
 * A schema without tenancy says nothing.
 *
 * @param url - Target URL
 * @param built - The schema the command loaded
 * @param namespace - Catalog schema that holds `okm_meta`
 * @returns Zero or one information line
 */
export async function tenancyRecordNotes(
  url: string,
  built: BuiltSchema<readonly AnyTable[]>,
  namespace: string,
  role?: string,
): Promise<readonly string[]> {
  if (built.tenancy === undefined) return [];
  const sql = postgres(driverUrl(url), {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => {},
  });
  try {
    const stored = await readTenancyRecord((text) => sql.unsafe(text), namespace, role);
    const declared = tenancyRecordOf(built);
    // A role that cannot read the record has nothing to compare.
    if (stored.state === "none" || stored.state === "denied") return [];
    if (stored.state === "record" && sameTenancyRecord(stored.record, declared)) return [];
    const state = stored.state === "missing" ? "is missing" : "differs from the schema";
    return [
      `The tenancy record in okm_meta ${state}, so okm pull cannot read this schema's tenancy. okm migrate apply writes it.`,
    ];
  } finally {
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
}
