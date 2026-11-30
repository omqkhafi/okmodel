/**
 * Schema fences that Run may execute.
 *
 * Each one is a complete exported `schema()` whose second plan is empty
 * after the first plan is applied to a fresh database. Adding a fence here
 * is what opts the page in. The page source still needs the `run` flag.
 */

/** One marked example, the first complete fence with this title on the page. */
export type RunFence = {
  readonly page: string;
  readonly title: string;
};

/** At most twelve. The build refuses a `run` flag that is not in this list. */
export const RUN_FENCES: readonly RunFence[] = [
  { page: "schema/the-schema.mdx", title: "declaration.ts" },
  { page: "schema/columns.mdx", title: "column.ts" },
  { page: "schema/references.mdx", title: "target.ts" },
  { page: "schema/keys-and-identity.mdx", title: "default-omitted.ts" },
  { page: "schema/names-and-casing.mdx", title: "casing-camel.ts" },
  { page: "schema/indexes.mdx", title: "casing.ts" },
  { page: "schema/time-columns.mdx", title: "default-now.ts" },
  { page: "schema/relations.mdx", title: "through-schema.ts" },
  { page: "schema/traits.mdx", title: "schema-traits-none.ts" },
  { page: "schema/codecs-and-row-types.mdx", title: "payments.ts" },
  { page: "schema/validation.mdx", title: "style-inline.ts" },
  { page: "schema/functions.mdx", title: "sql.ts" },
];

/**
 * Whether this page and title are one of {@link RUN_FENCES}.
 *
 * @param page - Path under `content/docs`
 * @param title - Fence title
 */
export function isListedRun(page: string, title: string): boolean {
  return RUN_FENCES.some((fence) => fence.page === page && fence.title === title);
}
