/**
 * The types a scratch table needs before it can hold a schema's columns.
 *
 * A scratch check creates a table with the columns of the real one. A column
 * of an enum, a composite, a range, or a domain the schema declares needs a
 * type of that shape first, and a column of an extension type needs the
 * extension. Both go in the same transaction as the table, so the server's
 * answer is about the expression and not about a type that is missing.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { forStandIns } from "../../dialects/pg/type-home.js";
import { splitTypeName, standInStatements, standInType } from "../../dialects/pg/introspect.js";
import { extensionTypeSchemas, reprintTypes } from "./reprint-types.js";

/** Statements that create the types, and how a column names one of them. */
type ScratchTypes = {
  /** Extension and type creation, in the order to run them. */
  readonly statements: readonly string[];
  /** The type a scratch column uses for a catalog data type. */
  readonly type: (dataType: string) => string;
  /** An expression as it goes into the scratch statements, naming the stand-ins. */
  readonly read: (expression: string) => string;
  /**
   * Set when a column needs an extension and no provisioned database was given.
   * An in-memory scratch database cannot install it, so the check is skipped.
   */
  readonly needsDatabase: boolean;
};

/**
 * Creates the plan for the types of `dataTypes`.
 *
 * @param source - Catalog that declares the types and extensions
 * @param dataTypes - Column types the scratch table will use
 * @param url - Provisioned database, when the check has one
 * @param expressions - The SQL the scratch statements will hold, which may name a type too
 */
export function scratchTypes(
  source: Catalog,
  dataTypes: readonly string[],
  url: string | undefined,
  expressions: readonly string[],
): ScratchTypes {
  const types = reprintTypes(source);
  // A scratch database creates in `public`; the text names the schema the catalog declares.
  const read = (expression: string) => forStandIns(expression, types, undefined);
  const named = expressions.flatMap((expression) => read(expression).named);
  const extensions = extensionTypeSchemas(source);
  const homes = new Set(
    dataTypes.flatMap((dataType) => {
      const home = extensions.get(splitTypeName(dataType).name);
      return home === undefined ? [] : [home];
    }),
  );
  return {
    statements: [
      ...(url === undefined
        ? []
        : [...homes].map(
            (home) =>
              `create extension if not exists ${quoteIdent(home.extension)} schema ${quoteIdent(home.schema)}`,
          )),
      ...standInStatements([...dataTypes, ...named], types, extensions).map((item) => item.create),
    ],
    type: (dataType) => standInType(dataType, types, extensions),
    read: (expression) => read(expression).text,
    needsDatabase: homes.size > 0 && url === undefined,
  };
}
