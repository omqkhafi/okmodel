/**
 * Role and grant records for `defineConfig({ roles })`.
 *
 * `schema()` does not import this module. Tooling calls {@link attachRoles}.
 * Role creation is `okm roles apply`, not a migration. Default privileges are
 * not emitted.
 */

import { catalog } from "../../../contracts/catalog/build.js";
import { staticNamespace } from "../../../contracts/catalog/identity.js";
import { grantObject, roleObject } from "../../../contracts/catalog/privilege.js";
import { functionObject } from "../../../contracts/catalog/routine.js";
import type {
  Catalog,
  CatalogObject,
  GrantObject,
  GrantObjectRef,
  ObjectIdentity,
  Provenance,
} from "../../../contracts/catalog/types.js";
import { OkmError } from "../../../contracts/error.js";
import { SESSION_PROVENANCE } from "../../../contracts/catalog/policy.js";
import { quoteIdent } from "../quote.js";
import { type NormalizedRole, type RolesInput, normalizeRoles } from "./config.js";
import { routineGrantName } from "./grant-name.js";
import { grantSlotKind, readGrants } from "./grant-slot.js";
import { readTypeGrant } from "../composite-mark.js";
import { expandGrants, type GrantWarning } from "./grants.js";
import { columnList, columnPrivilege } from "./sql.js";

export type { RolesInput } from "./config.js";

/**
 * Columns of one table, for the reporting role's hidden-column rule.
 *
 * `hidden` is true for `.hidden()` and for `hidden({ filterable: true })`, the default of a
 * generated `tsvector` included.
 */
export type TableExposure = {
  /** SQL table name. */
  readonly table: string;
  /** Field name and SQL name. `hidden` is left out of the reporting role. */
  readonly columns: readonly {
    readonly field: string;
    readonly sql: string;
    readonly hidden: boolean;
    readonly sensitive?: boolean;
    /**
     * A generated `tsvector` hidden only by default. The reporting role gets it when it holds
     * every column in `reads`. `undefined` reads are unknown.
     */
    readonly vector?: { readonly reads: readonly string[] | undefined };
  }[];
};

const PROVENANCE: Provenance = { origin: "file", name: "roles" };

const RELATION = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;
const READ = ["SELECT"] as const;
const ROUTINE = ["EXECUTE"] as const;
const SEQUENCE = ["USAGE", "SELECT"] as const;

/**
 * Adds role, grant, and default-privilege objects to a catalog.
 *
 * Objects without `grants` keep the baseline: `app` receives DML, execute, and
 * sequence usage; `reporting` receives select. A type without `grants` is left
 * alone. PostgreSQL already grants USAGE on a type to PUBLIC, so a baseline
 * grant would rewrite every schema that has an enum. An object with `grants`
 * uses that option as the truth for managed roles. Role rows are external, so
 * the plan does not create them.
 *
 * @param source - Catalog from `schema()`
 * @param input - Migration role, application role, and any custom roles
 * @param exposure - Hidden columns. Omitted when no table hides one
 * @param tableGrants - SQL table name to the table's `grants` option
 * @param floor - Lowest PostgreSQL major the project runs on
 * @param home - The namespace `okm roles apply` grants the app role USAGE on. Defaults to `public`
 * @returns A catalog that includes those objects
 */
export function attachRoles(
  source: Catalog,
  input: RolesInput,
  exposure?: readonly TableExposure[],
  tableGrants?: ReadonlyMap<string, unknown>,
  floor?: number,
  home?: string,
): Catalog {
  const contributed = contributeRoles(input, source.objects, exposure, tableGrants, floor, home);
  return catalog([...source.objects, ...contributed.objects]);
}

type Contributed = {
  readonly objects: readonly CatalogObject[];
  readonly warnings: readonly GrantWarning[];
};

/**
 * Catalog records for one `roles` configuration.
 *
 * @param input - Roles config
 * @param built - Objects already in the catalog
 * @param exposure - Hidden columns
 * @param tableGrants - SQL table name to the table's `grants` option
 * @param floor - Lowest PostgreSQL major the project runs on
 * @param home - The namespace `okm roles apply` grants the app role USAGE on
 * @returns Role and grant records, and warnings
 */
function contributeRoles(
  input: RolesInput,
  built: readonly CatalogObject[],
  exposure?: readonly TableExposure[],
  tableGrants?: ReadonlyMap<string, unknown>,
  floor?: number,
  home = "public",
): Contributed {
  const roles = normalizeRoles(input);
  const app = roles.find((entry) => entry.key === "app");
  const reporting = roles.find((entry) => entry.key === "reporting");
  if (app === undefined || roles.some((entry) => entry.key === "migration") === false) {
    throw new OkmError("OKM1910", "roles needs migration and app.", {
      fix: { summary: "Set roles.migration and roles.app." },
    });
  }
  const objects: CatalogObject[] = [];
  const warnings: GrantWarning[] = [];
  for (const entry of [...roles].sort((left, right) => (left.name < right.name ? -1 : 1))) {
    objects.push(
      roleObject({
        name: entry.name,
        owner: "external",
        provenance: PROVENANCE,
        login: entry.env !== undefined,
        inherit: true,
      }),
    );
  }
  const roleIdentity = (name: string): ObjectIdentity => ({ kind: "role", name });
  const namespaces = new Set<string>();
  const exposed = indexExposure(exposure);
  const columnGrants = new Map<string, PendingColumnGrant>();
  const declared = new Set<string>();
  const options = reporting === undefined ? withoutAuditReader(tableGrants, built) : tableGrants;
  const withoutApp = sequencesWithoutApp(built, roles, app.name, home, options);
  for (const object of built) {
    if (object.owner === "ignored" || object.owner === "external") continue;
    const ref = grantRef(object);
    if (ref === undefined) continue;
    if (object.kind === "sequence" && withoutApp.has(object.identity.name)) {
      // The app role has no grant on the table this sequence belongs to, so it reaches nothing there.
      namespaces.add(ref.namespace.form === "static" ? ref.namespace.name : "public");
      declared.add(objectKey(object));
      continue;
    }
    const namespace = ref.namespace.form === "static" ? ref.namespace.name : "public";
    namespaces.add(namespace);
    const option = objectGrants(object, namespace, options);
    if (option !== undefined) {
      declared.add(objectKey(object));
      const expanded = expandGrants(option, ref.kind, roles, objectLabel(object));
      warnings.push(...expanded.warnings);
      if (object.kind === "view" && object.definition.securityInvoker === true) {
        warnings.push({
          summary: `${objectLabel(object)} is an invoker view. ${app.name} needs the base privilege on the underlying tables.`,
        });
      }
      for (const grant of expanded.grants) {
        objects.push(
          grantObject({
            role: grant.role,
            object: ref,
            privilege: grant.privilege,
            provenance: PROVENANCE,
            dependencies: [
              roleIdentity(grant.role === "public" ? app.name : grant.role),
              objectIdentity(object),
            ],
          }),
        );
      }
      continue;
    }
    if (ref.kind === "type") continue;
    for (const privilege of privilegesFor(ref.kind)) {
      objects.push(
        grantObject({
          role: app.name,
          object: ref,
          privilege,
          provenance: PROVENANCE,
          dependencies: [roleIdentity(app.name), objectIdentity(object)],
        }),
      );
    }
  }
  const relations = built.filter(
    (object) =>
      object.owner !== "ignored" &&
      object.owner !== "external" &&
      (object.kind === "table" || object.kind === "view" || object.kind === "materializedView") &&
      !declared.has(objectKey(object)),
  );
  const schemas = namespaces.size === 0 ? ["public"] : [...namespaces].sort();
  for (const name of schemas) {
    const namespace = staticNamespace(name);
    const schemaGrants = readGrants("namespace", name, name);
    if (schemaGrants !== undefined) {
      const expanded = expandGrants(schemaGrants, "schema", roles, `schema ${name}`);
      warnings.push(...expanded.warnings);
      for (const grant of expanded.grants) {
        objects.push(
          grantObject({
            role: grant.role,
            object: { kind: "namespace", namespace, name },
            privilege: grant.privilege,
            provenance: PROVENANCE,
            dependencies: [roleIdentity(grant.role === "public" ? app.name : grant.role)],
          }),
        );
      }
    } else if (reporting !== undefined) {
      objects.push(
        grantObject({
          role: reporting.name,
          object: { kind: "namespace", namespace, name },
          privilege: "USAGE",
          provenance: PROVENANCE,
          dependencies: [roleIdentity(reporting.name)],
        }),
      );
    }
  }
  if (reporting !== undefined) {
    for (const object of relations) {
      const ref = grantRef(object);
      if (ref === undefined) continue;
      noteReportingSelect(columnGrants, objects, reporting.name, object, ref, exposed, built);
    }
  }
  for (const pending of [...columnGrants.values()].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  )) {
    const target = pending.target;
    objects.push(
      grantObject({
        role: pending.role,
        object: pending.object,
        privilege: columnPrivilege(pending.privilege, [...pending.columns].sort()),
        provenance: PROVENANCE,
        dependencies: [roleIdentity(pending.role), target.identity],
      }),
    );
  }
  if (reporting !== undefined) grantVectors(objects, reporting.name, exposed);
  for (const object of built) {
    if (object.kind !== "materializedView") continue;
    if (object.owner === "ignored" || object.owner === "external") continue;
    noteMatviewRefresh(objects, app.name, object, floor);
  }
  noteSessionAccess(objects, built, roles);
  noteNamespaceUsage(objects, roles, home);
  return { objects, warnings };
}

/**
 * EXECUTE on the signed-context getters for every declared role a policy names, and the reporting role.
 *
 * A getter runs as its caller, and the policy calls it, so a role in `to:` that cannot execute it
 * is refused before the policy reads a row. The reporting role reads through the generated tenant
 * policies, which name no role. PUBLIC holds EXECUTE until a project revokes it. The
 * namespace USAGE follows from the grant.
 */
function noteSessionAccess(
  objects: CatalogObject[],
  built: readonly CatalogObject[],
  roles: readonly NormalizedRole[],
): void {
  const named = new Set<string>();
  for (const object of built) {
    if (object.kind !== "policy" || object.owner === "ignored" || object.owner === "external") {
      continue;
    }
    for (const role of object.definition.roles ?? []) named.add(role);
  }
  const reporting = roles.find((entry) => entry.key === "reporting")?.name;
  if (reporting !== undefined) named.add(reporting);
  const migration = roles.find((entry) => entry.key === "migration")?.name;
  const declared = roles
    .filter((entry) => named.has(entry.name) && entry.name !== migration)
    .map((entry) => entry.name);
  if (declared.length === 0) return;
  const held = heldGrants(objects);
  for (const object of built) {
    if (object.kind !== "function" || object.provenance.name !== SESSION_PROVENANCE) continue;
    const ref = grantRef(object);
    if (ref === undefined) continue;
    for (const role of declared) {
      const grant = grantObject({
        role,
        object: ref,
        privilege: "EXECUTE",
        provenance: PROVENANCE,
        dependencies: [{ kind: "role", name: role }, object.identity],
      });
      const key = grantKey(grant);
      if (held.has(key)) continue;
      held.add(key);
      objects.push(grant);
    }
  }
}

/**
 * USAGE on the namespace of every object a role is granted a privilege on.
 *
 * Without it a role that holds `select` on `oke.runs` fails with `permission denied for schema oke`.
 * Only objects this catalog owns reach here, so a schema another catalog owns gets no grant from
 * this one. The migration role owns its schemas, and the app role's USAGE on `home` is `okm roles apply`.
 */
function noteNamespaceUsage(
  objects: CatalogObject[],
  roles: readonly NormalizedRole[],
  home: string,
): void {
  const migration = roles.find((entry) => entry.key === "migration")?.name;
  const app = roles.find((entry) => entry.key === "app")?.name;
  const held = heldGrants(objects);
  const wanted = new Map<string, { readonly role: string; readonly schema: string }>();
  for (const object of objects) {
    if (object.kind !== "grant") continue;
    const { role, object: target } = object.identity;
    if (role === "public" || role === migration || target.kind === "namespace") continue;
    if (target.namespace.form !== "static") continue;
    const schema = target.namespace.name;
    if (role === app && schema === home) continue;
    wanted.set(`${role}\0${schema}`, { role, schema });
  }
  const ordered = [...wanted.values()].sort((left, right) =>
    `${left.schema}\0${left.role}` < `${right.schema}\0${right.role}` ? -1 : 1,
  );
  for (const { role, schema } of ordered) {
    const grant = grantObject({
      role,
      object: { kind: "namespace", namespace: staticNamespace(schema), name: schema },
      privilege: "USAGE",
      provenance: PROVENANCE,
      dependencies: [{ kind: "role", name: role }],
    });
    if (!held.has(grantKey(grant))) objects.push(grant);
  }
}

function heldGrants(objects: readonly CatalogObject[]): Set<string> {
  return new Set(objects.flatMap((object) => (object.kind === "grant" ? [grantKey(object)] : [])));
}

function grantKey(object: GrantObject): string {
  const target = object.identity.object;
  const schema =
    target.namespace.form === "static" ? target.namespace.name : target.namespace.pattern;
  return [object.identity.role, target.kind, schema, target.name, object.identity.privilege].join(
    "\0",
  );
}

function noteMatviewRefresh(
  objects: CatalogObject[],
  app: string,
  object: CatalogObject & { readonly kind: "materializedView" },
  floor: number | undefined,
): void {
  const namespace = object.identity.namespace;
  const schema = namespace.form === "static" ? namespace.name : "public";
  const ref = grantRef(object);
  if (ref === undefined) return;
  if (floor !== undefined && floor >= 17) {
    objects.push(
      grantObject({
        role: app,
        object: ref,
        privilege: "MAINTAIN",
        provenance: PROVENANCE,
        dependencies: [{ kind: "role", name: app }, object.identity],
      }),
    );
    return;
  }
  const name = `okm_refresh_${object.identity.name}`;
  if (name.length > 63) {
    throw new OkmError("OKM1910", `Refresh function ${name} is longer than 63 bytes.`, {
      fix: { summary: "Shorten the materialized view name, or set minPostgres to 17 or newer." },
    });
  }
  const fn = functionObject({
    name,
    namespace: object.identity.namespace,
    language: "plpgsql",
    returns: "void",
    security: "definer",
    searchPath: schema,
    body: `begin refresh materialized view ${quoteIdent(object.identity.name)}; end`,
    fromRoles: true,
    provenance: PROVENANCE,
  });
  objects.push(fn);
  objects.push(
    grantObject({
      role: app,
      object: {
        kind: "function",
        namespace: object.identity.namespace,
        name: `${name}()`,
      },
      privilege: "EXECUTE",
      provenance: PROVENANCE,
      dependencies: [{ kind: "role", name: app }, fn.identity],
    }),
  );
}

/**
 * Adds a generated `tsvector` to the reporting role's column list when the role holds every
 * column it reads. The words of a column can be read back from the vector, so a hidden or
 * sensitive source, one the list leaves out, or unknown sources keep it out.
 */
function grantVectors(
  objects: CatalogObject[],
  role: string,
  exposed: ReadonlyMap<string, TableExposure>,
): void {
  for (const [at, object] of objects.entries()) {
    if (object.kind !== "grant" || object.identity.role !== role) continue;
    const { object: target, privilege } = object.identity;
    if (target.kind !== "table") continue;
    const list = columnList(privilege);
    if (list?.base !== "SELECT") continue;
    const columns = exposed.get(target.name)?.columns ?? [];
    const open = new Set(
      list.columns.filter((name) =>
        columns.some((column) => column.sql === name && !column.hidden && !column.sensitive),
      ),
    );
    const added = columns.filter(
      (column) =>
        !list.columns.includes(column.sql) &&
        column.vector?.reads?.every((name) => open.has(name)) === true,
    );
    if (added.length === 0) continue;
    objects[at] = grantObject({
      role,
      object: target,
      privilege: columnPrivilege("SELECT", [...list.columns, ...added.map((item) => item.sql)]),
      provenance: PROVENANCE,
      dependencies: object.dependencies.map((edge) => edge.target),
    });
  }
}

type PendingColumnGrant = {
  readonly key: string;
  readonly role: string;
  readonly privilege: "SELECT" | "UPDATE";
  readonly object: GrantObjectRef;
  readonly target: CatalogObject;
  readonly columns: Set<string>;
};

function grantRef(object: CatalogObject): GrantObjectRef | undefined {
  if (object.kind === "table" || object.kind === "view" || object.kind === "materializedView") {
    return { kind: object.kind, namespace: object.identity.namespace, name: object.identity.name };
  }
  if (object.kind === "sequence") {
    return { kind: "sequence", namespace: object.identity.namespace, name: object.identity.name };
  }
  if (object.kind === "function") {
    return {
      kind: object.definition.routine === "procedure" ? "procedure" : "function",
      namespace: object.identity.namespace,
      name: routineGrantName(object.identity),
    };
  }
  if (object.kind === "type") {
    return { kind: "type", namespace: object.identity.namespace, name: object.identity.name };
  }
  return undefined;
}

function privilegesFor(kind: GrantObjectRef["kind"]): readonly string[] {
  if (kind === "function" || kind === "procedure") return ROUTINE;
  if (kind === "sequence") return SEQUENCE;
  if (kind === "materializedView") return READ;
  if (kind === "namespace") return [];
  if (kind === "type") return ["USAGE"];
  return RELATION;
}

function objectIdentity(object: CatalogObject): ObjectIdentity {
  return object.identity;
}

function indexExposure(
  exposure: readonly TableExposure[] | undefined,
): ReadonlyMap<string, TableExposure> {
  const indexed = new Map<string, TableExposure>();
  for (const table of exposure ?? []) indexed.set(table.table, table);
  return indexed;
}

function noteReportingSelect(
  pending: Map<string, PendingColumnGrant>,
  objects: CatalogObject[],
  role: string,
  target: CatalogObject,
  ref: GrantObjectRef,
  exposed: ReadonlyMap<string, TableExposure>,
  built: readonly CatalogObject[],
): void {
  const key = columnKey(role, ref, "SELECT");
  const declared = pending.get(key);
  if (ref.kind === "view" || ref.kind === "materializedView") {
    if (declared !== undefined) return;
    objects.push(selectGrant(role, ref, target));
    return;
  }
  const visible = visibleColumns(ref.name, exposed, built);
  const hidden = hiddenColumns(ref.name, exposed);
  if (hidden.size === 0) {
    pending.delete(key);
    objects.push(selectGrant(role, ref, target));
    return;
  }
  const columns = new Set<string>(visible);
  for (const name of declared?.columns ?? []) columns.add(name);
  if (columns.size === 0) {
    pending.delete(key);
    return;
  }
  const next = declared ?? openColumnGrant(role, ref, "SELECT", target);
  next.columns.clear();
  for (const name of columns) next.columns.add(name);
  pending.set(key, next);
}

function selectGrant(role: string, ref: GrantObjectRef, target: CatalogObject): CatalogObject {
  return grantObject({
    role,
    object: ref,
    privilege: "SELECT",
    provenance: PROVENANCE,
    dependencies: [{ kind: "role", name: role }, target.identity],
  });
}

function objectGrants(
  object: CatalogObject,
  namespace: string,
  tableGrants: ReadonlyMap<string, unknown> | undefined,
): unknown {
  // The key table of a signed session holds what signs a context. No role is granted it, whatever the baseline says.
  if (object.kind === "table" && object.provenance.name === SESSION_PROVENANCE) return {};
  if (object.kind === "table") return tableGrants?.get(object.identity.name);
  if (object.kind === "type") return readTypeGrant(namespace, object.identity.name);
  const slot = grantSlotKind(object);
  return slot === undefined ? undefined : readGrants(slot, namespace, named(object));
}

/**
 * The table grants without the `reporting: "read"` that `auditDdl()` puts on its tables.
 *
 * The preset cannot know whether the config has a reporting role. With none there is no reader, and
 * the empty grants keep the tables closed to the app role. A `reporting` grant the schema wrote
 * itself still names a role that is missing.
 */
function withoutAuditReader(
  tableGrants: ReadonlyMap<string, unknown> | undefined,
  built: readonly CatalogObject[],
): ReadonlyMap<string, unknown> {
  const grants = new Map(tableGrants);
  for (const object of built) {
    if (object.kind === "table" && object.provenance.name === "auditDdl") {
      grants.set(object.identity.name, {});
    }
  }
  return grants;
}

/**
 * Names of the sequences that belong to a table outside `home` where the app role holds no grant.
 *
 * The baseline gives the app role every sequence. A sequence in a namespace the app has no grants in
 * would still give it USAGE on that namespace, so it follows its table's declaration.
 */
function sequencesWithoutApp(
  built: readonly CatalogObject[],
  roles: readonly NormalizedRole[],
  app: string,
  home: string,
  tableGrants: ReadonlyMap<string, unknown> | undefined,
): ReadonlySet<string> {
  const closed = new Set<string>();
  for (const object of built) {
    if (object.kind !== "table" || object.owner === "ignored" || object.owner === "external")
      continue;
    if (object.identity.namespace.form !== "static" || object.identity.namespace.name === home)
      continue;
    const option = tableGrants?.get(object.identity.name);
    if (option === undefined) continue;
    const { grants } = expandGrants(option, "table", roles, `table ${object.identity.name}`);
    if (grants.some((grant) => grant.role === app || grant.role === "public")) continue;
    closed.add(object.identity.name);
  }
  const names = new Set<string>();
  for (const object of built) {
    if (object.kind !== "sequence") continue;
    for (const edge of object.dependencies) {
      if (edge.target.kind === "table" && closed.has(edge.target.name))
        names.add(object.identity.name);
    }
  }
  return names;
}

function objectKey(object: CatalogObject): string {
  return `${object.kind}:${named(object)}`;
}

function objectLabel(object: CatalogObject): string {
  return `${object.kind} ${named(object)}`;
}

function named(object: CatalogObject): string {
  if (
    object.kind === "table" ||
    object.kind === "view" ||
    object.kind === "materializedView" ||
    object.kind === "function" ||
    object.kind === "sequence" ||
    object.kind === "type"
  ) {
    return object.identity.name;
  }
  return object.kind;
}

function openColumnGrant(
  role: string,
  object: GrantObjectRef,
  privilege: "SELECT" | "UPDATE",
  target: CatalogObject,
): PendingColumnGrant {
  return {
    key: columnKey(role, object, privilege),
    role,
    privilege,
    object,
    target,
    columns: new Set(),
  };
}

function columnKey(role: string, object: GrantObjectRef, privilege: string): string {
  const namespace =
    object.namespace.form === "static" ? object.namespace.name : object.namespace.pattern;
  return `${role}\0${object.kind}\0${namespace}\0${object.name}\0${privilege}`;
}

function visibleColumns(
  table: string,
  exposed: ReadonlyMap<string, TableExposure>,
  built: readonly CatalogObject[],
): readonly string[] {
  const known = exposed.get(table);
  if (known !== undefined) {
    return known.columns.filter((column) => !column.hidden).map((column) => column.sql);
  }
  return built.flatMap((object) =>
    object.kind === "column" && object.identity.parent.name === table ? [object.identity.name] : [],
  );
}

function hiddenColumns(
  table: string,
  exposed: ReadonlyMap<string, TableExposure>,
): ReadonlySet<string> {
  const known = exposed.get(table);
  return new Set(
    (known?.columns ?? []).filter((column) => column.hidden).map((column) => column.sql),
  );
}
