/**
 * Compatibility check used only when the catalog hashes differ.
 *
 * Ahead by expand is compatible. Ahead by a contract step, or behind, fails
 * closed (OKM1520). The class is the value stored in `okm_history`.
 */

import type { DriverPool, ExecuteOptions } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { AHEAD_CONTRACT, BEHIND_CONTRACT, BEHIND_EXPAND, HISTORY_COLUMNS } from "./compat-words.js";
import { quoteSchema } from "./namespace.js";
import { historySql } from "./server-check.js";

/** One applied migration, in history order. */
export type DriftMigration = {
  readonly id: string;
  readonly catalogHash: string;
  /** True when every stored step class is `expand`. */
  readonly expand: boolean;
};

/** How far the database and the app have diverged. */
export type DriftVerdict =
  | { readonly state: "ok" }
  | { readonly state: "ahead by contract"; readonly migrationId: string }
  | { readonly state: "behind by expand"; readonly migrationId: string }
  | { readonly state: "behind by contract"; readonly migrationId: string }
  | { readonly state: "behind"; readonly migrationId: string };

/**
 * Classifies a hash mismatch from stored history classes.
 *
 * @param codeHash - Hash of the code's catalog
 * @param recordedHash - Hash stored in `okm_meta`
 * @param migrations - Applied migrations, oldest first
 * @returns `ok` when the database is ahead by expand only
 */
export function driftVerdict(
  codeHash: string,
  recordedHash: string,
  migrations: readonly DriftMigration[],
): DriftVerdict {
  const codeAt = indexOfHash(migrations, codeHash);
  const recordedAt = indexOfHash(migrations, recordedHash);
  if (codeAt >= 0 && recordedAt >= codeAt) {
    for (let index = codeAt + 1; index <= recordedAt; index += 1) {
      const migration = migrations[index];
      if (migration !== undefined && migration.expand !== true) {
        return { state: "ahead by contract", migrationId: migration.id };
      }
    }
    return { state: "ok" };
  }
  if (codeAt >= 0 && recordedAt >= 0 && recordedAt < codeAt) {
    const next = migrations[recordedAt + 1];
    if (next !== undefined) {
      return {
        state: next.expand ? "behind by expand" : "behind by contract",
        migrationId: next.id,
      };
    }
  }
  if (recordedAt >= 0) {
    const at = migrations[recordedAt];
    if (at !== undefined) return { state: "behind", migrationId: at.id };
  }
  const last = migrations.at(-1);
  return { state: "behind", migrationId: last?.id ?? "" };
}

/**
 * Reads history and throws OKM1520 when the database is not expand-ahead.
 *
 * A role that may not read the history gets OKM1825 with the missing grant: nothing is known
 * about the schema then.
 *
 * @param pool - The connection `connect` already opened
 * @param codeHash - Hash of the code's catalog
 * @param recordedHash - Hash from the startup query
 * @param options - The call's cancellation and deadline
 * @param namespace - Schema that stores `okm_history`. `public` stays unqualified
 */
export async function assertDrift(
  pool: DriverPool,
  codeHash: string,
  recordedHash: string,
  options: ExecuteOptions | undefined,
  namespace = "public",
): Promise<void> {
  let rows: readonly (readonly (string | null)[])[];
  try {
    const result = await pool.execute(historySql(namespace), undefined, options);
    rows = result.rows;
  } catch (error) {
    if (Reflect.get(Object(error), "sqlstate") === "42501") throw unreadable(namespace, error);
    throw gapError({ state: "behind", migrationId: "" }, error);
  }
  const verdict = driftVerdict(codeHash, recordedHash, groupMigrations(rows));
  if (verdict.state === "ok") return;
  throw gapError(verdict);
}

/** The connected role lacks the grant `okm migrate apply` gives the roles in the config. */
function unreadable(namespace: string, cause: unknown): OkmError {
  const history = `${quoteSchema(namespace)}."okm_history"`;
  return new OkmError(
    "OKM1825",
    `The connected role lacks SELECT (${HISTORY_COLUMNS}) on ${history}, so connect() cannot read which migrations ran after this app was built.`,
    {
      kind: "forbidden",
      cause,
      fix: {
        summary: `Run okm migrate apply when the role is in roles in okmodel.config.ts. Otherwise run, as the owner of the table: GRANT SELECT (${HISTORY_COLUMNS}) ON ${history} TO <role>;`,
      },
    },
  );
}

function indexOfHash(migrations: readonly DriftMigration[], hash: string): number {
  let found = -1;
  for (let index = 0; index < migrations.length; index += 1) {
    if (migrations[index]?.catalogHash === hash) found = index;
  }
  return found;
}

/**
 * Groups history rows. `expand` is false when any stored class is not expand.
 *
 * The class column is used as stored. Nothing plans the SQL again.
 */
function groupMigrations(rows: readonly (readonly (string | null)[])[]): DriftMigration[] {
  const grouped: DriftMigration[] = [];
  for (const row of rows) {
    const id = row[0];
    const stepClass = row[1];
    const hash = row[2];
    if (id == null || stepClass == null || hash == null) continue;
    const expand = stepClass === "expand";
    const last = grouped.at(-1);
    if (last !== undefined && last.id === id) {
      grouped[grouped.length - 1] = {
        id,
        catalogHash: hash,
        expand: last.expand && expand,
      };
      continue;
    }
    grouped.push({ id, catalogHash: hash, expand });
  }
  return grouped;
}

function gapError(
  verdict: Exclude<DriftVerdict, { readonly state: "ok" }>,
  cause?: unknown,
): OkmError {
  const named = verdict.migrationId;
  const phrase =
    verdict.state === "ahead by contract"
      ? `${AHEAD_CONTRACT} migration ${named}`
      : verdict.state === "behind by expand"
        ? `${BEHIND_EXPAND} migration ${named}`
        : verdict.state === "behind by contract"
          ? `${BEHIND_CONTRACT} migration ${named}`
          : named.length > 0
            ? `behind the app at migration ${named}: the app's catalog belongs to a migration that is not applied or not on disk`
            : "behind the app";
  const fix =
    verdict.state === "ahead by contract"
      ? `Deploy a release that includes ${named}. A contract step cannot be undone, so an older release cannot run against this database, and there is no down migration. To go back, write a forward migration.`
      : named.length > 0
        ? verdict.state === "behind"
          ? "Apply pending migrations with okm migrate apply, or change the deploy order. If none is pending, the .okm catalog is stale: run okm build."
          : `Apply ${named}, or change the deploy order.`
        : "Apply migrations, or change the deploy order.";
  return new OkmError("OKM1520", `The database is ${phrase}.`, {
    ...(cause === undefined ? {} : { cause }),
    fix: { summary: fix },
  });
}
