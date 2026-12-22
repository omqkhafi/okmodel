/**
 * The client `connect({ readOnly })` opens.
 *
 * Three parts, installed only when `readOnly` is set. The pool under every wrapper runs each unit in
 * a `READ ONLY` transaction. The table and client methods that write are refused before SQL
 * (OKM1711). The startup check refuses a login or a view role that could write (OKM1712) or that
 * row-level security does not bind (OKM1707).
 * See decision:a-read-only-client-runs-every-unit-read-only.
 */

import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import { commitAndClear } from "../commit-clear.js";
import { executeAsRole } from "../tenancy/as-role.js";
import { RlsRoleError } from "../tenancy/role-error.js";
import { streamHeld } from "../tenancy/scope-pool.js";

/** Why {@link ReadOnlyRoleError} refused. */
export type ReadOnlyRoleReason = "role-writable" | "login-writable" | "remote";

/** What a read-only client carries on its session. */
export type ReadOnly = {
  /** The view role `readOnly: { role }` named. */
  readonly role?: string;
  /** Wraps the client's own pool, so every unit on it is `READ ONLY`. */
  readonly pool: (inner: DriverPool) => DriverPool;
  /** Select-list items the startup check appends. */
  readonly columns: string;
  /** Reads those items from the end of the check's row and refuses. */
  readonly assert: (row: readonly (string | null)[], endpoint: string) => void;
  /** Runs the check alone, for a schema whose tenancy has no check of its own. Cached. */
  readonly check: (pool: DriverPool, role: string | undefined) => Promise<void>;
  /** True once a check saw that the login reaches `dblink` or `postgres_fdw`. */
  readonly remote: () => boolean;
  /** OKM1711 for one operation. */
  readonly refused: (operation: string) => OkmError;
  /** Replaces the methods of a finished table handle that write. */
  readonly table: (api: Record<string, unknown>, reject: (error: unknown) => unknown) => void;
};

const WRITES = ["update", "delete", "sync", "move", "archive", "restore", "refresh", "until"];

/**
 * OKM1711. The client is read-only and nothing was sent.
 *
 * @param operation - The refused call, which `fields().operation` also holds
 */
export function refusedWrite(operation: string): OkmError {
  return new OkmError("OKM1711", `This client is read-only, so ${operation} is refused.`, {
    kind: "forbidden",
    fields: { operation },
    fix: { summary: "Use a client opened without readOnly to write. Read with this one." },
  });
}

const ROLE_TEXT: Readonly<Record<ReadOnlyRoleReason, readonly [string, string]>> = {
  "role-writable": [
    "The view role of a read-only client can write",
    "Revoke the write privileges named from the view role. Give it SELECT, as the reporting role has.",
  ],
  "login-writable": [
    "The login of a read-only client can write",
    "Revoke the write privileges named from the login and PUBLIC. Grant a writing role to the login WITH INHERIT FALSE.",
  ],
  remote: [
    "The login of a read-only client can execute dblink or postgres_fdw functions, which write through a second connection",
    "Revoke EXECUTE on those functions from PUBLIC and from the login and every role it is a member of.",
  ],
};

/**
 * OKM1712. A read-only client's role could still change data.
 */
export class ReadOnlyRoleError extends OkmError {
  readonly reason: ReadOnlyRoleReason;

  /**
   * @param reason - Which check failed
   * @param detail - The privileges held, or empty
   * @param endpoint - Endpoint that answered
   */
  constructor(reason: ReadOnlyRoleReason, detail: string, endpoint: string) {
    const [message, fix] = ROLE_TEXT[reason];
    super("OKM1712", `${message}${detail === "" ? "" : `: ${detail}`}. Endpoint ${endpoint}.`, {
      kind: "forbidden",
      fieldReason: reason,
      fields: { reason },
      fix: { summary: fix },
    });
    this.name = "OkmError";
    this.reason = reason;
  }
}

/**
 * The write privileges `who` holds on the catalog's relations and their schemas' sequences.
 *
 * `has_*_privilege` counts a grant to the role, to PUBLIC, and through a role it inherits.
 */
function writable(who: string, refs: string): string {
  const tables = `select okm_c.relname || ' (' || okm_p.priv || ')' as held from okm_rels join pg_class okm_c on okm_c.oid = okm_rels.id cross join (values ('insert'), ('update'), ('delete'), ('truncate')) okm_p(priv) where case when okm_p.priv in ('insert', 'update') then has_any_column_privilege(${who}, okm_c.oid, okm_p.priv) else has_table_privilege(${who}, okm_c.oid, okm_p.priv) end`;
  const sequences = `select okm_s.relname || ' (' || okm_p.priv || ')' from pg_class okm_s cross join (values ('usage'), ('update')) okm_p(priv) where okm_s.relkind = 'S' and okm_s.relnamespace in (select okm_c.relnamespace from okm_rels join pg_class okm_c on okm_c.oid = okm_rels.id) and case when okm_s.relkind = 'S' then has_sequence_privilege(${who}, okm_s.oid, okm_p.priv) else false end`;
  // A partition takes a write of its own, so it is checked beside its parent.
  const rels = `with okm_named as (select to_regclass(okm_n.ref) as id from unnest(${refs}) okm_n(ref)), okm_rels as (select id from okm_named where id is not null union select okm_t.relid from okm_named, pg_partition_tree(okm_named.id) okm_t)`;
  return `coalesce((${rels} select string_agg(okm_w.held, ', ' order by okm_w.held) from (${tables} union all ${sequences}) okm_w), '')`;
}

/** Whether `who` may act as the owner of a catalog table. */
function owns(who: string, refs: string): string {
  return `exists (select 1 from unnest(${refs}) okm_n(ref) join pg_class okm_c on okm_c.oid = to_regclass(okm_n.ref) where okm_c.relkind in ('r', 'p') and pg_has_role(${who}, okm_c.relowner, 'usage'))::text`;
}

/**
 * `dblink` and `postgres_fdw` functions a role the login can reach may execute. The login counts, and
 * so does every role it could switch to inside one `SELECT`.
 */
const REMOTE = `exists (select 1 from pg_proc okm_f join pg_depend okm_d on okm_d.classid = 'pg_proc'::regclass and okm_d.objid = okm_f.oid and okm_d.deptype = 'e' join pg_extension okm_e on okm_e.oid = okm_d.refobjid join pg_roles okm_m on pg_has_role(session_user, okm_m.oid, 'member') where okm_e.extname in ('dblink', 'postgres_fdw') and (okm_f.proname like 'dblink%' or okm_f.proname like 'postgres\\_fdw%') and has_function_privilege(okm_m.oid, okm_f.oid, 'execute') and has_schema_privilege(okm_m.oid, okm_f.pronamespace, 'usage'))::text`;

/** How many items {@link readOnlyColumns} adds. */
const WIDTH = 10;

function readOnlyColumns(refs: readonly string[]): string {
  const list = `array[${refs.map((ref) => quoteLiteral(ref)).join(", ")}]::text[]`;
  const login = (column: string): string =>
    `(select ${column}::text from pg_roles where rolname = session_user)`;
  return `, ${login("rolsuper")}, ${login("rolbypassrls")}, ${owns("session_user", list)}, r.rolsuper::text, r.rolbypassrls::text, ${owns("current_user", list)}, ${writable("current_user", list)}, ${writable("session_user", list)}, ${REMOTE}, (current_user <> session_user)::text`;
}

function readRole(value: unknown): string | undefined {
  if (value === true) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue("connect()", "the option `readOnly`", value, "Pass true, or { role }.");
  }
  closedKeys("connect({ readOnly })", value, ["role"]);
  const role = (value as { readonly role?: unknown }).role;
  if (typeof role !== "string" || role.length === 0) {
    refuseValue(
      "connect({ readOnly })",
      "the option `role`",
      role,
      "Pass the SQL name of the reporting role.",
    );
  }
  return role;
}

/**
 * Builds the read-only state of one client.
 *
 * @param value - `true`, or `{ role }`
 * @param model - The connected schema's tables
 * @returns What the client keeps on its session
 * @throws OkmError OKM1120 for another value
 */
export function openReadOnly(
  value: unknown,
  model: Readonly<Record<string, { readonly ref: string }>>,
): ReadOnly {
  const role = readRole(value);
  const columns = readOnlyColumns(Object.values(model).map((table) => table.ref));
  let remote = false;
  let checked: Promise<void> | undefined;
  const assert = (row: readonly (string | null)[], endpoint: string): void => {
    const [
      loginSuper,
      loginBypass,
      loginOwns,
      viewSuper,
      viewBypass,
      viewOwns,
      viewWrites,
      loginWrites,
      reaches,
      switched,
    ] = row.slice(-WIDTH);
    if (loginSuper === "true") throw new RlsRoleError("superuser", endpoint);
    if (loginOwns === "true") throw new RlsRoleError("owner", endpoint);
    // A BYPASSRLS login reads nothing with it: every unit runs as the view role.
    if (role === undefined && loginBypass === "true") {
      throw new RlsRoleError("bypassrls", endpoint);
    }
    if (viewSuper === "true") throw new RlsRoleError("superuser", endpoint);
    if (viewBypass === "true") throw new RlsRoleError("bypassrls", endpoint);
    if (viewOwns === "true") throw new RlsRoleError("owner", endpoint);
    if (switched === "true" && viewWrites !== "") {
      throw new ReadOnlyRoleError("role-writable", viewWrites ?? "", endpoint);
    }
    if (loginWrites !== "") {
      throw new ReadOnlyRoleError("login-writable", loginWrites ?? "", endpoint);
    }
    remote ||= reaches === "true";
  };
  return {
    ...(role !== undefined ? { role } : {}),
    pool: readOnlyPool,
    columns,
    assert,
    check(pool, as) {
      checked ??= executeAsRole(
        pool,
        `select 1${columns} from pg_roles r where r.rolname = current_user`,
        as,
      )
        .then((result) => {
          assert(result.rows[0] ?? [], "primary");
        })
        .catch((error: unknown) => {
          checked = undefined;
          throw error;
        });
      return checked;
    },
    remote: () => remote,
    refused: refusedWrite,
    table(api, reject) {
      if (typeof api.insert === "function") {
        api.insert = (_data: unknown, options?: { readonly onConflict?: unknown }) =>
          reject(refusedWrite(options?.onConflict === undefined ? "insert" : "upsert"));
      }
      for (const name of WRITES) {
        if (typeof api[name] === "function") api[name] = () => reject(refusedWrite(name));
      }
      // A subscription cannot hold a refusal, so `watch` throws at the call.
      if (typeof api.watch === "function") {
        api.watch = () => {
          throw refusedWrite("watch");
        };
      }
    },
  };
}

/**
 * `BEGIN` as a read-only one. A transaction that names no isolation level reads one snapshot.
 */
function readOnlyText(text: string): string {
  if (!/^begin\b/i.test(text) || /\bread only\b/i.test(text)) return text;
  return /\bisolation\b/i.test(text)
    ? `${text} READ ONLY`
    : `${text} ISOLATION LEVEL REPEATABLE READ READ ONLY`;
}

function readOnlyConnection(conn: DriverConnection): DriverConnection {
  return Object.create(conn, {
    execute: {
      value: (text: string, params?: readonly WireValue[], options?: ExecuteOptions) =>
        conn.execute(readOnlyText(text), params, options),
    },
    batch: {
      value: (statements: readonly Statement[], options?: ExecuteOptions) =>
        conn.batch(statements, options),
    },
    release: { value: () => conn.release() },
  }) as DriverConnection;
}

/** A pool whose every unit is one `READ ONLY` transaction on a connection of `inner`. */
function readOnlyPool(inner: DriverPool): DriverPool {
  if (inner.reserve === undefined) {
    throw new OkmError("OKM1111", "readOnly needs a driver that can reserve a connection.", {
      fix: { summary: "Use a Postgres driver that supports interactive transactions." },
    });
  }
  const reserve = async (): Promise<DriverConnection> => readOnlyConnection(await inner.reserve!());
  const unit = async <T>(run: (conn: DriverConnection) => Promise<T>): Promise<T> => {
    const conn = await reserve();
    try {
      await conn.execute("begin read only");
      const result = await run(conn);
      await commitAndClear(conn);
      return result;
    } catch (error) {
      await conn.execute("rollback").catch(() => undefined);
      throw error;
    } finally {
      await conn.release();
    }
  };
  // Own copies of the pool's members, so a spread of this pool keeps them. The prototype keeps the rest.
  return Object.assign(Object.create(inner) as DriverPool, inner, {
    reserve,
    execute: (text: string, params?: readonly WireValue[], options?: ExecuteOptions) =>
      unit((conn) => conn.execute(text, params, options)),
    batch: (statements: readonly Statement[], options?: ExecuteOptions) =>
      unit(async (conn) => {
        const results: ExecuteResult[] = [];
        for (const statement of statements) {
          results.push(await conn.execute(statement.text, statement.params, options));
        }
        return results;
      }),
    stream: (text: string, params?: readonly WireValue[]) =>
      (async function* () {
        const conn = await reserve();
        try {
          yield* streamHeld(conn, text, params, { text: "select 1" });
        } finally {
          await conn.release();
        }
      })(),
    listen: undefined,
  }) as DriverPool;
}
