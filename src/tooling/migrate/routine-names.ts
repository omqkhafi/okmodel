/**
 * One spelling of a routine's identity in the two catalogs of a comparison.
 *
 * A function is identified by its argument types. The schema writes `since(timestamp)` and the
 * server prints `since(timestamp without time zone)`, so their identity keys differ as text. The
 * stored catalog keeps what the schema wrote, because its hash covers it. Only the catalog that
 * is compared takes the declared spelling, here.
 */

import { identityKey, namespaceToJson } from "../../contracts/catalog/identity.js";
import { normaliseEdges } from "../../contracts/catalog/object.js";
import type {
  Catalog,
  CatalogObject,
  DependencyEdge,
  FunctionIdentity,
  GrantObjectRef,
  Namespace,
  ObjectIdentity,
  TriggerCall,
} from "../../contracts/catalog/types.js";
import { routineTypeName } from "../../dialects/type-name.js";

/** Declared function identities by the key of the function in one spelling. */
type Spelled = ReadonlyMap<string, FunctionIdentity>;

/**
 * `source` with each function named the way `declared` names it.
 *
 * Everything that names the function follows: edges, calls, and grants. Two overloads whose types
 * really differ have two keys, so each keeps its own function.
 *
 * @param source - The live or stored catalog
 * @param declared - The catalog it is compared with
 * @returns `source` when no function is spelled in another way
 */
export function withDeclaredRoutines(source: Catalog, declared: Catalog): Catalog {
  const wanted = declaredRoutines(declared);
  const spelled = new Map<string, FunctionIdentity>();
  const grants = new Map<string, string>();
  for (const { identity } of source.objects) {
    const next = identity.kind === "function" ? wanted.get(routineKey(identity)) : undefined;
    if (identity.kind !== "function" || next === undefined) continue;
    const key = identityKey(identity);
    if (identityKey(next) === key) continue;
    spelled.set(key, next);
    grants.set(grantKey(identity.namespace, grantName(identity)), grantName(next));
  }
  if (spelled.size === 0) return source;
  return {
    version: source.version,
    objects: source.objects.map((object) => respell(object, spelled, grants)),
  };
}

function declaredRoutines(declared: Catalog): Spelled {
  const wanted = new Map<string, FunctionIdentity>();
  for (const { identity } of declared.objects) {
    if (identity.kind === "function") wanted.set(routineKey(identity), identity);
  }
  return wanted;
}

function routineKey(identity: FunctionIdentity): string {
  return identityKey({ ...identity, argTypes: identity.argTypes.map(routineTypeName) });
}

/** How a grant names a function: `since(integer,double precision)`. */
function grantName(identity: FunctionIdentity): string {
  return `${identity.name}(${identity.argTypes.join(",")})`;
}

function grantKey(namespace: Namespace, name: string): string {
  return JSON.stringify([namespaceToJson(namespace), name]);
}

function respell(
  object: CatalogObject,
  spelled: Spelled,
  grants: ReadonlyMap<string, string>,
): CatalogObject {
  const next = {
    ...object,
    identity: respellIdentity(object.identity, spelled, grants),
    dependencies: respellEdges(object.dependencies, spelled),
    ...(object.uses === undefined ? {} : { uses: respellEdges(object.uses, spelled) }),
  } as CatalogObject;
  const call = (made: TriggerCall): TriggerCall => {
    const found = spelled.get(identityKey({ kind: "function", ...made }));
    return found === undefined ? made : { ...made, argTypes: found.argTypes };
  };
  if (next.kind === "trigger") {
    return { ...next, definition: { ...next.definition, calls: call(next.definition.calls) } };
  }
  if (next.kind === "policy" && next.definition.calls !== undefined) {
    return { ...next, definition: { ...next.definition, calls: next.definition.calls.map(call) } };
  }
  return next;
}

function respellIdentity(
  identity: ObjectIdentity,
  spelled: Spelled,
  grants: ReadonlyMap<string, string>,
): ObjectIdentity {
  if (identity.kind === "function") return spelled.get(identityKey(identity)) ?? identity;
  if (identity.kind !== "grant") return identity;
  const target: GrantObjectRef = identity.object;
  if (target.kind !== "function" && target.kind !== "procedure") return identity;
  const name = grants.get(grantKey(target.namespace, target.name));
  return name === undefined ? identity : { ...identity, object: { ...target, name } };
}

function respellEdges(
  edges: readonly DependencyEdge[],
  spelled: Spelled,
): readonly DependencyEdge[] {
  if (!edges.some((edge) => spelled.has(identityKey(edge.target)))) return edges;
  return normaliseEdges(edges.map((edge) => spelled.get(identityKey(edge.target)) ?? edge.target));
}
