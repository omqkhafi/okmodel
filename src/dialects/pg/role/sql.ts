/**
 * SQL for roles, grants, and default privileges.
 *
 * The plan calls these. `SET ROLE` is not one of them: the runner issues it
 * once, outside the plan (D119).
 */

import { identityKey } from "../../../contracts/catalog/identity.js";
import { OkmError } from "../../../contracts/error.js";
import type {
  CatalogObject,
  DefaultPrivilegeObject,
  GrantObject,
  GrantObjectRef,
  RoleObject,
} from "../../../contracts/catalog/types.js";
import { qualify, routineSchema } from "../ddl.js";
import { quoteIdent } from "../quote.js";
import type { TypeHome } from "../../ddl.js";
import { typeInHome } from "../type-home.js";

/** Statements the planner inserts around the rest of the catalog. */
type PrivilegeSql = {
  /** Revokes, run while the objects still exist. */
  readonly revoke: readonly PrivilegeStatement[];
  /** Role creates, role alters, and default privileges. Before new tables. */
  readonly prepare: readonly PrivilegeStatement[];
  /** Grants on objects that exist, or that this plan creates first. */
  readonly grant: readonly PrivilegeStatement[];
};

/** One privilege statement and the planner kind it is. */
type PrivilegeStatement = {
  readonly sql: string;
  readonly kind:
    | "revoke"
    | "revoke-default"
    | "create-role"
    | "alter-role"
    | "grant-default"
    | "grant";
};

const PRIVILEGE =
  /^(select|insert|update|delete|truncate|references|trigger|maintain|execute|usage|create)$/;
/** Privilege keyword, then the column list with its original bytes. */
const COLUMN_PRIVILEGE = /^(select|insert|update|references)\(([^)]*)\)$/i;

/**
 * Privilege name for a column grant.
 *
 * Columns are sorted so the identity is stable. The catalog stores this
 * string. It does not grow the grant type.
 *
 * @param name - `SELECT` or `UPDATE`
 * @param columns - SQL column names
 * @returns `SELECT(email,name)`
 */
export function columnPrivilege(name: string, columns: readonly string[]): string {
  return `${name.toUpperCase()}(${[...columns].sort().join(",")})`;
}

/**
 * Reads a column privilege such as `SELECT(email,name)`.
 *
 * @param privilege - Privilege string of a grant
 * @returns The keyword and the SQL names, or `undefined` for a whole-object privilege
 */
export function columnList(
  privilege: string,
): { readonly base: string; readonly columns: readonly string[] } | undefined {
  const match = COLUMN_PRIVILEGE.exec(privilege);
  if (match === null) return undefined;
  return {
    base: (match[1] ?? "").toUpperCase(),
    columns: (match[2] ?? "").split(",").filter((name) => name.length > 0),
  };
}

/**
 * Diffs role, grant, and default-privilege objects into SQL.
 *
 * A role is created only when it is managed and absent. It is altered only
 * when both sides are managed. It is never dropped. Grants and default
 * privileges are revoked and granted. None of the statements use
 * `IF NOT EXISTS`.
 *
 * A column list is granted in part, with no revoke, in two cases: a listed
 * column is dropped and added by this plan, which takes its privilege with
 * it, and the list only gains generated `tsvector` columns.
 *
 * @param before - Previous catalog objects
 * @param after - Next catalog objects
 * @param schema - Concrete schema name
 * @param recreated - Identity keys this plan drops and creates. Postgres drops
 * grants with the object, columns included, so those grants are issued again
 * after it exists
 * @returns Statements in three groups
 */
export function privilegeSql(
  before: readonly CatalogObject[],
  after: readonly CatalogObject[],
  schema: string,
  recreated: ReadonlySet<string> = new Set(),
  types: TypeHome = { schema, names: new Set() },
): PrivilegeSql {
  const beforeBy = index(before);
  const afterBy = index(after);
  const managedNames = new Set(
    after.filter((object) => object.kind === "role").map((object) => object.identity.name),
  );
  const revoke: PrivilegeStatement[] = [];
  const roles: PrivilegeStatement[] = [];
  const defaults: PrivilegeStatement[] = [];
  const grant: PrivilegeStatement[] = [];
  const lists = columnGrantsBy(before);
  const vectors = new Set(
    after.flatMap((object) =>
      object.kind === "column" &&
      object.definition.generated !== undefined &&
      object.definition.dataType === "tsvector"
        ? [identityKey(object.identity)]
        : [],
    ),
  );
  /** For a column grant that can be issued in part: the columns the role lacks. */
  const partial = (object: GrantObject): readonly string[] | undefined => {
    const list = columnList(object.identity.privilege);
    const target = object.identity.object;
    const table = grantTargetKey(target);
    if (list === undefined || table === undefined || recreated.has(table)) return undefined;
    const held = lists.get(listKey(object, list.base));
    if (held === undefined || !held.every((name) => list.columns.includes(name))) return undefined;
    const keyOf = (name: string): string =>
      identityKey({
        kind: "column",
        parent: { namespace: target.namespace, name: target.name },
        name,
      });
    const added = list.columns.filter((name) => !held.includes(name));
    if (!added.every((name) => vectors.has(keyOf(name)))) return undefined;
    return list.columns.filter((name) => added.includes(name) || recreated.has(keyOf(name)));
  };
  const widened = new Set<string>();
  for (const object of afterBy.values()) {
    if (object.kind !== "grant" || partial(object) === undefined) continue;
    const list = columnList(object.identity.privilege);
    if (list !== undefined) widened.add(listKey(object, list.base));
  }
  for (const [key, object] of beforeBy) {
    if (afterBy.has(key)) continue;
    if (object.kind === "grant") {
      const list = columnList(object.identity.privilege);
      if (list !== undefined && widened.has(listKey(object, list.base))) continue;
      const role = object.identity.role;
      if (role === "public") continue;
      if (!managedNames.has(role)) continue;
      revoke.push({ sql: grantStatement(object, schema, true, types), kind: "revoke" });
    }
    if (object.kind === "defaultPrivilege") {
      revoke.push({ sql: defaultStatement(object, schema, true), kind: "revoke-default" });
    }
  }
  for (const [key, object] of afterBy) {
    const previous = beforeBy.get(key);
    if (object.kind === "role") {
      if (object.owner !== "managed") continue;
      if (previous === undefined) {
        roles.push({ sql: createRoleSql(object), kind: "create-role" });
        continue;
      }
      if (previous.kind !== "role" || previous.owner !== "managed") continue;
      if (
        previous.definition.login !== object.definition.login ||
        previous.definition.inherit !== object.definition.inherit
      ) {
        roles.push({ sql: alterRoleSql(object), kind: "alter-role" });
      }
      continue;
    }
    if (object.kind === "grant") {
      const missing = partial(object);
      if (missing !== undefined) {
        const list = columnList(object.identity.privilege);
        if (missing.length > 0 && list !== undefined) {
          const only = columnPrivilege(list.base, missing);
          const part = { ...object, identity: { ...object.identity, privilege: only } };
          grant.push({ sql: grantStatement(part, schema, false, types), kind: "grant" });
        }
        continue;
      }
      const target = grantTargetKey(object.identity.object);
      if (previous !== undefined && (target === undefined || !recreated.has(target))) continue;
      const tighten = tightenColumnSelect(object, after, schema, types);
      if (tighten !== undefined) grant.push(tighten);
      const fromPublic = revokePublicExecute(object, schema, types);
      if (fromPublic !== undefined) grant.push(fromPublic);
      grant.push({ sql: grantStatement(object, schema, false, types), kind: "grant" });
      const writes = revokeMatviewWrites(object, after, schema, types);
      if (writes !== undefined) grant.push(writes);
      continue;
    }
    if (previous !== undefined) continue;
    if (object.kind === "defaultPrivilege") {
      const fromPublic = revokePublicDefaultExecute(object, schema);
      if (fromPublic !== undefined) defaults.push(fromPublic);
      defaults.push({ sql: defaultStatement(object, schema, false), kind: "grant-default" });
    }
  }
  return { revoke, prepare: [...roles, ...defaults], grant };
}

/**
 * Role name in `create role`, when the statement is one.
 *
 * @param sql - One plan statement
 * @returns The role, or `undefined` when the statement is not `CREATE ROLE`
 */
export function createdRoleName(sql: string): string | undefined {
  const match = /^\s*create\s+role\s+(?:"([^"]+)"|([A-Za-z_][\w$]*))/i.exec(sql);
  const quoted = match?.[1];
  if (quoted !== undefined) return quoted.replaceAll('""', '"');
  return match?.[2];
}

/**
 * Runs a plan's `CREATE ROLE` so a role another session created first is not an error.
 *
 * Roles belong to the cluster. Two databases provisioned at once both find the
 * role absent, and the second `CREATE ROLE` fails on `pg_authid`.
 *
 * @param sql - A `CREATE ROLE` statement from the plan
 * @returns The statement in a `DO` block that ignores a duplicate role
 */
export function createRoleOnce(sql: string): string {
  return `do $okm$ begin ${sql}; exception when duplicate_object or unique_violation then null; end $okm$`;
}

/**
 * Reports whether a statement creates or alters a role.
 *
 * @param sql - One plan statement
 * @returns `true` for `CREATE ROLE` and `ALTER ROLE`
 */
export function changesRole(sql: string): boolean {
  return /^\s*(create|alter)\s+role\b/i.test(sql);
}

function index(objects: readonly CatalogObject[]): Map<string, CatalogObject> {
  const by = new Map<string, CatalogObject>();
  for (const object of objects) {
    if (object.kind !== "role" && object.kind !== "grant" && object.kind !== "defaultPrivilege") {
      continue;
    }
    by.set(identityKey(object.identity), object);
  }
  return by;
}

/** One role, object, and keyword: the lists that replace one another. */
function listKey(object: GrantObject, base: string): string {
  const { role, object: target } = object.identity;
  const namespace =
    target.namespace.form === "static" ? target.namespace.name : target.namespace.pattern;
  return [role, target.kind, namespace, target.name, base].join("\0");
}

function columnGrantsBy(objects: readonly CatalogObject[]): ReadonlyMap<string, readonly string[]> {
  const by = new Map<string, readonly string[]>();
  for (const object of objects) {
    if (object.kind !== "grant") continue;
    const list = columnList(object.identity.privilege);
    if (list !== undefined) by.set(listKey(object, list.base), list.columns);
  }
  return by;
}

function createRoleSql(object: RoleObject): string {
  return `create role ${quoteIdent(object.identity.name)} with nosuperuser nocreatedb nocreaterole ${inherit(object)} ${login(object)}`;
}

function alterRoleSql(object: RoleObject): string {
  return `alter role ${quoteIdent(object.identity.name)} with ${inherit(object)} ${login(object)}`;
}

function login(object: RoleObject): string {
  return object.definition.login ? "login" : "nologin";
}

function inherit(object: RoleObject): string {
  return object.definition.inherit ? "inherit" : "noinherit";
}

function tightenColumnSelect(
  object: GrantObject,
  after: readonly CatalogObject[],
  schema: string,
  types: TypeHome,
): PrivilegeStatement | undefined {
  if (!/^select\([^)]*\)$/.test(object.identity.privilege.toLowerCase())) return undefined;
  const target = object.identity.object;
  const covered = after.some(
    (item) =>
      item.kind === "grant" &&
      item.identity.role === object.identity.role &&
      item.identity.privilege.toUpperCase() === "SELECT" &&
      item.identity.object.kind === target.kind &&
      item.identity.object.name === target.name,
  );
  if (covered) return undefined;
  return {
    sql: `revoke select on ${grantTarget(target, schema, types)} from ${quoteIdent(object.identity.role)}`,
    kind: "revoke",
  };
}

/**
 * Revokes every privilege from `PUBLIC` on a matview refresh helper.
 *
 * Postgres grants `EXECUTE` to `PUBLIC` on a new function. The helper is
 * `SECURITY DEFINER`, so `PUBLIC` must not keep it. Other functions keep the
 * default `EXECUTE` grant.
 */
function revokePublicExecute(
  object: GrantObject,
  schema: string,
  types: TypeHome,
): PrivilegeStatement | undefined {
  const target = object.identity.object;
  if (target.kind !== "function") return undefined;
  if (!target.name.startsWith("okm_refresh_")) return undefined;
  if (object.identity.privilege.toUpperCase() !== "EXECUTE") return undefined;
  return {
    sql: `revoke all on ${grantTarget(target, schema, types)} from public`,
    kind: "revoke",
  };
}

/**
 * Revokes default `EXECUTE` from `PUBLIC` for functions the migration role creates.
 */
function revokePublicDefaultExecute(
  object: DefaultPrivilegeObject,
  schema: string,
): PrivilegeStatement | undefined {
  if (object.identity.objectKind !== "function") return undefined;
  if (object.identity.privilege.toUpperCase() !== "EXECUTE") return undefined;
  return {
    sql: `alter default privileges for role ${quoteIdent(object.identity.forRole)} in schema ${quoteIdent(schema)} revoke execute on functions from public`,
    kind: "grant-default",
  };
}

function revokeMatviewWrites(
  object: GrantObject,
  after: readonly CatalogObject[],
  schema: string,
  types: TypeHome,
): PrivilegeStatement | undefined {
  if (object.identity.privilege.toUpperCase() !== "SELECT") return undefined;
  const target = object.identity.object;
  if (target.kind !== "materializedView") return undefined;
  const inheritsWrites = after.some(
    (item) =>
      item.kind === "defaultPrivilege" &&
      item.identity.grantee === object.identity.role &&
      item.identity.objectKind === "table" &&
      (item.identity.privilege === "INSERT" ||
        item.identity.privilege === "UPDATE" ||
        item.identity.privilege === "DELETE"),
  );
  if (!inheritsWrites) return undefined;
  return {
    sql: `revoke insert, update, delete on ${grantTarget(target, schema, types)} from ${quoteIdent(object.identity.role)}`,
    kind: "revoke",
  };
}

function grantStatement(
  object: GrantObject,
  schema: string,
  revoke: boolean,
  types: TypeHome,
): string {
  const privilege = object.identity.privilege;
  const column = COLUMN_PRIVILEGE.exec(privilege);
  const verb = revoke ? "revoke" : "grant";
  const direction = revoke ? "from" : "to";
  const target = grantTarget(object.identity.object, schema, types);
  const role = object.identity.role === "public" ? "public" : quoteIdent(object.identity.role);
  const listed = column?.[2];
  const base = column?.[1];
  if (listed !== undefined && base !== undefined) {
    const names = listed
      .split(",")
      .filter((name) => name.length > 0)
      .map((name) => quoteIdent(name))
      .join(", ");
    return `${verb} ${base.toLowerCase()} (${names}) on ${target} ${direction} ${role}`;
  }
  const keyword = privilege.toLowerCase();
  assertPrivilege(keyword);
  return `${verb} ${keyword} on ${target} ${direction} ${role}`;
}

function defaultStatement(object: DefaultPrivilegeObject, schema: string, revoke: boolean): string {
  const privilege = object.identity.privilege.toLowerCase();
  assertPrivilege(privilege);
  const verb = revoke ? "revoke" : "grant";
  const direction = revoke ? "from" : "to";
  return `alter default privileges for role ${quoteIdent(object.identity.forRole)} in schema ${quoteIdent(schema)} ${verb} ${privilege} on ${objectKindSql(object.identity.objectKind)} ${direction} ${quoteIdent(object.identity.grantee)}`;
}

function grantTargetKey(object: GrantObjectRef): string | undefined {
  if (
    object.kind === "table" ||
    object.kind === "view" ||
    object.kind === "materializedView" ||
    object.kind === "sequence"
  ) {
    return identityKey({ kind: object.kind, namespace: object.namespace, name: object.name });
  }
  if (object.kind === "type") {
    return identityKey({ kind: "type", namespace: object.namespace, name: object.name });
  }
  if (object.kind !== "function" && object.kind !== "procedure") return undefined;
  const open = object.name.lastIndexOf("(");
  if (open < 0 || !object.name.endsWith(")")) return undefined;
  const name = object.name.slice(0, open);
  const args = object.name.slice(open + 1, -1);
  return identityKey({
    kind: "function",
    namespace: object.namespace,
    name,
    argTypes: args.length === 0 ? [] : args.split(","),
  });
}

function grantTarget(object: GrantObjectRef, schema: string, types: TypeHome): string {
  if (object.kind === "sequence") return `sequence ${qualify(schema, object.name)}`;
  if (object.kind === "function" || object.kind === "procedure") {
    return routineTarget(object.kind, object.name, routineSchema(object.namespace, schema), types);
  }
  if (object.kind === "namespace") {
    return `schema ${quoteIdent(routineSchema(object.namespace, schema))}`;
  }
  if (object.kind === "type") return `type ${qualify(schema, object.name)}`;
  return `table ${qualify(schema, object.name)}`;
}

function routineTarget(
  kind: "function" | "procedure",
  name: string,
  schema: string,
  types: TypeHome,
): string {
  const open = name.lastIndexOf("(");
  if (open < 0 || !name.endsWith(")")) return `${kind} ${qualify(schema, name)}()`;
  const fn = name.slice(0, open);
  // A part of `numeric(10,2)` names no type, so splitting on the comma changes nothing there.
  const args = name
    .slice(open + 1, -1)
    .split(",")
    .map((type) => typeInHome(type, types))
    .join(",");
  return `${kind} ${qualify(schema, fn)}(${args})`;
}

function objectKindSql(kind: string): string {
  if (kind === "function") return "functions";
  if (kind === "sequence") return "sequences";
  return "tables";
}

function assertPrivilege(privilege: string): void {
  if (!PRIVILEGE.test(privilege)) {
    throw new OkmError("invalid", `Privilege ${privilege} is not emitted.`, {
      fix: {
        summary:
          "Grants are select, insert, update, delete, truncate, references, trigger, maintain, execute, usage, and create.",
      },
    });
  }
}
