/**
 * The serial lane of the Postgres suite.
 *
 * A shard runs its files with `bun test --parallel`, then the files named here one at a time
 * (`scripts/postgres-suite.ts`). The topology is one cluster: replay, the replica containers,
 * roles, and the server's load are shared by every file on it. So is the `okm` database, unless a
 * file makes its own, as one that takes the apply lock does (`createFileDatabase`).
 * A file goes here when that sharing fails it, with the reason. `scripts/ci-postgres-shards.ts`
 * deals shards with these files counted at full cost, and `scripts/ci-shard-proof.ts` fails on
 * an entry the suite does not run.
 */

/** A file that does not run beside another, and why. */
export type PostgresSerialFile = {
  /** Path from the repository root, with `/` separators. */
  readonly file: string;
  /** What it shares with the files that would run beside it. */
  readonly reason: string;
};

const REPLAY = "pauses WAL replay, which stops the replica for every file on the cluster";
const CONTAINER = "stops or rebuilds a replica container that other files may be reading";
const CATCH_UP = "waits for a replica to replay, which other files' writes and pauses delay";
const HORIZON =
  "watch feed: it delivers only below pg_snapshot_xmin, which any open transaction on the cluster holds";
const APP = "reference app: its files share the cluster-wide application role and the replicas";

/** The serial lane, in path order. */
export const POSTGRES_SERIAL_LANE: readonly PostgresSerialFile[] = [
  { file: "packages/reference-app/test/preview.test.ts", reason: APP },
  { file: "packages/reference-app/test/rehearsal.test.ts", reason: APP },
  { file: "packages/reference-app/test/role-race.test.ts", reason: APP },
  { file: "packages/reference-app/test/topology.test.ts", reason: REPLAY },
  { file: "packages/reference-app/test/use-cases.test.ts", reason: APP },
  { file: "tests/adopt-index-pg.test.ts", reason: "failed beside other files, passes alone" },
  { file: "tests/array-dims-pg.test.ts", reason: "failed beside other files, passes alone" },
  { file: "tests/connect-features-pg.test.ts", reason: REPLAY },
  { file: "tests/observe-query-pg.test.ts", reason: CATCH_UP },
  { file: "tests/partition-move-pg.test.ts", reason: HORIZON },
  { file: "tests/replica-failover-pg.test.ts", reason: CONTAINER },
  { file: "tests/replica-proof-pg.test.ts", reason: CONTAINER },
  { file: "tests/replication.test.ts", reason: REPLAY },
  {
    file: "tests/roles-pg.test.ts",
    reason:
      "bounds the wall time of provisioning several databases, which a file that creates many databases stretches",
  },
  { file: "tests/scoped-commit-clear-pg.test.ts", reason: CATCH_UP },
  { file: "tests/topology-conformance.test.ts", reason: CONTAINER },
  { file: "tests/topology-primary-routes-pg.test.ts", reason: CATCH_UP },
  { file: "tests/topology-wal-header-pg.test.ts", reason: CATCH_UP },
  { file: "tests/two-apps-pg.test.ts", reason: CATCH_UP },
  { file: "tests/watch-feed-keys-pg.test.ts", reason: HORIZON },
  { file: "tests/watch-feed-pg.test.ts", reason: HORIZON },
  { file: "tests/watch-lease-pg.test.ts", reason: HORIZON },
  { file: "tests/watch-moved-parent-pg.test.ts", reason: HORIZON },
  { file: "tests/watch-named-pg.test.ts", reason: HORIZON },
  { file: "tests/watch-tenant-pg.test.ts", reason: HORIZON },
  {
    file: "tests/watch-wake-pg.test.ts",
    reason:
      "waits for idle floor runs; the WAL position is the cluster's, so any write restarts it",
  },
];

/** A shard's files as the two runs it makes. */
export type LaneSplit = {
  /** Run first, with `--parallel`. */
  readonly parallel: readonly string[];
  /** Run after, one file at a time. */
  readonly serial: readonly string[];
};

/**
 * Splits files into the parallel batch and the serial lane. Each file lands in exactly one.
 *
 * @param files - Repository-root paths
 * @returns Both lists, in input order
 */
export function splitSerialLane(files: readonly string[]): LaneSplit {
  const lane = new Set(POSTGRES_SERIAL_LANE.map((item) => item.file));
  return {
    parallel: files.filter((file) => !lane.has(file)),
    serial: files.filter((file) => lane.has(file)),
  };
}
