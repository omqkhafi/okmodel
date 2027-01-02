/**
 * Writes the expressions `okm pull` prints, with a handle where each recorded call is.
 *
 * The handle prints its quoted name and no schema, so it replaces only a name spelled that way,
 * and the text `schema()` builds is the text the database holds. A schema written before the name
 * stays as text.
 */

import { printedIdentifier } from "../../contracts/catalog/identifier.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type { CatalogObject, FunctionObject } from "../../contracts/catalog/types.js";
import { callSites, type CallSite } from "./sql-calls.js";
import { sqlTemplate, type Hole } from "./sql-template.js";

/** A function the pulled files declare. */
type Handle = { readonly object: FunctionObject; readonly binding: string };

export type HandleWriter = {
  /**
   * One expression as an `sql` template.
   *
   * @param object - Whose expression it is, with its `uses`
   * @param expression - SQL stored in the catalog
   * @param refs - Receives the bindings the template names
   * @param allowed - The only bindings that can be named. All of them when absent
   */
  write(
    object: CatalogObject,
    expression: string,
    refs?: Set<string>,
    allowed?: ReadonlySet<string>,
  ): string;
  /** The calls of `object` that no template of it names. */
  unwritten(object: CatalogObject): readonly FunctionObject[];
};

/**
 * @param functions - The functions with a binding
 * @returns A writer that remembers what it named
 */
export function handleWriter(functions: readonly Handle[]): HandleWriter {
  const handles = new Map(functions.map((item) => [identityKey(item.object.identity), item]));
  const written = new Map<CatalogObject, Set<string>>();
  const called = (object: CatalogObject): readonly Handle[] =>
    (object.uses ?? []).flatMap((edge) => handles.get(identityKey(edge.target)) ?? []);
  return {
    write(object, expression, refs, allowed) {
      const targets = called(object).filter((item) => allowed?.has(item.binding) !== false);
      if (targets.length === 0) return sqlTemplate(expression);
      const named = written.get(object) ?? new Set<string>();
      written.set(object, named);
      const holes: Hole[] = [];
      for (const site of callSites(expression)) {
        const fitting = overloads(site, targets);
        if (expression.slice(site.start, site.end) !== printedIdentifier(site.name)) continue;
        // Overloads the text cannot tell apart are each named once before one repeats.
        const chosen = fitting.find((item) => !named.has(item.binding)) ?? fitting[0];
        if (chosen === undefined) continue;
        named.add(chosen.binding);
        refs?.add(chosen.binding);
        holes.push({ start: site.start, end: site.end, binding: chosen.binding });
      }
      return sqlTemplate(expression, holes);
    },
    unwritten(object) {
      const named = written.get(object);
      return called(object)
        .filter((item) => named?.has(item.binding) !== true)
        .map((item) => item.object);
    },
  };
}

/** The targets a site can mean: its name, its schema when it writes one, and its arguments. */
function overloads(site: CallSite, targets: readonly Handle[]): readonly Handle[] {
  const named = targets.filter((item) => item.object.identity.name === site.name);
  const schemaOf = (item: Handle): string =>
    item.object.identity.namespace.form === "static" ? item.object.identity.namespace.name : "";
  const inSchema = named.filter((item) => schemaOf(item) === site.schema);
  // A selected schema that was folded into `public` is not the one the text writes.
  const placed =
    inSchema.length > 0 ? inSchema : named.filter((item) => schemaOf(item) === "public");
  const candidates = placed.length > 0 ? placed : named;
  const fitting = candidates.filter(({ object }) => {
    const inputs = object.definition.arguments.filter((argument) => argument.mode !== "out");
    const required = inputs.filter((argument) => argument.default === undefined).length;
    return site.args >= required && site.args <= inputs.length;
  });
  return fitting.length > 0 ? fitting : candidates;
}
