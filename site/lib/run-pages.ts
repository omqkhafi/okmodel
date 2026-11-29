/**
 * Handbook pages whose fences opted into Run.
 *
 * The docs page loads the button only for these paths. The list matches
 * `RUN_FENCES` in `scripts/docs-run/examples.ts`.
 */

/** Content paths under `site/content/docs`. */
export const RUN_PAGE_PATHS: readonly string[] = [
  "schema/the-schema.mdx",
  "schema/columns.mdx",
  "schema/references.mdx",
  "schema/keys-and-identity.mdx",
  "schema/names-and-casing.mdx",
  "schema/indexes.mdx",
  "schema/time-columns.mdx",
  "schema/relations.mdx",
  "schema/traits.mdx",
  "schema/codecs-and-row-types.mdx",
  "schema/validation.mdx",
  "schema/functions.mdx",
];
