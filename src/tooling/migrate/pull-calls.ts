/**
 * Records which functions the objects `okm pull` read call, as `uses`.
 *
 * PostgreSQL recorded the calls of a default, a generated column, a check, an index, a view, and
 * a `begin atomic` body in `pg_depend`. A body it stores as a string has none. A `LANGUAGE sql`
 * one is given to PostgreSQL to parse, as a temporary function in a transaction that is rolled
 * back, so an overload is the one it picks. A PL/pgSQL body, and one that does not parse there,
 * is read as text.
 */

import { isReservedIdentifier } from "../../contracts/catalog/identifier.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { normaliseEdges } from "../../contracts/catalog/object.js";
import type {
  Catalog,
  CatalogObject,
  FunctionObject,
  ObjectIdentity,
} from "../../contracts/catalog/types.js";
import { FUNCTION_ARG_TYPES, type CatalogQuery } from "../../dialects/pg/introspect.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { cellText } from "../../dialects/pg/view/depend.js";
import { signature, withLiveUses } from "./live-uses.js";
import { callSites } from "./sql-calls.js";

/** The `LANGUAGE sql` routines whose body is a string. */
const STRING_BODIES = `
  select n.nspname as schema, p.proname as name, ${FUNCTION_ARG_TYPES} as args,
    p.prokind as kind, pg_get_function_arguments(p.oid) as parameters,
    pg_get_function_result(p.oid) as returns, p.prosrc as body,
    coalesce((
      select substr(setting, length('search_path=') + 1)
      from unnest(p.proconfig) as setting
      where setting like 'search_path=%'
    ), '') as path
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_language l on l.oid = p.prolang
  where n.nspname = any(string_to_array($1, E'\\x1f'))
    and l.lanname = 'sql' and p.prosrc <> '' and p.prokind in ('f', 'p')
`;

/** The functions the one temporary function of this transaction calls. */
const PROBE_CALLS = `
  select n.nspname as schema, p.proname as name, ${FUNCTION_ARG_TYPES} as args
  from pg_depend d
  join pg_proc probe on probe.oid = d.objid and probe.pronamespace = pg_my_temp_schema()
  join pg_proc p on p.oid = d.refobjid
  join pg_namespace n on n.oid = p.pronamespace
  where d.classid = 'pg_proc'::regclass and d.refclassid = 'pg_proc'::regclass
`;

/** A function `okm pull` read, and the schema it is in. */
type Declared = { readonly object: FunctionObject; readonly schema: string };

/**
 * Adds `uses` to each object of `source` that calls a function of it or reads a view.
 *
 * @param runner - Database connection
 * @param parse - Runs one statement, and refuses text that holds two
 * @param source - Every selected schema as it was read, before they are folded into one
 * @param schemas - The selected schemas
 * @returns The same objects, in the same order
 */
export async function withPulledCalls(
  runner: CatalogQuery,
  parse: (statement: string) => Promise<void>,
  source: Catalog,
  schemas: readonly string[],
): Promise<Catalog> {
  const linked = await withLiveUses(runner, source, schemas);
  const declared = linked.objects.flatMap((object): readonly Declared[] =>
    object.kind === "function" && object.identity.namespace.form === "static"
      ? [{ object, schema: object.identity.namespace.name }]
      : [],
  );
  if (declared.length === 0) return linked;
  const parsed = await parsedCalls(runner, parse, declared, schemas);
  return {
    version: linked.version,
    objects: linked.objects.map((object): CatalogObject => {
      if (object.kind !== "function" || object.definition.atomic === true) return object;
      const calls = parsed.get(identityKey(object.identity)) ?? textCalls(object, declared);
      const self = identityKey(object.identity);
      const targets = [...(object.uses ?? []).map((edge) => edge.target), ...calls].filter(
        (target) => identityKey(target) !== self,
      );
      return targets.length === 0 ? object : { ...object, uses: normaliseEdges(targets) };
    }),
  };
}

/** The calls PostgreSQL finds in each string body it can parse, by the caller's identity key. */
async function parsedCalls(
  runner: CatalogQuery,
  parse: (statement: string) => Promise<void>,
  declared: readonly Declared[],
  schemas: readonly string[],
): Promise<ReadonlyMap<string, readonly ObjectIdentity[]>> {
  const byPlace = new Map<string, ObjectIdentity>();
  for (const { object, schema } of declared) {
    const { name, argTypes } = object.identity;
    byPlace.set(place(schema, name, signature(argTypes)), object.identity);
  }
  const identityOf = (row: Record<string, unknown>): ObjectIdentity | undefined =>
    byPlace.get(
      place(cellText(row.schema), cellText(row.name), signature(cellText(row.args).split("|"))),
    );
  const found = new Map<string, readonly ObjectIdentity[]>();
  for (const row of await runner.query(STRING_BODIES, [schemas.join("\u001f")])) {
    const caller = identityOf(row);
    if (caller === undefined) continue;
    const procedure = cellText(row.kind) === "p";
    const returns = procedure ? "" : ` returns ${cellText(row.returns)}`;
    const body = cellText(row.body).trim().replace(/;$/, "");
    try {
      await runner.query("begin");
      const path = cellText(row.path);
      if (path.length > 0) await runner.query(`select set_config('search_path', $1, true)`, [path]);
      // Its own name, so a body that qualifies an argument with it still parses.
      await parse(
        `create ${procedure ? "procedure" : "function"} pg_temp.${quoteIdent(cellText(row.name))}` +
          `(${cellText(row.parameters)})${returns} language sql begin atomic\n${body}\n;\nend`,
      );
      const calls = await runner.query(PROBE_CALLS);
      found.set(
        identityKey(caller),
        calls.flatMap((call) => identityOf(call) ?? []),
      );
    } catch {
      // A polymorphic argument or a statement `begin atomic` refuses: the text is read instead.
    } finally {
      await runner.query("rollback");
    }
  }
  return found;
}

/**
 * The declared functions a body names before `(`. A name in a string or a comment is not a call.
 *
 * Overloads are told apart by how many arguments are written. Those that still match are all
 * recorded, which orders more than is needed.
 */
function textCalls(
  caller: FunctionObject,
  declared: readonly Declared[],
): readonly ObjectIdentity[] {
  const found: ObjectIdentity[] = [];
  for (const site of callSites(caller.definition.body)) {
    // A bare reserved word is syntax. It calls the function only after a schema.
    if (site.schema === undefined && !site.quoted && isReservedIdentifier(site.name)) continue;
    const named = declared.filter(
      (item) =>
        item.object.identity.name === site.name &&
        (site.schema === undefined || item.schema === site.schema),
    );
    const fitting = named.filter(({ object }) => {
      const inputs = object.definition.arguments.filter((argument) => argument.mode !== "out");
      const required = inputs.filter((argument) => argument.default === undefined).length;
      return site.args >= required && site.args <= inputs.length;
    });
    for (const item of fitting.length > 0 ? fitting : named) found.push(item.object.identity);
  }
  return found;
}

function place(schema: string, name: string, args: string): string {
  return [schema, name, args].join("\u0000");
}
