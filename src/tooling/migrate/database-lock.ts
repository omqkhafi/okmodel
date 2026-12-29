/**
 * One advisory lock for the database apply is writing.
 *
 * Advisory locks are per database, so the key does not include the target
 * name. Apply, push, baseline, and resolve already took a lock. Seed, roles
 * apply, and partitions maintain take this same lock. `decision:one-apply-lock-per-database-and-every-writer-takes-it`.
 */

import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { APPLY_APPLICATION } from "./lock-wait.js";

/** Advisory lock key. One value for every writer on this database. */
export const DATABASE_LOCK_KEY = "okm";

/** `application_name` values that name a command in OKM1522. */
export const LOCK_COMMAND = {
  baseline: "okm migrate baseline",
  resolve: "okm migrate resolve",
  seed: "okm seed",
  roles: "okm roles apply",
  partitions: "okm partitions maintain",
} as const;

/**
 * Runs one statement. A driver connection and `postgres` both fit.
 */
export type LockRunner = (text: string, params: readonly string[]) => Promise<unknown>;

/**
 * The apply lock key.
 *
 * @returns `okm`
 */
export function lockKey(): string {
  return DATABASE_LOCK_KEY;
}

/**
 * Adapts a reserved driver connection to {@link LockRunner}.
 *
 * @param connection - Connection that stays open while the lock is held
 * @returns A runner for {@link lockDatabase}
 */
export function driverLock(connection: DriverConnection): LockRunner {
  return (text, params) => connection.execute(text, params);
}

/**
 * Takes the database apply lock, or throws OKM1522.
 *
 * The message names the holder when its `application_name` is an okm
 * command. The session name `okm apply` is reported as `okm migrate apply`,
 * which is also what push uses.
 *
 * @param run - Statement runner on the connection that should hold the lock
 */
export async function lockDatabase(run: LockRunner): Promise<void> {
  const result = await run("select pg_try_advisory_lock(hashtext($1))", [lockKey()]);
  if (held(firstCell(result))) return;
  const holder = commandOf(await holderName(run));
  const summary =
    holder === undefined
      ? "Another command holds the apply lock for this database."
      : `${holder} holds the apply lock for this database.`;
  throw new OkmError("OKM1522", summary, {
    kind: "conflict",
    fix: {
      summary:
        "Wait for that command to finish. Do not start another writer against this database.",
    },
  });
}

/**
 * Releases the database apply lock on the connection that took it.
 *
 * @param run - Statement runner on the connection that holds the lock
 */
export async function unlockDatabase(run: LockRunner): Promise<void> {
  await run("select pg_advisory_unlock(hashtext($1))", [lockKey()]);
}

function held(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

function firstCell(result: unknown): unknown {
  const rows = Array.isArray(result)
    ? result
    : typeof result === "object" && result !== null && "rows" in result
      ? (result as { rows: readonly unknown[] }).rows
      : [];
  const row = rows[0];
  if (Array.isArray(row)) return row[0];
  if (typeof row === "object" && row !== null) return Object.values(row)[0];
  return undefined;
}

async function holderName(run: LockRunner): Promise<string | undefined> {
  // `pg_locks` lists the whole cluster, and another database holds this same key.
  const result = await run(
    `select a.application_name
     from pg_locks l
     join pg_stat_activity a on a.pid = l.pid
     where l.locktype = 'advisory'
       and l.database = (select oid from pg_database where datname = current_database())
       and l.granted
       and l.objsubid = 1
       and l.classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid
       and l.objid = (hashtext($1)::bigint & 4294967295)::oid
       and a.pid <> pg_backend_pid()
     limit 1`,
    [lockKey()],
  );
  const name = firstCell(result);
  return typeof name === "string" ? name : undefined;
}

function commandOf(application: string | undefined): string | undefined {
  if (application === undefined) return undefined;
  const name = application.trim();
  if (name.length === 0) return undefined;
  if (name === APPLY_APPLICATION) return "okm migrate apply";
  if (name.startsWith("okm ")) return name;
  return undefined;
}
