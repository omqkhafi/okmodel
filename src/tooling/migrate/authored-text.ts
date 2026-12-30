/**
 * The schema's own text in a plan that was compared on a server.
 *
 * `comparedPlan` reprints both catalogs on the target, so two spellings of one expression are not
 * a change. The reprint is for that comparison only. The statements are printed from the text the
 * schema holds, the same text a plan with no target prints.
 */

import { identityKey } from "../../contracts/catalog/identity.js";
import type {
  Catalog,
  CatalogObject,
  ConstraintObject,
  IndexObject,
} from "../../contracts/catalog/types.js";
import { withoutSpareQuotes } from "../../contracts/catalog/rewrite.js";
import { stable } from "./stable.js";

type Fields = Readonly<Record<string, unknown>>;

/** The fields that hold SQL a rename is written into, where it can leave quotes behind. */
const SQL_FIELDS: ReadonlySet<string> = new Set([
  "check",
  "defaultExpression",
  "elements",
  "exclusion",
  "expression",
  "generated",
  "predicate",
  "query",
]);

/**
 * A reprinted catalog with the authored definitions in it.
 *
 * Everything beside the definition stays as the reprint has it: PostgreSQL reported the
 * dependencies of a view, and they order the plan. A table keeps its reprinted definition, because
 * the partitions the database holds are read into it.
 *
 * @param sealed - The catalog as the server printed it
 * @param authored - The same catalog as the schema or the snapshot wrote it
 * @returns The catalog the statements are printed from
 */
export function withAuthoredText(sealed: Catalog, authored: Catalog): Catalog {
  const written = byKey(authored);
  return {
    version: sealed.version,
    objects: sealed.objects.map((object) => {
      const own = written.get(identityKey(object.identity));
      return object.kind === "table" || own === undefined
        ? object
        : withDefinition(object, own.definition);
    }),
  };
}

/**
 * The stored catalog, holding text that differs from the schema's only where the server's does.
 *
 * A part is one field of a definition: a default, a generated expression, a query. The planner
 * compares text, so a part the server prints the same way on both sides takes the schema's text.
 * It is taken one field at a time, so a column that changes only its nullability does not set its
 * default again. A part the schema did not touch can still change on the server: under a column
 * that goes from `varchar` to `text`, the default `'q'` stays `'q'::character varying` until it is
 * set again. That part keeps the server's text here, so the planner sees the change.
 *
 * Both reprints and `stored` have their moves and renames applied, so a renamed object is found
 * under the name the schema declares.
 *
 * @param stored - The stored catalog, with authored definitions
 * @param sealed - Both catalogs as the server printed them
 * @param declared - The catalog the schema declares, with authored definitions
 * @returns The stored catalog the planner compares with `declared`
 */
export function alignUnchanged(
  stored: Catalog,
  sealed: { readonly before: Catalog; readonly after: Catalog },
  declared: Catalog,
): Catalog {
  const [before, after, next] = [byKey(sealed.before), byKey(sealed.after), byKey(declared)];
  const fresh = sealed.after.objects.filter(
    (object) => named(object) && !before.has(identityKey(object.identity)),
  );
  return {
    version: stored.version,
    objects: stored.objects.map((object) => {
      const key = identityKey(object.identity);
      const printed = before.get(key);
      // An index whose name follows its table's name is the same index under another one.
      const match =
        after.get(key) ?? fresh.find((item) => printed !== undefined && sameShape(printed, item));
      if (match === undefined) return object;
      const was = fields(printed);
      const is = fields(match);
      const text = fields(next.get(identityKey(match.identity)));
      const definition: Record<string, unknown> = { ...object.definition };
      for (const name of new Set([...Object.keys(text), ...Object.keys(definition)])) {
        if (name === "nameKey") continue;
        if (sameOnServer(name, was[name], is[name])) {
          // The server drops a part that says what it does anyway, as a default operator class.
          if (name in text) definition[name] = text[name];
          else delete definition[name];
        } else if (!(name in was) || !(name in text)) continue;
        else if (stable(definition[name]) === stable(text[name])) definition[name] = was[name];
      }
      return withDefinition(object, definition);
    }),
  };
}

/** Whether the object can be renamed to the name another one is declared with. */
function named(object: CatalogObject): object is IndexObject | ConstraintObject {
  return object.kind === "index" || object.kind === "constraint";
}

function sameShape(left: CatalogObject, right: CatalogObject): boolean {
  if (!named(left) || !named(right) || left.kind !== right.kind) return false;
  if (left.identity.parent.name !== right.identity.parent.name) return false;
  const [was, is] = [fields(left), fields(right)];
  return [...new Set([...Object.keys(was), ...Object.keys(is)])].every(
    (name) => name === "nameKey" || sameOnServer(name, was[name], is[name]),
  );
}

function sameOnServer(name: string, left: unknown, right: unknown): boolean {
  if (stable(left) === stable(right)) return true;
  if (!SQL_FIELDS.has(name)) return false;
  return stable(left, withoutSpareQuotes) === stable(right, withoutSpareQuotes);
}

function byKey(source: Catalog): ReadonlyMap<string, CatalogObject> {
  return new Map(source.objects.map((object) => [identityKey(object.identity), object]));
}

function fields(object: CatalogObject | undefined): Fields {
  return (object?.definition ?? {}) as Fields;
}

/** The object with another definition of its own kind. */
function withDefinition(object: CatalogObject, definition: object): CatalogObject {
  return { ...object, definition } as CatalogObject;
}
