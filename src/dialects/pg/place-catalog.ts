/**
 * Places a `schema()` catalog into the namespace from `defineConfig`.
 *
 * `schema()` compiles `public`. Planning reads this copy, so two catalogs
 * on one database do not share table identities. `connect()` reads it too,
 * when a table names a namespace and no build artifact holds the hash. An `external` table keeps
 * the namespace from its snapshot. A catalog that is already `public` and
 * has no external namespace is returned as itself, so its hash does not change.
 *
 * Placement moves what the declaration left at the default. An object whose
 * declaration named its namespace stays there: `fn({ namespace })`, and what
 * `auditDdl({ into })` creates. Those are the `pinned` identities.
 */

import { catalog } from "../../contracts/catalog/build.js";
import { grantSlotKind, moveGrants } from "./role/grant-slot.js";
import { identityKey, staticNamespace } from "../../contracts/catalog/identity.js";
import { declaredFunctions } from "./constraint-index.js";
import { namesNamespace } from "./fn/call-mark.js";
import { callsPlaced, gettersPlaced, mapPartText } from "./part-text.js";
import { quoteIdent } from "./quote.js";
import { qualifyDefaults, sequenceUsers } from "./sequence-home.js";
import { isWatchFunctionName } from "./watch-path.js";
import { SESSION_PROVENANCE } from "../../contracts/catalog/policy.js";
import type {
  Catalog,
  CatalogObject,
  ConstraintObject,
  DependencyEdge,
  Namespace,
  ObjectIdentity,
  ObjectRef,
} from "../../contracts/catalog/types.js";

/**
 * Rewrites managed objects into `namespace` and external tables into `externalNamespaces`.
 *
 * @param source - Catalog from `schema()`, after ownership is stamped
 * @param namespace - Postgres schema this catalog owns. `public` is the default
 * @param externalNamespaces - SQL table name to the owning catalog's namespace
 * @param named - Identities whose declaration named a namespace. They stay where it put them
 * @param declared - SQL table name to the schema its `namespace` option names. The table, and
 *   what hangs on it (columns, indexes, constraints, policies, triggers, owned sequences), live there.
 *   `sequence-home.ts` says which sequences a column owns
 * @returns `source` when nothing moves, otherwise a new catalog
 */
export function placeCatalog(
  source: Catalog,
  namespace: string,
  externalNamespaces: ReadonlyMap<string, string>,
  named: readonly ObjectIdentity[] = [],
  declared: ReadonlyMap<string, string> = new Map(),
): Catalog {
  if (namespace === "public" && externalNamespaces.size === 0 && declared.size === 0) {
    return source;
  }
  const pinned = pinnedKeys(source, named);
  const homes = tableHomes(source, namespace, externalNamespaces, pinned, declared);
  const outside = outsideHomes(homes, namespace);
  let changed = false;
  const objects = source.objects.map((object) => {
    const moved = watchBody(relocateObject(object, homes, namespace, pinned), homes);
    const next = qualifiedText(moved, referencedOutside(moved, homes, outside, namespace));
    if (next !== object) changed = true;
    return next;
  });
  if (!changed) return source;
  retargetGrants(source.objects, objects);
  return catalog(qualifyDefaults(objects, namespace));
}

/** What a `schema()` result says about where its objects live. */
export type DeclaredPlacement = {
  /** SQL table name to the schema its `namespace` option names. Tables that set none are absent. */
  readonly tables: ReadonlyMap<string, string>;
  /** Functions whose declaration named a namespace. `fn({ namespace })` keeps them there. */
  readonly functions: readonly ObjectIdentity[];
};

/**
 * Reads the placement a schema declares, for `okm build` and for `connect()` without an artifact.
 *
 * @param built - The `schema()` result, or a placed copy of it
 */
export function declaredPlacement(built: {
  readonly model: Readonly<
    Record<string, { readonly sql: string; readonly namespace?: string | undefined }>
  >;
}): DeclaredPlacement {
  const tables = new Map<string, string>();
  for (const model of Object.values(built.model)) {
    if (model.namespace !== undefined) tables.set(model.sql, model.namespace);
  }
  const functions = declaredFunctions(built)
    .filter(namesNamespace)
    .map((item) => {
      const routine = item as { schema: string; name: string; argTypes: readonly string[] };
      return {
        kind: "function" as const,
        namespace: staticNamespace(routine.schema),
        name: routine.name,
        argTypes: routine.argTypes,
      };
    });
  return { tables, functions };
}

/**
 * Moves tables and sequences to other schemas in a catalog, with what hangs on them.
 *
 * The planner reads the catalog the last apply stored. When a table's `namespace` option changed,
 * that catalog still names the old schema, so a diff would drop the table and create it again.
 * This copy puts the table where the new declaration says, so the diff sees one table and the
 * planner writes `alter table ... set schema`. Columns, constraints, indexes, policies, triggers,
 * grants, and the edges other objects hold to them follow the table. A sequence moves only when
 * `targets` names it. Nothing else moves, and no grant slot changes.
 *
 * @param source - Catalog before the change
 * @param targets - SQL table or sequence name to the schema it moves to
 * @returns `source` when nothing moves, otherwise a new catalog
 */
export function relocateTables(source: Catalog, targets: ReadonlyMap<string, string>): Catalog {
  if (targets.size === 0) return source;
  const homes = tableNamespaces(source);
  for (const [name, home] of targets) if (homes.has(name)) homes.set(name, home);
  const moved = new Set(targets.keys());
  // Functions and everything not owned by a table keep their schema.
  const pinned = new Set(
    source.objects
      .filter((object) => ownerTable(object, homes) === undefined)
      .map((object) => identityKey(object.identity)),
  );
  let changed = false;
  const objects = source.objects.map((object) => {
    const owner = ownerTable(object, homes);
    const next =
      owner !== undefined && moved.has(owner)
        ? relocateObject(object, homes, "public", pinned)
        : relocateEdgesTo(object, homes, moved, pinned);
    if (next !== object) changed = true;
    return next;
  });
  return changed ? catalog(objects) : source;
}

/** SQL name to schema for every table and sequence. */
export function tableNamespaces(source: Catalog): Map<string, string> {
  const homes = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind === "table" && object.identity.namespace.form === "static") {
      homes.set(object.identity.name, object.identity.namespace.name);
    }
  }
  const tables = new Set(homes.keys());
  for (const object of source.objects) {
    if (object.kind !== "sequence" || object.identity.namespace.form !== "static") continue;
    if (!tables.has(object.identity.name)) {
      homes.set(object.identity.name, object.identity.namespace.name);
    }
  }
  return homes;
}

/** The table an object belongs to, or `undefined` for one that no table owns. */
function ownerTable(object: CatalogObject, homes: ReadonlyMap<string, string>): string | undefined {
  const identity = object.identity;
  switch (identity.kind) {
    case "table":
      return identity.name;
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return identity.parent.name;
    case "sequence":
      return homes.has(identity.name) ? identity.name : undefined;
    case "grant":
      return homes.has(identity.object.name) ? identity.object.name : undefined;
    default:
      return undefined;
  }
}

/** An object no moved table owns, with its edges to a moved table's objects pointed at the new schema. */
function relocateEdgesTo(
  source: CatalogObject,
  homes: ReadonlyMap<string, string>,
  moved: ReadonlySet<string>,
  pinned: ReadonlySet<string>,
): CatalogObject {
  let changed = false;
  const follow = (edge: DependencyEdge): DependencyEdge => {
    const owner = ownerTable({ identity: edge.target } as CatalogObject, homes);
    if (owner === undefined || !moved.has(owner)) return edge;
    const target = relocateIdentity(edge.target, homes, "public", pinned);
    if (target === edge.target) return edge;
    changed = true;
    return { target };
  };
  const dependencies = source.dependencies.map(follow);
  const uses = source.uses?.map(follow);
  const object = changed && uses !== undefined ? ({ ...source, uses } as CatalogObject) : source;
  const references = object.kind === "constraint" ? relocateReferences(object, homes) : undefined;
  if (
    object.kind === "constraint" &&
    references !== undefined &&
    references !== object.definition.references
  ) {
    return {
      ...object,
      definition: { ...object.definition, references },
      dependencies: changed ? dependencies : object.dependencies,
    } as CatalogObject;
  }
  return changed ? ({ ...object, dependencies } as CatalogObject) : object;
}

/**
 * The identities placement leaves where they are.
 *
 * What the declaration named, and what `auditDdl` creates in its own schema.
 */
function pinnedKeys(source: Catalog, named: readonly ObjectIdentity[]): ReadonlySet<string> {
  const keys = new Set(named.map((identity) => identityKey(identity)));
  for (const object of source.objects) {
    if (object.provenance.name === "auditDdl") keys.add(identityKey(object.identity));
  }
  return keys;
}

/**
 * Moves each grant slot to the schema `placeCatalog` just gave its object.
 *
 * The slot is keyed by schema and name while `schema()` compiles, which is
 * `public` unless the object's own namespace says otherwise. Placement changes
 * the object's schema and does not rewrite the slot. This covers every kind
 * `grantSlotKind` names: sequences, views, materialized views, functions, and
 * procedures.
 *
 * @param before - Catalog objects before placement
 * @param after - The same objects after placement, in the same order
 */
function retargetGrants(before: readonly CatalogObject[], after: readonly CatalogObject[]): void {
  for (const [index, moved] of after.entries()) {
    const original = before[index];
    if (original === undefined || moved === original) continue;
    const kind = grantSlotKind(moved);
    const from = staticHome(original);
    const to = staticHome(moved);
    if (kind === undefined || from === undefined || to === undefined) continue;
    moveGrants(kind, to.name, from.schema, to.schema);
  }
}

/** The schema and name of an object in a static namespace. */
function staticHome(object: CatalogObject): { schema: string; name: string } | undefined {
  const identity = object.identity;
  if (!("namespace" in identity) || !("name" in identity)) return undefined;
  if (identity.namespace.form !== "static") return undefined;
  return { schema: identity.namespace.name, name: identity.name };
}

/** The tables that live outside the catalog schema: external tables an owner's snapshot placed elsewhere. */
function outsideHomes(
  homes: ReadonlyMap<string, string>,
  namespace: string,
): ReadonlyMap<string, string> {
  const outside = new Map<string, string>();
  for (const [name, home] of homes) if (home !== namespace) outside.set(name, home);
  return outside;
}

/**
 * The tables a view or policy text has to name with their schema.
 *
 * Seen from the catalog schema those are the outside tables. A policy of an outside table is
 * read the other way round as well, so it names every table with its schema.
 */
function referencedOutside(
  object: CatalogObject,
  homes: ReadonlyMap<string, string>,
  outside: ReadonlyMap<string, string>,
  namespace: string,
): ReadonlyMap<string, string> {
  if (object.identity.kind !== "policy") return outside;
  const parent = object.identity.parent.namespace;
  return parent.form === "static" && parent.name !== namespace ? homes : outside;
}

/**
 * Names the schema of an outside table in a view or policy text.
 *
 * A view or policy prints `from "t"` and `join "t"`. That resolves through the
 * search path of whoever applies or reads it, which would find a same-named
 * table in the catalog schema. Placement knows the table's schema, so the text
 * says it: `from "oke"."t"`. The table's name still scopes its columns. Text
 * that names no outside table is returned as it is.
 */
function qualifiedText(object: CatalogObject, outside: ReadonlyMap<string, string>): CatalogObject {
  if (outside.size === 0) return object;
  if (object.kind === "view" || object.kind === "materializedView") {
    const query = qualifyTables(object.definition.query, outside);
    if (query === object.definition.query) return object;
    return { ...object, definition: { ...object.definition, query } } as CatalogObject;
  }
  if (object.kind === "policy") {
    const expression = qualifyTables(object.definition.expression, outside);
    const check =
      object.definition.check === undefined
        ? undefined
        : qualifyTables(object.definition.check, outside);
    if (expression === object.definition.expression && check === object.definition.check) {
      return object;
    }
    return {
      ...object,
      definition: { ...object.definition, expression, ...(check !== undefined ? { check } : {}) },
    } as CatalogObject;
  }
  return object;
}

/**
 * A watch function names `okm_changes` and the `via()` parents with their schema, as
 * `"public".x`. Each moves to where that table is placed.
 */
function watchBody(object: CatalogObject, homes: ReadonlyMap<string, string>): CatalogObject {
  if (object.kind !== "function" || !isWatchFunctionName(object.identity.name)) return object;
  let body = object.definition.body;
  for (const [name, home] of homes) {
    body = body.replaceAll(
      `"public".${quoteIdent(name)}`,
      `${quoteIdent(home)}.${quoteIdent(name)}`,
    );
  }
  if (body === object.definition.body) return object;
  return { ...object, definition: { ...object.definition, body } };
}

function qualifyTables(text: string, outside: ReadonlyMap<string, string>): string {
  let result = text;
  for (const [name, home] of outside) {
    const quoted = quoteIdent(name);
    result = result.replaceAll(
      new RegExp(`\\b(from|join) ${quoted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\.)`, "gi"),
      (_match, word: string) => `${word} ${quoteIdent(home)}.${quoted}`,
    );
  }
  return result;
}

function tableHomes(
  source: Catalog,
  namespace: string,
  externalNamespaces: ReadonlyMap<string, string>,
  pinned: ReadonlySet<string>,
  declared: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const homes = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind !== "table" && object.kind !== "view" && object.kind !== "materializedView") {
      continue;
    }
    if (pinned.has(identityKey(object.identity)) && object.identity.namespace.form === "static") {
      homes.set(object.identity.name, object.identity.namespace.name);
      continue;
    }
    const home =
      object.owner === "external"
        ? (externalNamespaces.get(object.identity.name) ?? namespace)
        : object.kind === "table"
          ? (declared.get(object.identity.name) ?? namespace)
          : namespace;
    homes.set(object.identity.name, home);
  }
  // A sequence one column owns lives where its table does.
  const users = sequenceUsers(source.objects);
  for (const object of source.objects) {
    if (object.kind !== "sequence" || pinned.has(identityKey(object.identity))) continue;
    const edge = object.dependencies.find((item) => item.target.kind === "table");
    const columns = users.get(object.identity.name);
    const owner =
      edge?.target.kind === "table"
        ? edge.target.name
        : columns?.length === 1
          ? columns[0]?.identity.parent.name
          : undefined;
    const home = owner === undefined ? undefined : homes.get(owner);
    if (home !== undefined && home !== namespace) homes.set(object.identity.name, home);
  }
  return homes;
}

function relocateObject(
  source: CatalogObject,
  homes: ReadonlyMap<string, string>,
  namespace: string,
  pinned: ReadonlySet<string>,
): CatalogObject {
  const object = relocateUses(source, homes, namespace, pinned);
  const dependencies = relocateEdges(object.dependencies, homes, namespace, pinned);
  if (object.kind === "eventTrigger") {
    const calls = relocateCalls(object.definition.calls, namespace, pinned);
    if (dependencies === object.dependencies && calls === object.definition.calls) return object;
    return {
      ...object,
      definition: { ...object.definition, calls },
      dependencies,
    };
  }
  if (object.kind === "extension") {
    if (object.definition.schema === "public" && namespace !== "public") {
      return { ...object, definition: { ...object.definition, schema: namespace }, dependencies };
    }
    return dependencies === object.dependencies ? object : { ...object, dependencies };
  }
  if (object.kind === "role") {
    return dependencies === object.dependencies ? object : { ...object, dependencies };
  }
  const identity = relocateIdentity(object.identity, homes, namespace, pinned);
  if (object.kind === "policy")
    return relocatePolicy(object, identity, dependencies, namespace, pinned);
  if (object.kind === "constraint") {
    const references = relocateReferences(object, homes);
    if (
      identity === object.identity &&
      references === object.definition.references &&
      dependencies === object.dependencies
    ) {
      return object;
    }
    if (references === undefined || references === object.definition.references) {
      return { ...object, identity, dependencies } as CatalogObject;
    }
    return {
      ...object,
      identity,
      definition: { ...object.definition, references },
      dependencies,
    } as CatalogObject;
  }
  if (object.kind === "trigger") {
    const calls = relocateCalls(object.definition.calls, namespace, pinned);
    if (
      identity === object.identity &&
      dependencies === object.dependencies &&
      calls === object.definition.calls
    ) {
      return object;
    }
    if (calls === object.definition.calls) {
      return { ...object, identity, dependencies } as CatalogObject;
    }
    return {
      ...object,
      identity,
      definition: { ...object.definition, calls },
      dependencies,
    } as CatalogObject;
  }
  if (object.kind === "function" && object.provenance.name === SESSION_PROVENANCE) {
    // The body names the verifier and the key table as `"public".x`. They move with the namespace.
    const body = object.definition.body.replaceAll('"public".', `${quoteIdent(namespace)}.`);
    if (body !== object.definition.body) {
      return {
        ...object,
        identity,
        dependencies,
        definition: { ...object.definition, body },
      } as CatalogObject;
    }
  }
  if (identity === object.identity && dependencies === object.dependencies) return object;
  return { ...object, identity, dependencies } as CatalogObject;
}

/** Moves what an object uses, and the schema its typed calls name. */
function relocateUses(
  object: CatalogObject,
  homes: ReadonlyMap<string, string>,
  namespace: string,
  pinned: ReadonlySet<string>,
): CatalogObject {
  if (object.uses === undefined) return object;
  const uses = relocateEdges(object.uses, homes, namespace, pinned);
  if (uses === object.uses) return object;
  const moved = { ...object, uses };
  if (moved.kind === "view" || moved.kind === "materializedView") {
    const query = gettersPlaced(moved.definition.query, uses);
    return { ...moved, definition: { ...moved.definition, query } } as CatalogObject;
  }
  return moved.kind === "column" || moved.kind === "constraint" || moved.kind === "index"
    ? mapPartText(moved, (text) => callsPlaced(text, uses))
    : moved;
}

/**
 * Moves a trigger's called function into the placed namespace.
 *
 * Dependency edges relocate separately. The call record must move too, or a
 * serialize/parse round trip rebuilds the edge from `calls.namespace` and
 * raises OKM1020 against the placed function (B-47). A function whose
 * declaration named its namespace does not move.
 *
 * @param calls - Trigger call record from `schema()` (`public`)
 * @param namespace - Namespace from `defineConfig`
 * @param pinned - Identities placement leaves where they are
 * @returns The same record, or one with a moved namespace
 */
function relocateCalls(
  calls: {
    readonly namespace: Namespace;
    readonly name: string;
    readonly argTypes: readonly string[];
  },
  namespace: string,
  pinned: ReadonlySet<string>,
): {
  readonly namespace: Namespace;
  readonly name: string;
  readonly argTypes: readonly string[];
} {
  if (pinned.has(identityKey({ kind: "function", ...calls }))) return calls;
  const moved = moveNamespace(calls.namespace, namespace);
  if (moved === calls.namespace) return calls;
  return { ...calls, namespace: moved };
}

/**
 * Moves a policy with the functions it calls.
 *
 * The call text names the schema, so it moves with the function: `"public"."f"(` becomes
 * `"oke"."f"(` when `f` is placed in `oke`. Without it the policy would call a function
 * that is no longer there.
 */
function relocatePolicy(
  object: CatalogObject & { readonly kind: "policy" },
  identity: ObjectIdentity,
  dependencies: readonly DependencyEdge[],
  namespace: string,
  pinned: ReadonlySet<string>,
): CatalogObject {
  const before = object.definition.calls;
  const calls = before?.map((call) => relocateCalls(call, namespace, pinned));
  const moved = before?.some((call, index) => call !== calls?.[index]) === true;
  if (identity === object.identity && dependencies === object.dependencies && !moved) {
    return object;
  }
  let expression = object.definition.expression;
  let check = object.definition.check;
  for (const [index, call] of (before ?? []).entries()) {
    const to = calls?.[index];
    if (to === undefined || to === call) continue;
    const from = callText(call);
    const next = callText(to);
    expression = expression.replaceAll(from, next);
    if (check !== undefined) check = check.replaceAll(from, next);
  }
  return {
    ...object,
    identity,
    definition: {
      ...object.definition,
      expression,
      ...(check !== undefined ? { check } : {}),
      ...(calls !== undefined ? { calls } : {}),
    },
    dependencies,
  } as CatalogObject;
}

/** The start of a typed call as `index-print` writes it. */
function callText(call: { readonly namespace: Namespace; readonly name: string }): string {
  const schema = call.namespace.form === "static" ? call.namespace.name : "";
  return `${quoteIdent(schema)}.${quoteIdent(call.name)}(`;
}

function relocateReferences(
  object: ConstraintObject,
  homes: ReadonlyMap<string, string>,
): ConstraintObject["definition"]["references"] {
  const references = object.definition.references;
  if (references === undefined) return undefined;
  const home = homes.get(references.parent.name);
  if (home === undefined) return references;
  const parent = moveRef(references.parent, home);
  if (parent === references.parent) return references;
  return { ...references, parent };
}

function relocateEdges(
  edges: readonly DependencyEdge[],
  homes: ReadonlyMap<string, string>,
  namespace: string,
  pinned: ReadonlySet<string>,
): readonly DependencyEdge[] {
  let changed = false;
  const next = edges.map((edge) => {
    const target = relocateIdentity(edge.target, homes, namespace, pinned);
    if (target === edge.target) return edge;
    changed = true;
    return { target };
  });
  return changed ? next : edges;
}

function relocateIdentity(
  identity: ObjectIdentity,
  homes: ReadonlyMap<string, string>,
  namespace: string,
  pinned: ReadonlySet<string>,
): ObjectIdentity {
  if (pinned.has(identityKey(identity))) return identity;
  // A table of the same name does not give a configuration its namespace.
  if (identity.kind === "function" || identity.kind === "searchLanguage") {
    const moved = moveNamespace(identity.namespace, namespace);
    return moved === identity.namespace ? identity : { ...identity, namespace: moved };
  }
  if (
    identity.kind === "role" ||
    identity.kind === "extension" ||
    identity.kind === "eventTrigger"
  ) {
    return identity;
  }
  if (
    identity.kind === "column" ||
    identity.kind === "index" ||
    identity.kind === "constraint" ||
    identity.kind === "trigger" ||
    identity.kind === "policy"
  ) {
    const home = homes.get(identity.parent.name) ?? namespace;
    const parent = moveRef(identity.parent, home);
    if (parent === identity.parent) return identity;
    return { ...identity, parent };
  }
  if (identity.kind === "grant") {
    const home = homes.get(identity.object.name) ?? namespace;
    const moved = moveNamespace(identity.object.namespace, home);
    if (moved === identity.object.namespace) return identity;
    return { ...identity, object: { ...identity.object, namespace: moved } };
  }
  if (identity.kind === "defaultPrivilege") {
    const moved = moveNamespace(identity.namespace, namespace);
    if (moved === identity.namespace) return identity;
    return { ...identity, namespace: moved };
  }
  if (
    identity.kind === "table" ||
    identity.kind === "view" ||
    identity.kind === "materializedView" ||
    identity.kind === "sequence" ||
    identity.kind === "type"
  ) {
    const home = homes.get(identity.name) ?? namespace;
    const moved = moveNamespace(identity.namespace, home);
    if (moved === identity.namespace) return identity;
    return { ...identity, namespace: moved };
  }
  return identity;
}

function moveRef(ref: ObjectRef, namespace: string): ObjectRef {
  const moved = moveNamespace(ref.namespace, namespace);
  if (moved === ref.namespace) return ref;
  return { ...ref, namespace: moved };
}

function moveNamespace(namespace: Namespace, name: string): Namespace {
  if (namespace.form !== "static" || namespace.name === name) return namespace;
  return staticNamespace(name);
}
