/**
 * The declared functions a scratch check needs before an expression that calls them.
 *
 * Whether `up(k)` may sit in an index or a generated column depends on the volatility the
 * project declared, and the database being asked may not have the function yet, or may have an
 * older one. The functions go in a schema of their own, first on the search path, so the server
 * judges the declared ones and nothing of the database is touched.
 */

import { usedFirst } from "../../contracts/catalog/order.js";
import type { Catalog, FunctionObject } from "../../contracts/catalog/types.js";
import { functionSql } from "../../dialects/pg/ddl.js";
import { renameQualifiers } from "../../dialects/pg/qualifier.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { namesIdentifier } from "./names-identifier.js";

const HOME = "okm_scratch_functions";

/** Statements that create the functions, and the expression text aimed at them. */
type ScratchFunctions = {
  readonly statements: readonly string[];
  readonly aim: (sql: string) => string;
};

/**
 * The functions some expressions call, with the functions those call.
 *
 * The text is read, so an expression `okm pull` wrote as plain SQL finds its functions too.
 *
 * @param catalog - Catalog that declares the functions
 * @param texts - Expression text
 * @returns The functions, each after the ones it calls
 */
export function calledFunctions(
  catalog: Catalog,
  texts: readonly string[],
): readonly FunctionObject[] {
  const declared = catalog.objects.filter(
    (object): object is FunctionObject =>
      object.kind === "function" && object.definition.routine !== "procedure",
  );
  const found = new Set<FunctionObject>();
  const visit = (text: string): void => {
    for (const item of declared) {
      if (found.has(item) || !namesIdentifier(text, item.identity.name)) continue;
      found.add(item);
      visit(item.definition.body);
    }
  };
  for (const text of texts) visit(text);
  return usedFirst([...found]) as readonly FunctionObject[];
}

/**
 * Creates `functions` in a scratch schema.
 *
 * A body is kept as written, because PostgreSQL inlines a SQL function and judges what is inside.
 * A `begin atomic` body that reads a table or a view gets a stand-in with the same signature and
 * volatility: the scratch database has neither.
 *
 * @param functions - What {@link calledFunctions} returned
 * @param type - How the scratch database spells a declared type
 */
export function scratchFunctions(
  functions: readonly FunctionObject[],
  type: (dataType: string) => string,
): ScratchFunctions {
  if (functions.length === 0) return { statements: [], aim: (sql) => sql };
  const names = new Set(functions.map(qualifiedName));
  const aim = (sql: string): string =>
    renameQualifiers(sql, (schema, name) =>
      names.has(`${schema}\u0000${name}`) ? quoteIdent(HOME) : undefined,
    );
  return {
    aim,
    statements: [
      `create schema ${quoteIdent(HOME)}`,
      `select set_config('search_path', '${HOME}, ' || current_setting('search_path'), true)`,
      // A body may name what the scratch database does not have.
      "set local check_function_bodies = off",
      ...functions.map((item) => functionSql(scratchFunction(item, type, aim), HOME, true)),
    ],
  };
}

function scratchFunction(
  item: FunctionObject,
  type: (dataType: string) => string,
  aim: (sql: string) => string,
): FunctionObject {
  const { searchPath: _path, ...definition } = item.definition;
  const reads = [...item.dependencies, ...(item.uses ?? [])].some(
    (edge) => edge.target.kind !== "function",
  );
  const { atomic, ...text } = definition;
  return {
    ...item,
    definition: {
      ...(atomic === true && reads
        ? { ...text, language: "plpgsql" as const, body: "begin return null; end" }
        : { ...definition, body: aim(definition.body) }),
      arguments: definition.arguments.map(({ default: _default, ...argument }) => ({
        ...argument,
        type: type(argument.type),
      })),
      returns: type(definition.returns),
      security: "invoker",
    },
  };
}

function qualifiedName(item: FunctionObject): string {
  const { namespace, name } = item.identity;
  return `${namespace.form === "static" ? namespace.name : ""}\u0000${name}`;
}
