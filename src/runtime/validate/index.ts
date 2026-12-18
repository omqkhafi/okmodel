/**
 * Validation (`okmodel/validate`).
 *
 * A rule from `v` is a value the table holds: `t.text().validate([v.trim()])`
 * and the table `validate: [...]` option declare it, and the table validates its
 * writes. `validators(app)` is the request boundary, called once per project.
 * Importing this module registers nothing: an app that declares no rule and
 * imports nothing from here loads none of it.
 */

import { validators as build } from "./boundary.js";
import type { Named, ValidatorsApi } from "./surface.js";

/**
 * The request boundary of a schema.
 *
 * Each table has `insert`, `update`, `row`, `filters(spec)`, and the route shapes
 * `key`, `updateBy`, `insertIn`, and `scope`. A validator
 * reads the schema value and needs no client and no connection. It exists for
 * every table, with or without a rule on it. `app.input` and `app.output` were
 * this in 0.11.
 *
 * @param app - The value `schema()` returned
 * @returns One entry per table
 */
export function validators<const S extends Named>(app: S): ValidatorsApi<S> {
  return build(app) as ValidatorsApi<S>;
}

export { filtersJsonSchema } from "./filters.js";
export { schemaTables } from "./tables.js";
export { v } from "./rules.js";
export type { Rule } from "./rules.js";
export type { FieldFacts, SchemaTables, TableData, TableFacts, TablesInput } from "./tables.js";
export type {
  BodyValidator,
  FilterRequest,
  FiltersValidator,
  Infer,
  JsonSchemaConverter,
  JsonSchemaOptions,
  JsonSchemaTarget,
  PathField,
  ReadValidator,
  RouteApi,
  RouteValidator,
  StandardProps,
  StandardResult,
  ValidatorsApi,
} from "./surface.js";
