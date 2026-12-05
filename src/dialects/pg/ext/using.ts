/**
 * Index tails for extension operator classes.
 *
 * The catalog index stores `using …`. The core index factory does not grow a
 * `using` field. `pg_trgm` and the generated packs share this helper.
 */

import { quoteIdent } from "../quote.js";
import { buildIndex, type IndexCall } from "../table.js";

/**
 * An index call whose expression is a `using` tail.
 *
 * @param column - SQL column name
 * @param method - Index method, such as `gin` or `gist`
 * @param opclass - Operator class, such as `gin_trgm_ops`
 * @returns The index call
 */
export function usingIndex(column: string, method: string, opclass: string): IndexCall {
  return buildIndex({
    columns: [column],
    expression: `using ${method} (${quoteIdent(column)} ${opclass})`,
  });
}
