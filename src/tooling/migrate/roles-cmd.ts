/**
 * `okm roles apply`, `set-password`, `status`, and `generate`.
 *
 * Passwords stay in the process. They are not written to a plan, a log, JSON,
 * or a file that git does not ignore. An existing role's password is not changed
 * by `apply`.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

import { open } from "../../adapters/pg/postgresjs.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import {
  normalizeRoles,
  type NormalizedRole,
  type RoleMembership,
} from "../../dialects/pg/role/config.js";
import type { DriverPool } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { driverLock, LOCK_COMMAND, lockDatabase, unlockDatabase } from "./database-lock.js";
import { driverUrl } from "./driver-url.js";
import { finishQuiet } from "./lost.js";
import type { MigrateConfig } from "./config.js";
import { detectPooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { durationPhrase, estimateMs } from "./weight.js";
import { ask } from "../prompt.js";
import { scramVerifier } from "./scram.js";
import {
  checkSchemaRequest,
  grantSchemaAccess,
  schemaFacts,
  type SchemaRequest,
} from "./roles-schema.js";

/** How one login attempt ended. `nologin`: no attempt, the role is `NOLOGIN`. */
export type LoginOutcome =
  | { readonly result: "ok" }
  | { readonly result: "wrong" }
  | { readonly result: "unknown"; readonly detail: string }
  | { readonly result: "pooler-username" }
  | { readonly result: "nologin" }
  | { readonly result: "skipped" };

/** What one membership row holds. */
export type MembershipOptions = {
  readonly role: string;
  readonly inherit: boolean;
  readonly set: boolean;
  readonly admin: boolean;
};

/** One role in `okm roles status --json`. No URL and no password. */
export type RoleStatus = {
  readonly key: string;
  readonly name: string;
  readonly scope: "managed" | "unmanaged";
  readonly exists: boolean;
  readonly attributes: Readonly<Record<string, string | boolean | number | null>>;
  readonly envSet: boolean;
  readonly login: LoginOutcome["result"];
  readonly loginDetail?: string;
  readonly memberships: readonly string[];
  /**
   * The options of each membership. PostgreSQL 15 holds none per membership: `inherit` is the
   * role's `INHERIT` attribute and `set` is true.
   */
  readonly membershipOptions?: readonly MembershipOptions[];
  readonly strict?: readonly string[];
  /** The migration and app roles: what the role holds on the configured schema. */
  readonly schema?: {
    readonly name: string;
    readonly owner: string;
    readonly privileges: readonly string[];
  };
  /** The same for each schema a table declares with `namespace`. Absent when no table does. */
  readonly namespaces?: readonly {
    readonly name: string;
    readonly owner: string;
    readonly privileges: readonly string[];
  }[];
};

const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Classifies one login error. There is no retry.
 *
 * @param error - The driver error
 * @param pooled - The shared detector said the URL is pooled
 * @returns The outcome
 */
export function classifyLogin(error: unknown, pooled: boolean): LoginOutcome {
  const code = readCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "28P01") return { result: "wrong" };
  if (code === "08P01" && /sasl/i.test(message)) return { result: "wrong" };
  if (code === "XX000" && /ENOIDENTIFIER/i.test(message)) return { result: "pooler-username" };
  if (pooled) return { result: "unknown", detail: "cannot verify through a pooler" };
  return { result: "unknown", detail: code ?? "the server did not accept the login" };
}

/**
 * Creates missing roles, aligns declared limits, and gives the migration and app roles their schema access.
 *
 * A role that exists and has `env` gets `LOGIN`. On PostgreSQL 15, a role whose memberships are all
 * `inherit: false` is `NOINHERIT`.
 *
 * Never sets a password on a role that exists. The migration role gets `CREATE`
 * and `USAGE` on the configured schema and the app role gets `USAGE`. Ownership
 * of the schema moves to the migration role only when the schema is owned by the
 * admin role or `pg_database_owner` and the flag or the terminal says so.
 *
 * @param config - Project config
 * @param adminEnv - Variable name holding the admin URL
 * @param flags - Password flags and `transferSchemaOwnership`
 * @param terminal - Whether stdin is a terminal
 * @param prompt - Asks one question. Tests pass a stub
 * @param namespaces - Schemas besides the configured one that tables declare with `namespace`.
 *   The migration role gets `USAGE` and `CREATE` on each. The app role's `USAGE` follows its grants
 * @returns Human text with no secret
 */
export async function applyRoles(
  config: MigrateConfig,
  adminEnv: string,
  flags: ApplyFlags,
  terminal: boolean,
  prompt?: (question: string) => Promise<string>,
  namespaces: readonly string[] = [],
): Promise<string> {
  const roles = requireRoles(config);
  const pool = open({ url: driverUrl(adminUrl(adminEnv), LOCK_COMMAND.roles), max: 2 });
  if (pool.reserve === undefined) {
    await pool.close();
    throw new OkmError("invalid", "The driver cannot reserve a connection.", {
      fix: { summary: "Roles apply needs a driver with interactive transactions." },
    });
  }
  const guard = await pool.reserve();
  let locked = false;
  try {
    await lockDatabase(driverLock(guard));
    locked = true;
    const version = await serverVersion(pool);
    assertMembershipVersion(roles, version);
    const request = schemaRequest(config, roles, adminEnv, flags, terminal, prompt);
    await checkSchemaRequest(pool, request);
    for (const name of namespaces) await checkSchemaRequest(pool, outsideRequest(request, name));
    if (version < 160000) await assertNoInheritCovers(pool, roles);
    await assertCanChange(pool, roles, version);
    const lines: string[] = [];
    for (const role of roles) {
      const exists = await roleExists(pool, role.name);
      if (exists) {
        await alignLimits(pool, role, version);
        lines.push(`exists ${role.name}`);
      } else {
        await createRole(pool, role, version, flags, terminal);
        lines.push(`created ${role.name}`);
      }
      // A created role needs neither, unless another database's run created it first.
      lines.push(...(await alignAttributes(pool, role, version, adminEnv)));
      lines.push(...(await grantMemberships(pool, role, version)));
    }
    let access = await grantSchemaAccess(pool, request);
    for (const name of namespaces) {
      access += await grantSchemaAccess(pool, outsideRequest(request, name));
    }
    return `${lines.join("\n")}\n${access}`;
  } finally {
    if (locked) await finishQuiet(() => unlockDatabase(driverLock(guard)));
    await finishQuiet(() => guard.release());
    await pool.close();
  }
}

/** The request for a schema a table declares. The app role's `USAGE` comes from its grants on the tables. */
function outsideRequest(request: SchemaRequest, schema: string): SchemaRequest {
  return { ...request, schema, app: "" };
}

function schemaRequest(
  config: MigrateConfig,
  roles: readonly NormalizedRole[],
  adminEnv: string,
  flags: ApplyFlags,
  terminal: boolean,
  prompt: ((question: string) => Promise<string>) | undefined,
): SchemaRequest {
  return {
    schema: config.namespace ?? "public",
    migrate: roles.find((entry) => entry.key === "migration")?.name ?? "",
    app: roles.find((entry) => entry.key === "app")?.name ?? "",
    transfer: flags.transferSchemaOwnership === true,
    // `terminal` says the CLI was not driven by a caller or `--json`. The question needs a person at stdin.
    terminal: terminal && (prompt !== undefined || process.stdin.isTTY === true),
    adminEnv,
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

/**
 * Sets one role's password from its URL. The only password change.
 *
 * @param config - Project config
 * @param roleKey - Config key or SQL name
 * @param adminEnv - Variable name holding the admin URL
 * @param flags - Password flags
 * @param terminal - Whether stdin is a terminal
 * @returns Human text with no secret
 */
export async function setRolePassword(
  config: MigrateConfig,
  roleKey: string,
  adminEnv: string,
  flags: PasswordFlags,
  terminal: boolean,
): Promise<string> {
  const roles = requireRoles(config);
  const role = roles.find((entry) => entry.key === roleKey || entry.name === roleKey);
  if (role === undefined) {
    throw new OkmError("OKM1911", `Role ${roleKey} is not in roles.`, {
      kind: "not_found",
      fix: { summary: "Pass a roles key." },
    });
  }
  if (role.env === undefined) {
    throw new OkmError("OKM1912", `Role ${role.name} has no env, so it has no password.`, {
      fix: { summary: "Set env to the variable that holds the role URL." },
    });
  }
  const pool = open({ url: adminUrl(adminEnv), max: 1 });
  try {
    if (!(await roleExists(pool, role.name))) {
      throw new OkmError(
        "OKM1911",
        `Role ${role.name} does not exist. Run \`okm roles apply\` first.`,
        {
          kind: "not_found",
          fix: { summary: "Run okm roles apply --admin-env <NAME>." },
        },
      );
    }
    const secret = await passwordFor(role, flags, terminal);
    await sendPassword(pool, role.name, secret.password, flags.plain === true);
    return `password set for ${role.name}\n`;
  } finally {
    await pool.close();
  }
}

/**
 * Reads roles. Managed roles are checked. Unmanaged roles are listed and do not change the exit code by themselves.
 *
 * @param config - Project config
 * @param url - Migration URL. Not printed
 * @param namespaces - Schemas besides the configured one that tables declare with `namespace`
 * @returns Status rows. `failed` is true when a managed role has an excess attribute
 */
export async function roleStatus(
  config: MigrateConfig,
  url: string,
  namespaces: readonly string[] = [],
): Promise<{ readonly rows: readonly RoleStatus[]; readonly failed: boolean }> {
  const roles = requireRoles(config);
  const pool = open({ url, max: 1 });
  try {
    const declared = new Set(roles.map((entry) => entry.name));
    const rows: RoleStatus[] = [];
    let failed = false;
    const schema = config.namespace ?? "public";
    for (const role of roles) {
      const row = await oneStatus(pool, role, true, schema, namespaces);
      if ((row.strict?.length ?? 0) > 0) failed = true;
      rows.push(row);
    }
    const extra = await pool.execute(
      "select rolname from pg_roles where rolname !~ '^pg_' order by rolname",
    );
    for (const line of extra.rows) {
      const name = String(line[0] ?? "");
      if (declared.has(name) || name.length === 0) continue;
      rows.push(await oneStatus(pool, { key: name, name }, false, schema, namespaces));
    }
    return { rows, failed };
  } finally {
    await pool.close();
  }
}

/**
 * Prints random role URLs. Refuses `--json` and a non-terminal without `--env-file`.
 *
 * @param config - Project config
 * @param flags - Output flags
 * @param terminal - Whether stdout is a terminal
 * @param cwd - Directory for the gitignore check
 * @returns Empty when the URLs went to stderr or a file. Never a secret on the return value
 */
export function generateRoles(
  config: MigrateConfig,
  flags: PasswordFlags,
  terminal: boolean,
  cwd: string,
): string {
  if (flags.json === true) {
    throw new OkmError("OKM1912", "okm roles generate does not print passwords as JSON.", {
      fix: { summary: "Drop --json, or pass --env-file." },
    });
  }
  const roles = requireRoles(config).filter((entry) => entry.env !== undefined);
  const lines = roles.map((entry) => {
    const password = generatedPassword();
    const user = entry.name;
    return `${entry.env}=postgres://${user}:${password}@127.0.0.1:5432/app`;
  });
  if (flags.envFile !== undefined) {
    writeIgnored(flags.envFile, `${lines.join("\n")}\n`, cwd);
    return `wrote ${roles.length} role URL${roles.length === 1 ? "" : "s"}\n`;
  }
  if (!terminal) {
    throw new OkmError("OKM1912", "okm roles generate needs a terminal, or --env-file.", {
      fix: { summary: "Pass --env-file <path> that git ignores." },
    });
  }
  process.stderr.write(`${lines.join("\n")}\n`);
  return `printed ${roles.length} role URL${roles.length === 1 ? "" : "s"} once\n`;
}

/** Flags of `roles apply`. */
export type ApplyFlags = PasswordFlags & {
  /** `--transfer-schema-ownership`. */
  readonly transferSchemaOwnership?: boolean;
};

/** Flags shared by the password commands. */
export type PasswordFlags = {
  readonly plain?: boolean;
  readonly acceptWeakPassword?: boolean;
  readonly generate?: boolean;
  readonly envFile?: string;
  readonly json?: boolean;
};

/**
 * One login, using the URL username exactly as written.
 *
 * @param url - Role URL. Not printed
 * @returns The outcome
 */
export async function probeLogin(url: string): Promise<LoginOutcome> {
  const hinted = detectPooler({ url });
  const pool = open({ url, max: 1 });
  let outcome: LoginOutcome;
  try {
    await pool.execute("select 1");
    outcome = { result: "ok" };
  } catch (error) {
    outcome = classifyLogin(error, hinted.pooled);
  } finally {
    await pool.close().catch(() => undefined);
  }
  if (outcome.result !== "unknown" || hinted.pooled) return outcome;
  const active = await resolvePooler(url).catch(() => hinted);
  if (!active.pooled) return outcome;
  return { result: "unknown", detail: "cannot verify through a pooler" };
}

/**
 * Doctor lines for the app role's settings and `statement_timeout`.
 *
 * @param pool - Migration connection
 * @param appRole - Application role name
 * @returns Lines, or an empty string
 */
export async function roleDoctorNotes(pool: DriverPool, appRole: string): Promise<string> {
  const settings = await pool.execute(
    `select unnest(s.setconfig) from pg_db_role_setting s
     join pg_roles r on r.oid = s.setrole
     where r.rolname = $1`,
    [appRole],
  );
  const lines = settings.rows.map(
    (row) =>
      `${String(row[0])} is set on ${appRole} and is not applied when the client switches role with SET ROLE`,
  );
  const timeout = await pool.execute("select current_setting('statement_timeout')");
  const shown = String(timeout.rows[0]?.[0] ?? "");
  const limit = timeoutMs(shown);
  if (shown.length > 0 && shown !== "0") {
    lines.push(
      `statement_timeout is ${shown}. A plan step whose duration estimate is larger than that is cancelled.`,
    );
  }
  if (limit !== undefined && limit > 0) {
    const sizes = await pool.execute(
      `select c.relname, c.reltuples::bigint from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')
         and c.reltuples > 0`,
    );
    for (const row of sizes.rows) {
      const name = String(row[0] ?? "");
      const count = Number(row[1] ?? 0);
      if (name.length === 0 || !Number.isFinite(count) || count <= 0) continue;
      for (const weight of ["blocking", "rewrite"] as const) {
        const ms = estimateMs(weight, count);
        if (ms <= limit) continue;
        lines.push(
          `A ${weight} step on ${name} is estimated at ${durationPhrase(ms)}, longer than statement_timeout ${shown}.`,
        );
      }
    }
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function timeoutMs(shown: string): number | undefined {
  const match = /^(\d+)\s*(ms|s|min|h)?$/i.exec(shown.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  if (unit === "ms") return amount;
  if (unit === "s") return amount * 1_000;
  if (unit === "min") return amount * 60_000;
  return amount * 3_600_000;
}

async function oneStatus(
  pool: DriverPool,
  role: {
    readonly key: string;
    readonly name: string;
    readonly env?: string;
    readonly bypassRls?: string;
  },
  managed: boolean,
  schema: string,
  namespaces: readonly string[],
): Promise<RoleStatus> {
  const found = await pool.execute(
    `select rolcanlogin, rolsuper, rolcreaterole, rolbypassrls, rolconnlimit, rolvaliduntil::text
     from pg_roles where rolname = $1`,
    [role.name],
  );
  const row = found.rows[0];
  const exists = row !== undefined;
  const attributes = exists
    ? {
        login: truth(row[0]),
        superuser: truth(row[1]),
        createRole: truth(row[2]),
        bypassRls: truth(row[3]),
        connectionLimit: Number(row[4]),
        validUntil: row[5] === null || row[5] === undefined ? null : String(row[5]),
      }
    : {};
  const memberships = exists ? await membershipNames(pool, role.name) : [];
  const version = exists ? await serverVersion(pool) : 0;
  const options = exists
    ? (await membershipOptions(pool, role.name, version)).map(({ known: _known, ...rest }) => rest)
    : undefined;
  let login: LoginOutcome = { result: "skipped" };
  if (managed && role.env !== undefined) {
    if (exists && attributes.login === false) login = { result: "nologin" };
    else if (process.env[role.env] !== undefined) {
      login = await probeLogin(process.env[role.env] ?? "");
    }
  }
  const strict: string[] = [];
  if (managed && exists) {
    if (attributes.superuser === true) strict.push("superuser");
    if (attributes.createRole === true) strict.push("createrole");
    if (attributes.bypassRls === true && role.bypassRls === undefined) strict.push("bypassrls");
    if (memberships.includes("neon_superuser")) strict.push("neon_superuser");
    // The migration role creates the tables, so it owns them. Any other managed role must not.
    const owned =
      role.key === "migration"
        ? { rows: [] }
        : await pool.execute(
            `select c.relname from pg_class c join pg_roles r on r.oid = c.relowner
             where r.rolname = $1 and c.relkind in ('r', 'p') limit 1`,
            [role.name],
          );
    if (owned.rows.length > 0) strict.push("owns a table");
  }
  const access =
    managed && exists && (role.key === "migration" || role.key === "app")
      ? await schemaFacts(pool, schema, role.name)
      : undefined;
  const outside: {
    readonly name: string;
    readonly owner: string;
    readonly privileges: readonly string[];
  }[] = [];
  if (managed && exists && (role.key === "migration" || role.key === "app")) {
    for (const name of namespaces) {
      const held = await schemaFacts(pool, name, role.name);
      if (held.exists) outside.push({ name, owner: held.owner, privileges: held.privileges });
    }
  }
  return {
    key: role.key,
    name: role.name,
    scope: managed ? "managed" : "unmanaged",
    exists,
    attributes,
    envSet:
      role.env !== undefined && process.env[role.env] !== undefined && process.env[role.env] !== "",
    login: login.result,
    ...(login.result === "unknown" || login.result === "pooler-username"
      ? {
          loginDetail:
            login.result === "pooler-username"
              ? "pooler username form (role.projectref)"
              : login.detail,
        }
      : {}),
    memberships,
    ...(options !== undefined ? { membershipOptions: options } : {}),
    ...(managed && strict.length > 0 ? { strict } : {}),
    ...(access?.exists === true
      ? { schema: { name: schema, owner: access.owner, privileges: access.privileges } }
      : {}),
    ...(outside.length > 0 ? { namespaces: outside } : {}),
  };
}

async function createRole(
  pool: DriverPool,
  role: NormalizedRole,
  version: number,
  flags: PasswordFlags,
  terminal: boolean,
): Promise<void> {
  await assertCanCreate(pool);
  const login = role.env !== undefined;
  let password: string | undefined;
  if (login) {
    const secret = await passwordFor(role, flags, terminal);
    password = flags.plain === true ? secret.password : scramVerifier(secret.password);
  }
  const attrs = [
    login ? "login" : "nologin",
    "nosuperuser",
    "nocreatedb",
    "nocreaterole",
    role.bypassRls !== undefined ? "bypassrls" : "nobypassrls",
    ...(version < 160000 && inheritsNothing(role) ? ["noinherit"] : []),
  ].join(" ");
  try {
    if (password === undefined) {
      await pool.execute(`create role ${quoteIdent(role.name)} with ${attrs}`);
    } else {
      const built = await pool.execute(
        "select format('create role %I with %s password %L', $1::text, $2::text, $3::text)",
        [role.name, attrs, password],
      );
      await pool.execute(String(built.rows[0]?.[0] ?? ""));
    }
  } catch (error) {
    if (readCode(error) === "42710") return;
    throw error;
  }
  if (role.connectionLimit !== undefined || role.validUntil !== undefined) {
    await alignLimits(pool, role, version);
  }
}

async function alignLimits(pool: DriverPool, role: NormalizedRole, version: number): Promise<void> {
  if (!limited(role)) return;
  await assertCanAlter(pool, role.name, version);
  if (role.connectionLimit !== undefined) {
    await pool.execute(
      `alter role ${quoteIdent(role.name)} connection limit ${String(role.connectionLimit)}`,
    );
  }
  if (role.validUntil !== undefined) {
    const built = await pool.execute(
      "select format('alter role %I valid until %L', $1::text, $2::text)",
      [role.name, role.validUntil],
    );
    await pool.execute(String(built.rows[0]?.[0] ?? ""));
  }
}

function limited(role: NormalizedRole): boolean {
  return role.connectionLimit !== undefined || role.validUntil !== undefined;
}

/**
 * True when the role has a membership and each one is `inherit: false` with `set` and `admin` at
 * their defaults. The login's `NOINHERIT` then means the same, which is all PostgreSQL 15 has.
 */
function inheritsNothing(role: NormalizedRole): boolean {
  const members = role.memberOf ?? [];
  return (
    members.length > 0 &&
    members.every(
      (member) =>
        typeof member !== "string" &&
        member.inherit === false &&
        member.set !== false &&
        member.admin !== true,
    )
  );
}

/** What a role that exists still needs: `LOGIN` for an `env` entry, and `NOINHERIT` on PostgreSQL 15. */
async function pendingAttributes(
  pool: DriverPool,
  role: NormalizedRole,
  version: number,
): Promise<{ readonly login: boolean; readonly noInherit: boolean }> {
  const result = await pool.execute(
    "select rolcanlogin, rolinherit from pg_roles where rolname = $1",
    [role.name],
  );
  const row = result.rows[0];
  if (row === undefined) return { login: false, noInherit: false };
  return {
    login: role.env !== undefined && !truth(row[0]),
    noInherit: version < 160000 && inheritsNothing(role) && truth(row[1]),
  };
}

async function alignAttributes(
  pool: DriverPool,
  role: NormalizedRole,
  version: number,
  adminEnv: string,
): Promise<string[]> {
  const pending = await pendingAttributes(pool, role, version);
  if (!pending.login && !pending.noInherit) return [];
  await assertCanAlter(pool, role.name, version);
  const lines: string[] = [];
  if (pending.login) {
    await pool.execute(`alter role ${quoteIdent(role.name)} login`);
    lines.push(
      `login ${role.name}: was NOLOGIN, now LOGIN. If it has no password, run okm roles set-password ${role.key} --admin-env ${adminEnv}`,
    );
  }
  if (pending.noInherit) {
    await pool.execute(`alter role ${quoteIdent(role.name)} noinherit`);
    lines.push(
      `noinherit ${role.name}: PostgreSQL 15 has no inherit option on a grant, so the role is now NOINHERIT`,
    );
  }
  return lines;
}

/**
 * Refuses, before the first change, a run that would create or alter a role this login may not.
 */
async function assertCanChange(
  pool: DriverPool,
  roles: readonly NormalizedRole[],
  version: number,
): Promise<void> {
  for (const role of roles) {
    if (!(await roleExists(pool, role.name))) {
      await assertCanCreate(pool);
      continue;
    }
    const pending = await pendingAttributes(pool, role, version);
    if (limited(role) || pending.login || pending.noInherit) {
      await assertCanAlter(pool, role.name, version);
    }
  }
}

/**
 * On PostgreSQL 15, refuses a role that `NOINHERIT` would take more from than the config says: one
 * with a membership the config does not declare, or the owner of the current database.
 */
async function assertNoInheritCovers(
  pool: DriverPool,
  roles: readonly NormalizedRole[],
): Promise<void> {
  for (const role of roles.filter(inheritsNothing)) {
    const owned = await pool.execute(
      `select d.datname from pg_database d join pg_roles r on r.oid = d.datdba
       where d.datname = current_database() and r.rolname = $1`,
      [role.name],
    );
    const database = owned.rows[0]?.[0];
    if (database !== undefined) {
      throw new OkmError(
        "OKM1914",
        `Role ${role.name} owns database ${String(database)}, so it is a member of pg_database_owner with no grant. On PostgreSQL 15, inherit: false makes the role NOINHERIT, which takes away what it holds through that, such as CREATE on schema public. Nothing was changed.`,
        {
          kind: "forbidden",
          fix: {
            summary: `Give the database another owner with alter database ${quoteIdent(String(database))} owner to <role>, or remove inherit: false from roles.${role.key}.memberOf.`,
          },
        },
      );
    }
    const declared = new Set(
      (role.memberOf ?? []).map((member) => (typeof member === "string" ? member : member.role)),
    );
    const extra = (await membershipNames(pool, role.name)).filter((name) => !declared.has(name));
    if (extra.length === 0) continue;
    const fixes = extra.map((name) => {
      const key = roles.find((entry) => entry.name === name)?.key;
      const revoke = `run revoke ${quoteIdent(name)} from ${quoteIdent(role.name)}`;
      const write = key ?? (name.startsWith("pg_") ? name : undefined);
      return write === undefined
        ? `Add a roles entry for ${name} and declare it in roles.${role.key}.memberOf with inherit: false, or ${revoke}.`
        : `Declare { role: "${write}", inherit: false } in roles.${role.key}.memberOf, or ${revoke}.`;
    });
    throw new OkmError(
      "OKM1914",
      `Role ${role.name} is a member of ${extra.join(", ")}, which roles.${role.key}.memberOf does not declare. On PostgreSQL 15, inherit: false makes the role NOINHERIT, which covers every membership. Nothing was changed.`,
      { kind: "forbidden", fix: { summary: fixes.join(" ") } },
    );
  }
}

async function grantMemberships(
  pool: DriverPool,
  role: NormalizedRole,
  version: number,
): Promise<string[]> {
  const held = new Map((await membershipOptions(pool, role.name, version)).map((m) => [m.role, m]));
  const lines: string[] = [];
  for (const member of role.memberOf ?? []) {
    const name = typeof member === "string" ? member : member.role;
    const have = held.get(name);
    // PostgreSQL 15 takes no option. What gets here with one is a role the login is NOINHERIT for.
    const options = version < 160000 ? "" : membershipSql(member);
    if (have !== undefined && !differs(have, member)) continue;
    await pool.execute(`grant ${quoteIdent(name)} to ${quoteIdent(role.name)}${options}`);
    if (have !== undefined) lines.push(`membership ${role.name} in ${name}: ${options.trim()}`);
  }
  return lines;
}

/** True when the config names an option the live membership holds differently. PostgreSQL 15 has none to compare. */
function differs(
  have: MembershipOptions & { readonly known: boolean },
  member: RoleMembership,
): boolean {
  if (typeof member === "string") return false;
  if (!have.known) return false;
  return (
    (member.inherit !== undefined && member.inherit !== have.inherit) ||
    (member.set !== undefined && member.set !== have.set) ||
    (member.admin !== undefined && member.admin !== have.admin)
  );
}

function membershipSql(member: RoleMembership): string {
  if (typeof member === "string") return "";
  const parts: string[] = [];
  if (member.inherit !== undefined) parts.push(`inherit ${member.inherit ? "true" : "false"}`);
  if (member.set !== undefined) parts.push(`set ${member.set ? "true" : "false"}`);
  if (member.admin !== undefined) parts.push(`admin ${member.admin ? "true" : "false"}`);
  return parts.length === 0 ? "" : ` with ${parts.join(", ")}`;
}

/**
 * Refuses membership options before PostgreSQL 16, except on a role where every membership is
 * `inherit: false`. That role gets `NOINHERIT`, which covers every membership of the role, so one
 * that inherits beside one that does not cannot be written, and nor can `set` or `admin`.
 */
function assertMembershipVersion(roles: readonly NormalizedRole[], version: number): void {
  if (version >= 160000) return;
  const role = roles.find(
    (entry) =>
      !inheritsNothing(entry) &&
      (entry.memberOf ?? []).some((member) => typeof member !== "string"),
  );
  if (role === undefined) return;
  throw new OkmError(
    "OKM1914",
    `roles.${role.key}.memberOf options need PostgreSQL 16. This server is older. Nothing was changed.`,
    {
      kind: "forbidden",
      fix: {
        summary: `On PostgreSQL 15, inherit: false must be on every membership of the role, with set and admin left at their defaults. Write every membership in roles.${role.key}.memberOf that way, use role names only, or run this on PostgreSQL 16 or later.`,
      },
    },
  );
}

async function assertCanCreate(pool: DriverPool): Promise<void> {
  const row = await acting(pool);
  if (row.superuser || row.createRole) return;
  throw new OkmError("OKM1914", "This login cannot create roles. Nothing was changed.", {
    kind: "forbidden",
    fix: { summary: "Use a role with CREATEROLE." },
  });
}

/**
 * Refuses when this login may not alter the role. PostgreSQL 15 lets `CREATEROLE` alter any role
 * that is not a superuser or a replication role. From 16 it also needs `ADMIN OPTION` on the role.
 */
async function assertCanAlter(pool: DriverPool, name: string, version: number): Promise<void> {
  const row = await acting(pool);
  if (row.superuser) return;
  if (version < 160000) {
    if (!row.createRole) {
      throw new OkmError("OKM1914", `This login cannot alter ${name}. Nothing was changed.`, {
        kind: "forbidden",
        fix: { summary: "Use a role with CREATEROLE." },
      });
    }
    const guarded = await pool.execute(
      "select 1 from pg_roles where rolname = $1 and (rolsuper or rolreplication)",
      [name],
    );
    if (guarded.rows.length === 0) return;
    throw new OkmError(
      "OKM1914",
      `Role ${name} is a superuser or a replication role, and ${row.name} is not a superuser. Nothing was changed.`,
      { kind: "forbidden", fix: { summary: "Run okm roles apply as a superuser." } },
    );
  }
  const admin = await pool.execute(
    `select 1 from pg_auth_members m
     join pg_roles r on r.oid = m.roleid
     join pg_roles u on u.oid = m.member
     where r.rolname = $1 and u.rolname = current_user and m.admin_option`,
    [name],
  );
  if (admin.rows.length > 0) return;
  if (row.createRole) {
    throw new OkmError(
      "OKM1914",
      `Role ${row.name} has CREATEROLE and is not a superuser. PostgreSQL 16 does not let it alter a role it did not create. Nothing was changed.`,
      {
        kind: "forbidden",
        fix: {
          summary: "Run okm roles apply as the role that created this role, or as a superuser.",
        },
      },
    );
  }
  throw new OkmError("OKM1914", `This login cannot alter ${name}. Nothing was changed.`, {
    kind: "forbidden",
    fix: { summary: "Use a role with ADMIN OPTION on it." },
  });
}

async function sendPassword(
  pool: DriverPool,
  name: string,
  password: string,
  plain: boolean,
): Promise<void> {
  const secret = plain ? password : scramVerifier(password);
  const built = await pool.execute(
    "select format('alter role %I password %L', $1::text, $2::text)",
    [name, secret],
  );
  try {
    await pool.execute(String(built.rows[0]?.[0] ?? ""));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!plain && readCode(error) === "XX000" && /plaintext/i.test(message)) {
      throw new OkmError(
        "OKM1912",
        "This server only supports being given plaintext passwords. Re-run with --plain. The password was not changed.",
        {
          fix: {
            summary:
              "Pass --plain. A silent fallback would store md5 when password_encryption is md5.",
          },
        },
      );
    }
    throw error;
  }
}

async function passwordFor(
  role: NormalizedRole,
  flags: PasswordFlags,
  terminal: boolean,
): Promise<{ readonly password: string }> {
  const url = readEnv(role.env ?? "");
  const parsed = readUserPassword(url, role.name);
  if (LOCAL.has(parsed.host)) return { password: parsed.password };
  if (!weak(parsed.password)) return { password: parsed.password };
  if (flags.generate === true) {
    const password = generatedPassword();
    if (flags.envFile !== undefined) {
      writeIgnored(flags.envFile, `${role.env}=${replacePassword(url, password)}\n`, process.cwd());
    } else if (terminal) process.stderr.write(`${password}\n`);
    else {
      throw new OkmError("OKM1912", "A generated password needs a terminal or --env-file.", {
        fix: { summary: "Pass --env-file <path> that git ignores." },
      });
    }
    return { password };
  }
  if (flags.acceptWeakPassword === true) return { password: parsed.password };
  const message = `Password for ${role.name} is under 16 characters or duplicated. [c] continue anyway, [g] replace with a generated random password (shown once), [x] cancel`;
  if (!terminal) {
    throw new OkmError(
      "OKM1912",
      `${message}. Without a terminal pass --allow-weak-password or --generate with --env-file.`,
      {
        fix: { summary: "Pass --allow-weak-password or --generate --env-file <path>." },
      },
    );
  }
  const answer = (await ask(`${message}\n`)).toLowerCase();
  if (answer === "c") return { password: parsed.password };
  if (answer === "g") {
    const password = generatedPassword();
    process.stderr.write(`${password}\n`);
    return { password };
  }
  throw new OkmError("OKM1912", "Cancelled.", { fix: { summary: "Choose c or g, or cancel." } });
}

function readUserPassword(
  url: string,
  role: string,
): { readonly password: string; readonly host: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OkmError("OKM1912", `The URL in ${role}'s variable is not a postgres URL.`, {
      fix: { summary: "Set the variable to a postgres URL." },
    });
  }
  const raw = url.slice(url.indexOf("://") + 3);
  const at = raw.lastIndexOf("@");
  const userinfo = at < 0 ? raw : raw.slice(0, at);
  const colon = userinfo.indexOf(":");
  const rawPassword = colon < 0 ? "" : userinfo.slice(colon + 1);
  if (!/^([A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})*$/.test(rawPassword)) {
    throw new OkmError(
      "OKM1912",
      "The password contains a character that is not percent-encoded. The role would get a different password than typed.",
      { fix: { summary: "Percent-encode the password in the URL." } },
    );
  }
  const user = decodeURIComponent(parsed.username);
  const pooled = detectPooler({ url }).pooled;
  const accepted = user === role || (pooled && user.startsWith(`${role}.`));
  if (!accepted) {
    throw new OkmError("OKM1912", `The URL user does not match role ${role}.`, {
      fix: { summary: "Use the role name, or name.suffix on a pooler." },
    });
  }
  return { password: decodeURIComponent(parsed.password), host: parsed.hostname };
}

function replacePassword(url: string, password: string): string {
  const parsed = new URL(url);
  parsed.password = password;
  return parsed.toString();
}

function weak(password: string): boolean {
  if (password.length < 16) return true;
  const half = password.length / 2;
  return Number.isInteger(half) && password.slice(0, half) === password.slice(half);
}

function generatedPassword(): string {
  return randomBytes(32).toString("base64url");
}

function writeIgnored(file: string, body: string, cwd: string): void {
  const check = spawnSync("git", ["check-ignore", "-q", "--", file], { cwd });
  if (check.status !== 0) {
    throw new OkmError("OKM1912", `${file} is not git-ignored.`, {
      fix: { summary: "Add the path to .gitignore before writing a password file." },
    });
  }
  writeFileSync(file, body, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function adminUrl(name: string): string {
  if (name.includes("://") || name.includes("@") || name.includes("/")) {
    throw new OkmError("OKM1912", "--admin-env takes a variable name, not a URL.", {
      fix: { summary: "Pass --admin-env NAME." },
    });
  }
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new OkmError("OKM1912", `--admin-env ${name} is unset.`, {
      fix: { summary: `Set ${name} to the admin URL.` },
    });
  }
  return value;
}

function readEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new OkmError("OKM1912", `${name} is unset.`, {
      fix: { summary: `Set ${name} to the role URL.` },
    });
  }
  return value;
}

function requireRoles(config: MigrateConfig): readonly NormalizedRole[] {
  if (config.roles === undefined) {
    throw new OkmError(
      "OKM1910",
      'roles is not configured.\n  roles: { migration: { name: "okm_migrate", env: "MIGRATE_DATABASE_URL" }, app: { name: "okm_app", env: "APP_DATABASE_URL" } }\nThen run okm roles apply --admin-env <NAME>.',
      { fix: { summary: "Add roles to okmodel.config.ts." } },
    );
  }
  return normalizeRoles(config.roles);
}

async function roleExists(pool: DriverPool, name: string): Promise<boolean> {
  const result = await pool.execute("select 1 from pg_roles where rolname = $1", [name]);
  return result.rows.length > 0;
}

async function serverVersion(pool: DriverPool): Promise<number> {
  const result = await pool.execute("select current_setting('server_version_num')");
  return Number(result.rows[0]?.[0] ?? 0);
}

async function membershipNames(pool: DriverPool, name: string): Promise<string[]> {
  const result = await pool.execute(
    `select r.rolname from pg_auth_members m
     join pg_roles r on r.oid = m.roleid
     join pg_roles u on u.oid = m.member
     where u.rolname = $1 order by r.rolname`,
    [name],
  );
  return result.rows.map((row) => String(row[0] ?? ""));
}

/**
 * The memberships of one role. Before PostgreSQL 16 a membership has no `INHERIT` or `SET` option:
 * `inherit` is the role's attribute, `set` is true, and `known` is false so apply compares nothing.
 */
async function membershipOptions(
  pool: DriverPool,
  name: string,
  version: number,
): Promise<(MembershipOptions & { readonly known: boolean })[]> {
  const options = version < 160000 ? "u.rolinherit, true" : "m.inherit_option, m.set_option";
  const result = await pool.execute(
    `select r.rolname, ${options}, m.admin_option from pg_auth_members m
     join pg_roles r on r.oid = m.roleid
     join pg_roles u on u.oid = m.member
     where u.rolname = $1 order by r.rolname`,
    [name],
  );
  return result.rows.map((row) => ({
    role: String(row[0] ?? ""),
    inherit: truth(row[1]),
    set: truth(row[2]),
    admin: truth(row[3]),
    known: version >= 160000,
  }));
}

async function acting(pool: DriverPool): Promise<{
  readonly name: string;
  readonly superuser: boolean;
  readonly createRole: boolean;
}> {
  const result = await pool.execute(
    "select current_user, rolsuper, rolcreaterole from pg_roles where rolname = current_user",
  );
  const row = result.rows[0] ?? [];
  return { name: String(row[0] ?? ""), superuser: truth(row[1]), createRole: truth(row[2]) };
}

function truth(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

function readCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}
