/**
 * Role checks for `okm doctor` and apply preflight.
 *
 * Both run before any catalog statement. `connect()` does not call them.
 */

import type { DriverPool } from "../../../contracts/driver.js";
import { OkmError } from "../../../contracts/error.js";
import {
  CATALOG_VERSION,
  type CatalogObject,
  type GrantObject,
} from "../../../contracts/catalog/types.js";
import { visibleExtensionType } from "../../extension-type.js";
import { routineTypeName } from "../../type-name.js";
import { FUNCTION_ARG_TYPES, splitTypes, storedTypeName } from "../introspect.js";
import { typeHome } from "../type-home.js";
import { normalizeRoles } from "./config.js";
import { readRoutineGrant } from "./grant-name.js";
import type { RolesInput } from "./index.js";

/** A pool or a reserved connection. Both can run one statement. */
type Runner = Pick<DriverPool, "execute">;

/**
 * Checks named roles, `CREATEROLE`, and the application role's privileges.
 *
 * A missing external role is reported. A managed role that is absent is not:
 * the plan creates it. OKM1825 is raised only when the object exists and the
 * privilege is missing.
 *
 * @param runner - Database connection
 * @param roles - `defineConfig({ roles })`
 * @param objects - Catalog, including grants
 */
export async function assertRoleHealth(
  runner: Runner,
  roles: RolesInput,
  objects: readonly CatalogObject[],
): Promise<void> {
  const entries = normalizeRoles(roles);
  const named = new Set(entries.map((entry) => entry.name));
  for (const name of named) {
    if (!(await roleExists(runner, name))) {
      throw new OkmError(
        "OKM1911",
        `Role ${name} does not exist. Run \`okm roles apply\` before this command.`,
        {
          kind: "not_found",
          fix: { summary: "Run okm roles apply --admin-env <NAME>." },
        },
      );
    }
  }
  const storedType = typeReader(objects);
  for (const object of objects) {
    if (object.kind !== "grant") continue;
    if (!named.has(object.identity.role) && object.identity.role !== "public") continue;
    await assertGrant(runner, object, storedType);
  }
}

/**
 * Refuses to apply role changes when the acting role lacks `CREATEROLE`.
 *
 * A superuser can create roles when `rolcreaterole` is false, so `rolsuper`
 * satisfies the same check.
 *
 * @param runner - Database connection
 * @param role - The role that will run `CREATE ROLE` or `ALTER ROLE`
 */
export async function assertCreateRole(runner: Runner, role: string): Promise<void> {
  const result = await runner.execute(
    "select rolsuper or rolcreaterole from pg_roles where rolname = $1",
    [role],
  );
  if (!truthy(result.rows[0]?.[0])) {
    throw new OkmError("forbidden", `Role ${role} lacks CREATEROLE. Nothing was changed.`, {
      kind: "forbidden",
      fix: { summary: "Grant CREATEROLE to the role that applies migrations." },
    });
  }
}

/**
 * Reads `current_user`.
 *
 * @param runner - Database connection
 * @returns The role this session is acting as
 */
export async function currentUser(runner: Runner): Promise<string> {
  const result = await runner.execute("select current_user");
  const name = result.rows[0]?.[0];
  return typeof name === "string" ? name : "";
}

/**
 * Reports whether `pg_roles` has the name.
 *
 * @param runner - Database connection
 * @param name - Role name
 * @returns `true` when the role exists
 */
export async function roleExists(runner: Runner, name: string): Promise<boolean> {
  const result = await runner.execute("select 1 from pg_roles where rolname = $1", [name]);
  return result.rows.length > 0;
}

/** Reads a type the server printed as the schema names it. */
type TypeReader = (printed: string) => string;

/**
 * The type reader of a catalog.
 *
 * The server adds the schema of a managed type, or of an extension's type, when the search path
 * misses it, and the schema names both bare.
 */
function typeReader(objects: readonly CatalogObject[]): TypeReader {
  const type = objects.find((object) => object.kind === "type");
  const schema =
    type?.identity.namespace.form === "static" ? type.identity.namespace.name : "public";
  const managed = [typeHome([{ version: CATALOG_VERSION, objects }], schema)];
  const extensions = objects.flatMap((object) =>
    object.kind === "extension" ? [object.definition.schema] : [],
  );
  return (printed) => extensions.reduce(visibleExtensionType, storedTypeName(printed, managed));
}

async function assertGrant(
  runner: Runner,
  object: GrantObject,
  storedType: TypeReader,
): Promise<void> {
  const target = object.identity.object;
  const schema = target.namespace.form === "static" ? target.namespace.name : "public";
  const privilege = object.identity.privilege;
  if (target.kind === "function" || target.kind === "procedure") {
    const { name, argTypes } = readRoutineGrant(target.name);
    const held = await routinePrivilege(runner, object, schema, name, argTypes, storedType);
    if (held === false) missing(object, `${schema}.${name}`);
    return;
  }
  if (target.kind === "namespace") {
    const allowed = await runner.execute(
      `select exists (
         select 1 from pg_namespace n
         cross join lateral aclexplode(n.nspacl) as a
         where n.nspname = $2
           and a.privilege_type = $3
           and (
             a.grantee = 0
             or a.grantee = (select oid from pg_roles where rolname = $1)
           )
       )`,
      [object.identity.role, schema, privilege],
    );
    if (!truthy(allowed.rows[0]?.[0])) missing(object, `schema ${schema}`);
    return;
  }
  const relkinds =
    target.kind === "sequence"
      ? "'S'"
      : target.kind === "view"
        ? "'v'"
        : target.kind === "materializedView"
          ? "'m'"
          : "'r', 'p'";
  if (!(await relationExists(runner, schema, target.name, relkinds))) return;
  const column = /^(SELECT|UPDATE)\(([^)]*)\)$/.exec(privilege);
  const listed = column?.[2];
  const base = column?.[1];
  if (listed !== undefined && base !== undefined) {
    const names = listed.split(",").filter((name) => name.length > 0);
    for (const name of names) {
      const allowed = await runner.execute(
        "select has_column_privilege($1, format('%I.%I', $2::text, $3::text), $4, $5)",
        [object.identity.role, schema, target.name, name, base],
      );
      if (!truthy(allowed.rows[0]?.[0])) missing(object, `${schema}.${target.name}.${name}`);
    }
    return;
  }
  const probe =
    target.kind === "sequence"
      ? "select has_sequence_privilege($1, format('%I.%I', $2::text, $3::text), $4)"
      : "select has_table_privilege($1, format('%I.%I', $2::text, $3::text), $4)";
  const allowed = await runner.execute(probe, [
    object.identity.role,
    schema,
    target.name,
    privilege,
  ]);
  if (!truthy(allowed.rows[0]?.[0])) missing(object, `${schema}.${target.name}`);
}

function missing(object: GrantObject, name: string): never {
  throw new OkmError(
    "OKM1825",
    `Role ${object.identity.role} lacks ${object.identity.privilege} on ${name}.`,
    {
      kind: "forbidden",
      fix: {
        summary:
          "Grant the privilege, or change the role. okm doctor reports the object and the privilege.",
      },
    },
  );
}

async function relationExists(
  runner: Runner,
  schema: string,
  name: string,
  relkinds: string,
): Promise<boolean> {
  const result = await runner.execute(
    `select 1 from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relname = $2 and c.relkind in (${relkinds})`,
    [schema, name],
  );
  return result.rows.length > 0;
}

/**
 * Whether the role holds the privilege on one function, or `undefined` when there is no such
 * function yet.
 *
 * The schema writes `timestamp` or `varchar(20)` and the server prints
 * `timestamp without time zone` and `character varying`, so both sides are compared in one form.
 */
async function routinePrivilege(
  runner: Runner,
  object: GrantObject,
  schema: string,
  name: string,
  argTypes: readonly string[],
  storedType: TypeReader,
): Promise<boolean | undefined> {
  const { rows } = await runner.execute(
    `select ${FUNCTION_ARG_TYPES}, has_function_privilege($3::name, p.oid, $4)
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = $1 and p.proname = $2`,
    [schema, name, object.identity.role, object.identity.privilege],
  );
  const key = (list: readonly string[]): string => JSON.stringify(list.map(routineTypeName));
  const wanted = key(argTypes);
  const found = rows.find((row) => key(splitTypes(String(row[0])).map(storedType)) === wanted);
  return found === undefined ? undefined : truthy(found[1]);
}

function truthy(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}
