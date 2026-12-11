/**
 * What a series draft says about a counter, with no compiler and no slot.
 *
 * `schema()` reads this to know a column is generated, so it stays small and holds no
 * state. `series-slot.ts` re-exports it and keeps the installed compiler.
 */

/**
 * What happens when a numbered row changes scope or `resetBy` after a number is assigned.
 *
 * The default is `refuse`.
 */
export const Moves = Object.freeze({
  /** Reject the change. */
  refuse: Object.freeze({ "~moves": "refuse" as const }),
  /** Assign a new number in the new scope. */
  renumber: Object.freeze({ "~moves": "renumber" as const }),
});

/** One member of {@link Moves}. */
export type MovesMode = (typeof Moves)[keyof typeof Moves];

/** How a counter starts again. A string is one calendar unit. */
export type SeriesResetDraft =
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year"
  | {
      readonly every: number;
      readonly unit: "day" | "week" | "month" | "quarter" | "year";
      readonly from: string;
    };

/** Options stored on the column builder. Names are field names. */
export type SeriesDraft = {
  readonly name: string;
  readonly as: "smallint" | "integer" | "bigint";
  readonly start?: string;
  readonly increment?: string;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
  readonly reset?: SeriesResetDraft;
  readonly at?: string;
  readonly by?: string;
  readonly scope?: readonly string[];
  readonly when?: (columns: Readonly<Record<string, { readonly name: string }>>) => unknown;
  readonly moves?: "refuse" | "renumber";
  // The public option is {@link MovesMode}. The draft stores the catalog word.
  readonly grants?: unknown;
  readonly comment?: string;
};

/**
 * A counter is required when the series is scoped, reset, or deferred, or the table is a tenant table.
 *
 * `via()` has no tenant column. A global table is not a tenant table.
 *
 * @param draft - Series options
 * @param options - Table options after the tenancy rewrite
 * @returns `true` when the number is a counter, not a native sequence
 */
export function counterSeries(draft: SeriesDraft, options: object | undefined): boolean {
  if (draft.reset !== undefined || draft.when !== undefined || (draft.scope?.length ?? 0) > 0) {
    return true;
  }
  if (options === undefined) return false;
  const record = options as {
    tenantKeys?: readonly string[];
    tenancy?: { via?: unknown };
  };
  if (record.tenantKeys !== undefined && record.tenantKeys.length > 0) return true;
  const tenancy = record.tenancy;
  return typeof tenancy === "object" && tenancy !== null && typeof tenancy.via === "string";
}

/**
 * Whether the table is isolated by `via()` and has no tenant column.
 *
 * @param options - Table options after the tenancy rewrite
 * @returns `true` when `tenancy` is a `via()` path
 */
export function viaSeries(options: object | undefined): boolean {
  if (options === undefined) return false;
  const tenancy = (options as { tenancy?: { via?: unknown } }).tenancy;
  return typeof tenancy === "object" && tenancy !== null && typeof tenancy.via === "string";
}
