import { refuseValue } from "../../../contracts/option.js";
import { tag, type Relevance } from "../operators.js";
import { checkSearchOptions, searchValue, type SearchOptions } from "./search-query.js";

/** Options `relevance` takes. `rank` is not accepted by `matches`. */
export type RelevanceOptions = SearchOptions & {
  /**
   * Cover density (`ts_rank_cd`) when `"cover"`.
   *
   * Omitted keeps `ts_rank`.
   */
  readonly rank?: "cover";
};

/**
 * Orders a search column by how well it matches.
 *
 * Most relevant first. Pass it as an `orderBy` value. `find({ search })`
 * compiles to `matches` plus this, so the SQL is the same. `rank: "cover"`
 * is `ts_rank_cd` of that same query.
 *
 * decision:search-distance-score-and-headline
 *
 * @param query - Text to look for
 * @param options - How to match, the text search language, and the rank function
 * @returns A tagged order
 */
export function relevance(query: string, options?: RelevanceOptions): Relevance {
  checkSearchOptions("relevance()", options, ["match", "language", "rank"]);
  if (options?.rank !== undefined && options.rank !== "cover") {
    refuseValue(
      "relevance()",
      "the option `rank`",
      options.rank,
      'Pass rank: "cover" for ts_rank_cd, or leave rank out for ts_rank.',
    );
  }
  const value = searchValue(query, options);
  if (options?.rank !== "cover") return tag("relevance", value);
  return tag("relevance", { ...value, rank: "cover" });
}
