/**
 * What `readSql()` and `writeSql()` share: the options they read, the rule for a tenancy that filters
 * in the client, and the send of one unit. Loaded with the first call of either.
 */

import type {
  DriverConnection,
  ExecuteOptions,
  ExecuteResult,
  Statement,
} from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import { unitRunner } from "../commit-clear.js";
import { refuseHatch } from "../tenancy/refuse.js";
import { mapScopeError } from "../tenancy/scope-pool.js";

const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 100_000;

/** The commands `writeSql()` runs. */
export const WRITE_COMMANDS: ReadonlySet<string> = new Set(["insert", "update", "delete", "merge"]);

/**
 * Holds a typed-in text to `unscoped(reason)` where the client filters the tenant.
 *
 * A column or composite tenancy cannot filter a text. A text also names its own tables, so one table
 * declared `unscoped: false` closes the call for the schema. Under `rlsTenancy` the database holds
 * both rules, and this is not called.
 *
 * @param call - `readSql()` or `writeSql()`
 * @param verb - What the call does to every tenant
 * @param tenancy - The schema's tenancy
 * @param unscoped - The reason `unscoped()` was given
 * @throws OKM1702 on a client that is not `unscoped(reason)`, OKM1703 when a table is closed
 */
export function vetUnscoped(
  call: string,
  verb: "read" | "write",
  tenancy: object,
  unscoped: string | undefined,
): void {
  if (unscoped === undefined) {
    throw new OkmError(
      "OKM1702",
      `${call} runs typed-in SQL, which cannot be held to one tenant.`,
      {
        fix: {
          summary: `Call ${call} on unscoped(reason) to ${verb} every tenant, or use rlsTenancy, so the database filters the statement.`,
        },
      },
    );
  }
  const [table] = (tenancy as { readonly closed?: ReadonlySet<string> }).closed ?? [];
  if (table === undefined) return;
  refuseHatch(
    `Table ${table} is declared unscoped: false, and ${call} could ${verb} it.`,
    `${verb === "read" ? "Read" : "Write"} other tables with the table API, or use rlsTenancy, so the database holds the rule.`,
    { hatch: "unscoped" },
    table,
  );
}

/**
 * Runs the unit's statements, in one round trip where the driver can. A refused prelude maps as it
 * does on every scoped unit. The caller rolls back.
 *
 * @param conn - The reserved connection
 * @param statements - `begin`, the prelude, and the rest
 * @param prelude - The prelude, at index 1 of `statements`
 * @param options - Deadline
 * @returns One result per statement
 */
export async function sendUnit(
  conn: DriverConnection,
  statements: readonly Statement[],
  prelude: Statement,
  options: ExecuteOptions | undefined,
): Promise<readonly ExecuteResult[]> {
  let failed = -1;
  try {
    const run = unitRunner(conn);
    if (run !== undefined) {
      return await run(statements, options, false, (index) => {
        failed = index;
      });
    }
    const results: ExecuteResult[] = [];
    for (const [index, statement] of statements.entries()) {
      failed = index;
      results.push(await conn.execute(statement.text, statement.params, options));
    }
    return results;
  } catch (error) {
    if (failed === 1) mapScopeError(prelude, error);
    throw error;
  }
}

/** The text, when it is one. */
export function readText(call: string, text: unknown): string {
  if (typeof text !== "string" || text.trim() === "") {
    refuseValue(call, "the statement", text, "Pass one SQL statement.");
  }
  return text;
}

/** Refuses options that are not an object, or that hold a key the call does not take. */
export function readOptions(
  call: string,
  options: unknown,
  keys: readonly string[],
  fix: string,
): asserts options is object {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(call, "the options", options, fix);
  }
  closedKeys(call, options, keys);
}

/** The option `limit`, 1000 when absent. */
export function readLimit(call: string, options: unknown): number {
  const limit = (options as { readonly limit?: unknown } | undefined)?.limit;
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_LIMIT) {
    refuseValue(call, "the option `limit`", limit, "Pass an integer from 1 to 100000.");
  }
  return limit as number;
}
