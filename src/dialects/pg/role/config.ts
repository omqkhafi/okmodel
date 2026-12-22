/**
 * `roles` entries. The config holds names and environment variable names, never a URL or a password.
 */

import { OkmError } from "../../../contracts/error.js";
import { closedKeys, invalidOption, refuseOption, refuseValue } from "../../../contracts/option.js";
import { nearestName } from "../../../contracts/nearest.js";
import { quoteIdent } from "../quote.js";

/** One membership. A string is the role name. Options need PostgreSQL 16. */
export type RoleMembership =
  | string
  | {
      readonly role: string;
      /** `INHERIT` option. Needs PostgreSQL 16. */
      readonly inherit?: boolean;
      /** `SET` option. Needs PostgreSQL 16. */
      readonly set?: boolean;
      /** `ADMIN` option. Needs PostgreSQL 16. */
      readonly admin?: boolean;
    };

/**
 * One declared role.
 *
 * `env` is the name of the variable that holds the role's URL. With `env`,
 * `okm roles apply` creates a login role when `pg_roles` lacks the name.
 * Without `env`, it creates a `NOLOGIN` group. An existing role keeps the
 * database's login flag and its password.
 */
type RoleEntry = {
  readonly name: string;
  readonly env?: string;
  readonly connectionLimit?: number;
  readonly validUntil?: string;
  readonly memberOf?: readonly RoleMembership[];
  /** Reason for `BYPASSRLS`. The attribute is protected. */
  readonly bypassRls?: string;
};

/**
 * Roles named by `defineConfig`.
 *
 * `migration`, `app`, and `reporting` keep their reserved meaning. Any other
 * key is a custom role. There is no `managed`, `columns`, `login`, or `external` field.
 */
export type RolesInput = {
  readonly migration: RoleEntry;
  readonly app: RoleEntry;
  readonly reporting?: RoleEntry;
} & Readonly<Record<string, RoleEntry | undefined>>;

/** One role after the config check, with its key. */
export type NormalizedRole = RoleEntry & { readonly key: string };

const RESERVED = ["migration", "app", "reporting"];

/** Every key a role entry takes. */
const ENTRY_KEYS = ["name", "env", "connectionLimit", "validUntil", "memberOf", "bypassRls"];

const NO_SECRETS =
  "A role entry holds names and environment variable names, never a password or a privilege flag. Set a password with `okm roles set-password`.";

/** Keys a role entry never had: a password, a privilege flag, a login switch. */
const NOT_CONFIG = [
  "superuser",
  "createRole",
  "createDb",
  "replication",
  "password",
  "passwords",
  "external",
  "login",
];

/**
 * Checks `roles` and returns one entry per key.
 *
 * A string value is the old shape and is refused. Passwords and privilege
 * flags are refused. A role entry takes only its own keys, and a custom role key that is a typo
 * of `migration`, `app`, or `reporting` is refused (OKM1120). `memberOf` options are recorded
 * here and refused on PostgreSQL 15 before any SQL.
 *
 * @param input - `defineConfig({ roles })`
 * @param major - Server major, when a target answered. It picks the OKM1910 fix for a SQL name
 * @returns Entries in key order, with `migration` and `app` first
 */
export function normalizeRoles(input: RolesInput, major?: number): readonly NormalizedRole[] {
  if (input === null || typeof input !== "object") {
    throw configError("roles needs migration and app entries.");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const close = RESERVED.includes(key) ? undefined : nearestName(key, RESERVED);
    if (close !== undefined) {
      invalidOption(
        `defineConfig() roles does not accept the role key \`${key}\`.`,
        `\`${key}\` is within a typo of the reserved key \`${close}\`. Use \`${close}\`, or choose a custom role name that is not close to a reserved key.`,
      );
    }
  }
  const migration = readEntry(record.migration, "migration");
  const app = readEntry(record.app, "app");
  if (migration.name === app.name) {
    throw configError(`Role ${migration.name} cannot be both migration and app.`);
  }
  const entries: NormalizedRole[] = [
    { key: "migration", ...migration },
    { key: "app", ...app },
  ];
  const reporting = record.reporting;
  if (reporting !== undefined) {
    const entry = readEntry(reporting, "reporting");
    if (entry.name === migration.name || entry.name === app.name) {
      throw configError(
        `Role ${entry.name} cannot be the reporting role and also migration or app.`,
      );
    }
    entries.push({ key: "reporting", ...entry });
  }
  for (const key of Object.keys(record).sort()) {
    if (RESERVED.includes(key)) continue;
    const value = record[key];
    if (value === undefined) continue;
    entries.push({ key, ...readEntry(value, key) });
  }
  const names = new Map<string, string>();
  for (const entry of entries) {
    const previous = names.get(entry.name);
    if (previous !== undefined) {
      throw configError(`Role ${entry.name} is declared as ${previous} and as ${entry.key}.`);
    }
    names.set(entry.name, entry.key);
  }
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return entries.map((entry) => {
    if (entry.memberOf === undefined) return entry;
    const memberOf = entry.memberOf.map((member): RoleMembership => {
      const given = typeof member === "string" ? member : member.role;
      const resolved = resolveMember(entry, given, byKey, names, major);
      return typeof member === "string" ? resolved : { ...member, role: resolved };
    });
    return { ...entry, memberOf };
  });
}

/**
 * Turns one `memberOf` name into the SQL role name.
 *
 * A roles key resolves to its entry's name. A `pg_` role passes through. A declared role's SQL name
 * is refused, because a role is named one way in the config: by its key.
 */
function resolveMember(
  owner: NormalizedRole,
  given: string,
  byKey: ReadonlyMap<string, NormalizedRole>,
  names: ReadonlyMap<string, string>,
  major: number | undefined,
): string {
  const entry = byKey.get(given);
  if (entry !== undefined) return entry.name;
  const key = names.get(given);
  if (key !== undefined) {
    throw new OkmError(
      "OKM1910",
      `roles.${owner.key}.memberOf names ${given}, which is the SQL name of the roles key ${key}. memberOf takes the key.`,
      { fix: { summary: sqlNameFix(key, owner.name, major) } },
    );
  }
  if (given.startsWith("pg_")) return given;
  const close = nearestName(given, [...byKey.keys()]);
  throw configError(
    `roles.${owner.key}.memberOf names ${given}, which is not a roles key or a pg_ role. Declared: ${[...byKey.keys()].join(", ")}.${close === undefined ? "" : ` Did you mean ${close}?`}`,
  );
}

/** `inherit: false` is a grant option from PostgreSQL 16. 15 has only the login's `NOINHERIT`. */
function sqlNameFix(key: string, login: string, major: number | undefined): string {
  const noInherit = `alter role ${quoteIdent(login)} noinherit`;
  if (major === undefined) {
    return `Write memberOf: ["${key}"] instead of the SQL name. To stop inheritance, use { role: "${key}", inherit: false } on PostgreSQL 16 and later, or run ${noInherit} on PostgreSQL 15 (the login then inherits from no role).`;
  }
  if (major >= 16) {
    return `Write memberOf: ["${key}"] (or { role: "${key}", inherit: false }) instead of the SQL name.`;
  }
  return `Write memberOf: ["${key}"] instead of the SQL name. PostgreSQL 15 has no inherit option on a grant: to stop inheritance, run ${noInherit} (the login then inherits from no role).`;
}

function readEntry(value: unknown, key: string): RoleEntry {
  if (typeof value === "string") {
    throw configError(
      `roles.${key} is a name string. Use { name, env? }.\n  roles: { migration: { name: "okm_migrate", env: "MIGRATE_DATABASE_URL" }, app: { name: "okm_app", env: "APP_DATABASE_URL" } }\nThen set those variables and run okm roles apply --admin-env <NAME>.`,
    );
  }
  if (value === null || typeof value !== "object") {
    throw configError(`roles.${key} needs { name, env? }.`);
  }
  const record = value as Record<string, unknown>;
  const where = `defineConfig() roles.${key}`;
  for (const given of Object.keys(record)) {
    if (ENTRY_KEYS.includes(given)) continue;
    const removed = NOT_CONFIG.includes(given) || nearestName(given, NOT_CONFIG) !== undefined;
    refuseOption(where, given, ENTRY_KEYS, removed ? NO_SECRETS : undefined);
  }
  const name = record.name;
  if (typeof name !== "string" || name.length === 0) {
    throw configError(`roles.${key} needs a name.`);
  }
  const env = record.env;
  if (env !== undefined && (typeof env !== "string" || env.length === 0 || env.includes("="))) {
    throw configError(`roles.${key}.env is the variable name, not a URL.`);
  }
  const connectionLimit = record.connectionLimit;
  if (
    connectionLimit !== undefined &&
    (typeof connectionLimit !== "number" ||
      !Number.isInteger(connectionLimit) ||
      connectionLimit < 1)
  ) {
    throw configError(`roles.${key}.connectionLimit needs a positive integer.`);
  }
  const validUntil = record.validUntil;
  if (validUntil !== undefined && (typeof validUntil !== "string" || validUntil.length === 0)) {
    throw configError(`roles.${key}.validUntil needs a timestamp.`);
  }
  const bypassRls = record.bypassRls;
  if (bypassRls !== undefined && (typeof bypassRls !== "string" || bypassRls.trim().length === 0)) {
    throw configError(`roles.${key}.bypassRls needs the reason.`);
  }
  const memberOf = readMembers(record.memberOf, key, where);
  return {
    name,
    ...(typeof env === "string" ? { env } : {}),
    ...(typeof connectionLimit === "number" ? { connectionLimit } : {}),
    ...(typeof validUntil === "string" ? { validUntil } : {}),
    ...(memberOf !== undefined ? { memberOf } : {}),
    ...(typeof bypassRls === "string" ? { bypassRls } : {}),
  };
}

function readMembers(
  value: unknown,
  key: string,
  where: string,
): readonly RoleMembership[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw configError(`roles.${key}.memberOf needs a list.`);
  return value.map((item) => {
    if (typeof item === "string" && item.length > 0) return item;
    if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      closedKeys(`${where}.memberOf`, record, ["role", "inherit", "set", "admin"]);
      for (const flag of ["inherit", "set", "admin"]) {
        if (record[flag] !== undefined && typeof record[flag] !== "boolean") {
          refuseValue(
            `${where}.memberOf`,
            `the option \`${flag}\``,
            record[flag],
            "Pass true or false.",
          );
        }
      }
      const role = record.role;
      if (typeof role !== "string" || role.length === 0) {
        throw configError(`roles.${key}.memberOf needs a role name.`);
      }
      return {
        role,
        ...(typeof record.inherit === "boolean" ? { inherit: record.inherit } : {}),
        ...(typeof record.set === "boolean" ? { set: record.set } : {}),
        ...(typeof record.admin === "boolean" ? { admin: record.admin } : {}),
      };
    }
    throw configError(`roles.${key}.memberOf needs a name or { role, inherit, set, admin }.`);
  });
}

function configError(message: string): OkmError {
  return new OkmError("OKM1910", message, {
    fix: {
      summary:
        "roles: { migration: { name, env }, app: { name, env } }. No passwords in the config.",
    },
  });
}
