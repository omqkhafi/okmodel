/**
 * Work the login may only do as the migration role.
 *
 * A `noinherit` member of the migration role holds none of its rights until `set role`. The
 * scratch schema a view is reprinted in and the ledger the role owns are refused to it. Every
 * such piece of work goes through here: it runs as the login, and once more as the migration
 * role when the login is refused. A login that can do the work itself sends the same
 * statements as before. Nothing is granted and no owner changes.
 */

import { OkmError } from "../../contracts/error.js";
import { quoteIdent } from "../../dialects/pg/quote.js";

/** Runs one statement on the session the work uses. */
type Run = (sql: string) => PromiseLike<unknown>;

/** Refusals of work that already ran as the migration role. */
const final = new WeakSet<Error>();

/** Marks `error` as one {@link orAsRole} throws as it is: a second attempt would change nothing. */
export function notAsRole<E extends Error>(error: E): E {
  final.add(error);
  return error;
}

/**
 * Runs `own`, and `as` with the migration role when `own` is refused (SQLSTATE 42501).
 *
 * @param role - Migration role. Omitted when the config names none
 * @param own - The work as the session is
 * @param as - The same work as `role`, from the start. `own` left nothing behind
 * @returns What the attempt that ran returns. A role the login cannot take keeps the first refusal
 */
export async function orAsRole<T>(
  role: string | undefined,
  own: () => Promise<T>,
  as: (role: string) => Promise<T>,
): Promise<T> {
  try {
    return await own();
  } catch (error) {
    if (role === undefined || !denied(error)) throw error;
    if (error instanceof Error && final.has(error)) throw error;
    try {
      return await as(role);
    } catch (again) {
      if (/permission denied to set role|^role ".*" does not exist/.test(messageOf(again))) {
        throw error;
      }
      throw again;
    }
  }
}

/**
 * {@link orAsRole} on one session, which has no role set when this is called.
 *
 * The role is reset afterwards, also when `work` throws. A CREATE on the database that both
 * the login and the role lack is named with the grant.
 *
 * @param run - Runs one statement on the session `work` uses
 * @param role - Migration role. Omitted when the config names none
 * @param work - Reads and scratch work, which may run twice
 * @returns What `work` returns
 */
export async function asMigrationRole<T>(
  run: Run,
  role: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await orAsRole(role, work, async (name) => {
      await run(`set role ${quoteIdent(name)}`);
      try {
        return await work();
      } finally {
        await run("reset role");
      }
    });
  } catch (error) {
    throw (await refusedCreate(run, role, error)) ?? error;
  }
}

/**
 * {@link asMigrationRole} for a write: `work` runs in one transaction, so a refused attempt
 * leaves nothing behind and the next one starts over. `work` opens no transaction of its own.
 *
 * @param run - Runs one statement on the session `work` uses
 * @param role - Migration role. Omitted when the config names none
 * @param work - The writes that commit together
 */
export async function writeAsMigrationRole(
  run: Run,
  role: string | undefined,
  work: () => Promise<void>,
): Promise<void> {
  await asMigrationRole(run, role, async () => {
    await run("begin");
    try {
      await work();
      await run("commit");
    } catch (error) {
      try {
        await run("rollback");
      } catch {
        // The first failure is the one to report.
      }
      throw error;
    }
  });
}

/** The refusal when no role of this session may create a schema, with the grant that fixes it. */
async function refusedCreate(
  run: Run,
  role: string | undefined,
  error: unknown,
): Promise<OkmError | undefined> {
  const database = /^permission denied for database (.+)$/.exec(messageOf(error))?.[1];
  if (database === undefined) return undefined;
  const login = firstCell(await run("select session_user::text as login"));
  const who =
    role === undefined || role === login
      ? `the login ${login} has no`
      : `neither the login ${login} nor the migration role ${role} has`;
  return new OkmError(
    "forbidden",
    `okm creates a scratch schema, and ${who} CREATE on database ${database}.`,
    {
      cause: error,
      fix: {
        summary: `As the owner of the database or a superuser, run: grant create on database ${quoteIdent(database)} to ${quoteIdent(login)};`,
      },
    },
  );
}

/** The one value of a one-row result, from a driver (`rows` of cells) or postgres.js (objects). */
function firstCell(result: unknown): string {
  const rows = (result as { rows?: unknown }).rows ?? result;
  const row = (rows as readonly object[])[0];
  return row === undefined ? "" : String(Object.values(row)[0]);
}

/** The server's message, on a driver error or the cause of one that wraps it. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

/** SQLSTATE 42501, on a driver error or one that wraps it. */
function denied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; sqlstate?: unknown; cause?: unknown };
  return record.code === "42501" || record.sqlstate === "42501" || denied(record.cause);
}
