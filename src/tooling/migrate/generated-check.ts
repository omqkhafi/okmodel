/**
 * Asks Postgres whether a generated expression is immutable, before apply.
 *
 * `okm check` and `okm plan` run every generated expression, including one
 * written with `sql` and one `okm pull` stored, through {@link checkScratch}.
 * The scratch column is STORED so PGlite can judge it. A non-immutable
 * expression is OKM1848 here, not at apply.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { sealGenerated } from "../../dialects/pg/generated-print.js";
import { standInStatements } from "../../dialects/pg/search-stand-in.js";
import { checkScratchOn } from "./scratch-check.js";
import { calledFunctions, scratchFunctions } from "./scratch-functions.js";
import { NEEDS_DATABASE, PGLITE_FIX, type Unverified } from "./scratch-unverified.js";
import { scratchTypes } from "./scratch-types.js";

/**
 * Refuses a generated expression the scratch database will not store.
 *
 * The scratch table has the columns of the real one. A column whose type the
 * schema declares (an enum, a composite, a range, a domain) gets a temporary
 * type of the same shape first, so `total * 2` next to a `status` enum is
 * judged on its own. A type from an extension is created too, when a
 * provisioned database is given and lets the role create it.
 *
 * @param source - Catalog whose generated columns are checked
 * @param url - Provisioned database. Omitted uses the in-memory scratch database
 * @param role - Migration role, which creates on `url` when the login cannot
 * @returns The expressions that were not checked, with the command that checks them
 */
export async function assertGeneratedImmutable(
  source: Catalog,
  url?: string,
  role?: string,
): Promise<readonly Unverified[]> {
  sealGenerated(source);
  const tables: ScratchTable[] = [];
  for (const object of source.objects) {
    if (object.kind !== "column" || object.definition.generated === undefined) continue;
    const parent = object.identity.parent.name;
    const columns: ScratchColumn[] = source.objects.flatMap((item) =>
      item.kind === "column" &&
      item.identity.parent.name === parent &&
      item.identity.name !== object.identity.name
        ? [{ name: item.identity.name, type: item.definition.dataType }]
        : [],
    );
    columns.push({
      name: object.identity.name,
      type: object.definition.dataType,
      expression: object.definition.generated.expression,
    });
    tables.push({ label: `${parent}.${object.identity.name}`, columns });
  }
  if (tables.length === 0) return [];
  const functions = calledFunctions(
    source,
    tables.flatMap((table) => table.columns.flatMap((column) => column.expression ?? [])),
  );
  const used = scratchTypes(
    source,
    [
      ...tables.flatMap((table) => table.columns.map((column) => column.type)),
      ...functions.flatMap((item) => [
        ...item.definition.arguments.map((argument) => argument.type),
        item.definition.returns,
      ]),
    ],
    url,
    tables.flatMap((table) => table.columns.flatMap((column) => column.expression ?? [])),
  );
  const skipped = (fix: string): readonly Unverified[] =>
    tables.map((table) => ({ what: `generated column ${table.label}`, fix }));
  if (used.needsDatabase) return skipped(NEEDS_DATABASE);
  const called = scratchFunctions(functions, used.type);
  const statements = [
    ...used.statements,
    ...called.statements,
    ...tables.map((table, index) => {
      const columns = table.columns.map(
        (column) =>
          `${quoteIdent(column.name)} ${used.type(column.type)}${
            column.expression === undefined
              ? ""
              : ` generated always as (${used.read(called.aim(column.expression))}) stored`
          }`,
      );
      return `create table ${quoteIdent(`okm_g_${String(index)}`)} (${columns.join(", ")})`;
    }),
  ];
  const verdict = await checkScratchOn(standInStatements(source, statements), url, role);
  if (!verdict.ok) {
    const noExtension =
      /^create extension\b/i.test(verdict.statement) &&
      ["42501", "58P01", "0A000", "55000"].includes(verdict.sqlstate);
    if (!noExtension) throw verdict.error;
    return skipped(NEEDS_DATABASE);
  }
  return verdict.unverified === true ? skipped(PGLITE_FIX) : [];
}

/** A scratch table for one generated column, with its sibling columns. */
type ScratchTable = {
  readonly label: string;
  readonly columns: readonly ScratchColumn[];
};

type ScratchColumn = {
  readonly name: string;
  readonly type: string;
  /** Set on the generated column. */
  readonly expression?: string;
};
