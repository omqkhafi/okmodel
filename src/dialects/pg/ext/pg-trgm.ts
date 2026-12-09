/**
 * The `pg_trgm` extension.
 *
 * `similar` and `wordSimilar` are where-operators. `distance` and `similarity`
 * are values for `orderBy` and `select`. Their SQL lives in the lazy operator
 * module. Index methods set the catalog `expression` to a `using …` tail; the
 * core index factory does not grow a `using` field. Order by `distance` with
 * `gist`. `gin` serves the filters and cannot order by `<->`.
 *
 * decision:search-distance-score-and-headline
 */

import { tag, type Tagged } from "../operators.js";
import type { IndexCall } from "../table.js";
import { extension, type Extension, type ExtensionOptions } from "./index.js";
import { usingIndex } from "./using.js";

/** Operand stored on a trigram operator. */
export type TrigramQuery = {
  readonly query: string;
  readonly schema: string;
};

/** `pg_trgm` plus its operators and index methods. */
export type PgTrgm = Extension & {
  /**
   * `column % query`.
   *
   * @param query - The text to compare
   * @returns A tagged where-operator
   */
  similar(query: string): Tagged<"similar", TrigramQuery>;
  /**
   * `column %> query`: the query is similar to a word inside the column.
   * A `gin` or `gist` trigram index serves it.
   *
   * @param query - The text to compare
   * @returns A tagged where-operator
   */
  wordSimilar(query: string): Tagged<"wordSimilar", TrigramQuery>;
  /**
   * `<->` distance from the column to `query`. Closest first in `orderBy`.
   *
   * A GiST `gist_trgm_ops` index can return that order without a sort. A GIN
   * index cannot.
   *
   * @param query - The text to compare
   * @returns A tagged distance value
   */
  distance(query: string): Tagged<"distance", TrigramQuery>;
  /**
   * `similarity(column, query)`, a score from 0 to 1.
   *
   * In `orderBy` the highest score is first.
   *
   * @param query - The text to compare
   * @returns A tagged similarity value
   */
  similarity(query: string): Tagged<"similarity", TrigramQuery>;
  /**
   * A GIN index with `gin_trgm_ops`.
   *
   * @param column - SQL column name
   * @returns An index call whose expression is the `using` tail
   */
  gin(column: string): IndexCall;
  /**
   * A GiST index with `gist_trgm_ops`.
   *
   * This is the index that orders by `distance` without a sort.
   *
   * @param column - SQL column name
   * @returns An index call whose expression is the `using` tail
   */
  gist(column: string): IndexCall;
};

/**
 * Declares `pg_trgm`.
 *
 * @param options - Schema and version pin
 * @returns The extension object and its operators
 */
export function pgTrgm(options: ExtensionOptions = {}): PgTrgm {
  const declared = extension("pg_trgm", options);
  const schema = declared.schema;
  return {
    ...declared,
    similar(query: string): Tagged<"similar", TrigramQuery> {
      return tag("similar", { query, schema });
    },
    wordSimilar(query: string): Tagged<"wordSimilar", TrigramQuery> {
      return tag("wordSimilar", { query, schema });
    },
    distance(query: string): Tagged<"distance", TrigramQuery> {
      return tag("distance", { query, schema });
    },
    similarity(query: string): Tagged<"similarity", TrigramQuery> {
      return tag("similarity", { query, schema });
    },
    gin(column: string): IndexCall {
      return usingIndex(column, "gin", "gin_trgm_ops");
    },
    gist(column: string): IndexCall {
      return usingIndex(column, "gist", "gist_trgm_ops");
    },
  };
}
