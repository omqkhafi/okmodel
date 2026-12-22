/**
 * Repeats one Postgres test file, alone or with the files of its CI shard.
 *
 * For a test that failed in `suite / <major> / <shard>` and passes by itself.
 * A manual tool: no CI job runs it. The topology must be up (`bun run db:up`).
 *
 *   bun ./scripts/repeat-shard.ts tests/x-pg.test.ts --runs 20
 *   bun ./scripts/repeat-shard.ts tests/x-pg.test.ts --runs 20 --alone
 *
 * A shard run is `postgres-suite.ts --shard <shard>`, the command CI runs, on
 * the shard the file is dealt to at this checkout. It takes as long as the CI
 * job. `--fresh` recreates the topology before each run, as a CI job starts
 * with one; it deletes the data in the local topology.
 */

import { parseArgs } from "node:util";

import { postgresVersionFromEnv } from "../packages/harness/src/version.js";
import { postgresShards, type PostgresShardGroup } from "./ci-postgres-shards.js";
import { discoverTestFiles, failedStatePath } from "./postgres-suite.js";
import { repoRoot } from "./root.js";
import { readState } from "./test-state.js";

/**
 * The shard a file is dealt to.
 *
 * @param groups - The deal
 * @param file - Path from the repository root
 * @returns The shard's group, or undefined when no shard runs the file
 */
export function shardOf(
  groups: readonly PostgresShardGroup[],
  file: string,
): PostgresShardGroup | undefined {
  return groups.find((group) => group.files.includes(file));
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      runs: { type: "string", default: "20" },
      alone: { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
    },
  });
  const root = repoRoot();
  const file = positionals[0]?.replace(/^\.\//, "");
  const runs = Number(values.runs);
  const group =
    file === undefined
      ? undefined
      : shardOf(postgresShards(root, discoverTestFiles(root)).groups, file);
  if (file === undefined || group === undefined || !Number.isInteger(runs) || runs < 1) {
    console.error(
      "usage: bun ./scripts/repeat-shard.ts <test file on a shard> [--runs N] [--alone] [--fresh]",
    );
    process.exit(2);
  }
  // `CI` turns the suite's failed-file record off, and this reads it.
  const env: Record<string, string | undefined> = { ...process.env, REQUIRE_DOCKER: "1" };
  delete env.CI;
  delete process.env.CI;
  const state = failedStatePath(root, postgresVersionFromEnv(), group.name);
  const run = async (cmd: readonly string[]): Promise<number> =>
    await Bun.spawn([...cmd], { cwd: root, env, stdout: "inherit", stderr: "inherit" }).exited;
  const command = values.alone
    ? ["bun", "test", `./${file}`]
    : ["bun", "./scripts/postgres-suite.ts", "--shard", group.name];
  // Some shards read `dist/`; CI builds it before the suite.
  if (!values.alone && group.needsBuild && (await run(["bun", "run", "build"])) !== 0) {
    process.exit(1);
  }
  let passed = 0;
  const others = new Set<string>();
  for (let index = 0; index < runs; index += 1) {
    if (values.fresh) {
      if ((await run(["bun", "run", "db:down"])) !== 0) process.exit(1);
      if ((await run(["bun", "run", "db:up"])) !== 0) process.exit(1);
    }
    const code = await run(command);
    let ok = code === 0;
    if (!ok && !values.alone) {
      const recorded = readState(state, (value): value is { failed: readonly string[] } =>
        Array.isArray((value as { failed?: unknown } | null)?.failed),
      );
      // A run that failed and named no file does not count as a pass.
      ok = recorded !== undefined && recorded.failed.length > 0 && !recorded.failed.includes(file);
      for (const name of recorded?.failed ?? []) if (name !== file) others.add(name);
    }
    if (ok) passed += 1;
    console.error(
      `[repeat-shard] run ${String(index + 1)}/${String(runs)}: ${ok ? "pass" : "FAIL"}`,
    );
  }
  const where = values.alone
    ? "alone"
    : `with shard ${group.name} (${String(group.files.length)} files)`;
  console.error(`[repeat-shard] ${file} ${where}: ${String(passed)}/${String(runs)} passed`);
  if (others.size > 0)
    console.error(`[repeat-shard] other files that failed: ${[...others].join(", ")}`);
  process.exit(passed === runs ? 0 : 1);
}
