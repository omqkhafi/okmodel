/**
 * Test files the Postgres suite does not run, and why.
 *
 * `scripts/postgres-suite.ts` does not run them and `scripts/ci-postgres-shards.ts` does not deal
 * them, so they take no shard's time. It is its own module because the shards are read at another
 * git ref with only `scripts/` unpacked (`scripts/ci-shard-proof.ts`).
 */

/** A test file the Docker run does not execute, and why. */
export type PostgresExclusion = {
  /** Path from the repository root, with `/` separators. */
  readonly file: string;
  /** Why this file is not part of the suite. */
  readonly reason: string;
};

/** A new omission goes here with its reason. A path in this list is not run by the suite. */
export const POSTGRES_EXCLUSIONS: readonly PostgresExclusion[] = [
  {
    file: "tests/docs-examples-pg.test.ts",
    reason:
      "The docs loop is the slowest file; it runs in three `docs loop` jobs (OKM_DOCS_SHARD) on a pull request and on manual Before release",
  },
  {
    file: "tests/lifecycle/lifecycle-pg.test.ts",
    reason:
      "Heavy generate/apply/push property; dedicated OKM_LIFECYCLE job on a pull request and on manual Before release",
  },
  {
    file: "tests/composition/composition-pg.test.ts",
    reason:
      "Pairwise composition; dedicated OKM_COMPOSITION job on a pull request (Postgres 18) and on manual Before release (15–19)",
  },
];
