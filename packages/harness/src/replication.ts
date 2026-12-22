import { join } from "node:path";

import type { Sql } from "postgres";

import { compareLsn } from "./lsn.js";
import { openPostgres, postgresReachable } from "./postgres.js";
import { replicaUrl, primaryUrl, type ReplicaName } from "./topology.js";

/** Session lock so two files do not pause or stop a replica at the same time. */
const REPLICATION_LOCK = 640640640;

const composeFile = join(import.meta.dir, "..", "docker", "compose.yml");
const repoRoot = join(import.meta.dir, "..", "..", "..");

/**
 * Reads `pg_current_wal_insert_lsn()` on the primary.
 *
 * @param sql - An open primary connection. A short-lived one is used when omitted
 * @returns The insert LSN
 */
export async function readInsertLsn(sql?: Sql): Promise<string> {
  if (sql !== undefined) return readLsn(sql, "select pg_current_wal_insert_lsn()::text as lsn");
  return withPrimary((connection) =>
    readLsn(connection, "select pg_current_wal_insert_lsn()::text as lsn"),
  );
}

/**
 * Reads `pg_last_wal_replay_lsn()` on a replica.
 *
 * @param replica - Which replica
 * @returns The replay LSN
 */
export async function readReplayLsn(replica: ReplicaName): Promise<string> {
  return withReplica(replica, (sql) =>
    readLsn(sql, "select pg_last_wal_replay_lsn()::text as lsn"),
  );
}

/**
 * Pauses WAL replay on a replica (`pg_wal_replay_pause`).
 *
 * Returns once `pg_is_wal_replay_paused()` is true.
 *
 * @param replica - Which replica
 */
export async function pauseWalReplay(replica: ReplicaName): Promise<void> {
  await withReplica(replica, async (sql) => {
    await sql`select pg_wal_replay_pause()`;
    await waitUntil(async () => {
      const rows = await sql<{ paused: boolean }[]>`select pg_is_wal_replay_paused() as paused`;
      return rows[0]?.paused === true;
    }, `replay on replica ${replica} did not pause`);
  });
}

/**
 * Resumes WAL replay on a replica (`pg_wal_replay_resume`).
 *
 * Does nothing when replay is already running.
 *
 * @param replica - Which replica
 */
export async function resumeWalReplay(replica: ReplicaName): Promise<void> {
  await withReplica(replica, async (sql) => {
    const rows = await sql<{ paused: boolean }[]>`select pg_is_wal_replay_paused() as paused`;
    if (rows[0]?.paused === true) await sql`select pg_wal_replay_resume()`;
  });
}

/**
 * Polls a replica until its replay LSN reaches `target`.
 *
 * @param replica - Which replica
 * @param target - Insert LSN the replica must catch
 * @param timeoutMs - How long to poll. Defaults to 45 seconds
 * @returns The replay LSN that satisfied the wait
 */
export async function waitForReplayLsn(
  replica: ReplicaName,
  target: string,
  timeoutMs = 45_000,
): Promise<string> {
  return withReplica(replica, async (sql) => {
    let latest = "";
    await waitUntil(
      async () => {
        const rows = await sql<
          { lsn: string | null }[]
        >`select pg_last_wal_replay_lsn()::text as lsn`;
        const lsn = rows[0]?.lsn;
        if (lsn === null || lsn === undefined || lsn === "") return false;
        latest = lsn;
        return compareLsn(lsn, target) >= 0;
      },
      `replica ${replica} replay LSN did not reach ${target} (last ${latest === "" ? "null" : latest})`,
      timeoutMs,
    );
    return latest;
  });
}

/**
 * Holds a cluster advisory lock for the duration of `fn`.
 *
 * Streaming-replication tests share one primary. The lock keeps a pause, a
 * resume, or a stopped replica from overlapping another file.
 *
 * @param fn - Work that touches replay or a replica container
 * @returns Whatever `fn` returns
 */
export async function withReplicationLock<T>(fn: () => Promise<T>): Promise<T> {
  const sql = openPostgres(primaryUrl());
  await sql.unsafe(`select pg_advisory_lock(${String(REPLICATION_LOCK)})`);
  try {
    return await fn();
  } finally {
    await sql
      .unsafe(`select pg_advisory_unlock(${String(REPLICATION_LOCK)})`)
      .catch(() => undefined);
    await sql.end({ timeout: 5 });
  }
}

/**
 * Stops or starts one replica container and waits until that is visible.
 *
 * Stop waits until the published port refuses connections. Start waits until
 * the standby serves that port and has replayed the primary's WAL position
 * ({@link waitForStandby}).
 *
 * @param replica - Which replica
 * @param running - `false` stops the container, `true` starts it
 */
export async function setReplicaContainer(replica: ReplicaName, running: boolean): Promise<void> {
  const service = replica === "a" ? "replica-a" : "replica-b";
  const proc = Bun.spawn(
    ["docker", "compose", "-f", composeFile, "-p", "okmodel", running ? "start" : "stop", service],
    { cwd: repoRoot, stdout: "ignore", stderr: "pipe", env: process.env },
  );
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(
      `docker compose ${running ? "start" : "stop"} ${service} failed: ${stderr.trim()}`,
    );
  }
  const url = replicaUrl(replica);
  if (!running) {
    await waitUntil(async () => !(await postgresReachable(url)), `replica ${replica} did not stop`);
    return;
  }
  await waitForStandby(replica, `replica ${replica} did not start`, 45_000);
}

/**
 * Polls until a started replica is a standby that has caught up.
 *
 * Ready means the published port answers, `pg_is_in_recovery()` is true, and the
 * replay LSN has reached the primary's flush LSN read when the wait began.
 *
 * `docker compose start` succeeds even when the server exits right after, and
 * the topology has no restart policy. An exited container is started once more,
 * with its log printed. The error names what the last probe saw.
 *
 * @param replica - Which replica
 * @param message - Start of the error
 * @param timeoutMs - How long to poll
 */
async function waitForStandby(
  replica: ReplicaName,
  message: string,
  timeoutMs: number,
): Promise<void> {
  const service = replica === "a" ? "replica-a" : "replica-b";
  const container = `okmodel-${service}-1`;
  const target = await withPrimary((sql) =>
    readLsn(sql, "select pg_current_wal_flush_lsn()::text as lsn"),
  ).catch(() => undefined);
  const deadline = Date.now() + timeoutMs;
  let restarted = false;
  let inspected = 0;
  let nudged = 0;
  let last = "no probe ran";
  while (Date.now() < deadline) {
    try {
      const state = await withReplica(replica, async (sql) => {
        const rows = await sql<{ recovering: boolean; lsn: string | null }[]>`
          select pg_is_in_recovery() as recovering, pg_last_wal_replay_lsn()::text as lsn`;
        return rows[0];
      });
      const lsn = state?.lsn ?? "";
      const caughtUp = target === undefined || (lsn !== "" && compareLsn(lsn, target) >= 0);
      if (state?.recovering === true && caughtUp) return;
      last = `in recovery ${String(state?.recovering)}, replayed ${lsn} of ${String(target)}`;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() - inspected > 1_000) {
      inspected = Date.now();
      const status = await docker(["inspect", "-f", "{{.State.Status}}", container]);
      if (status === "exited" && !restarted) {
        restarted = true;
        console.warn(
          `${container} exited after start, starting it again\n${await replicaLog(container)}`,
        );
        await compose(["start", service]);
      }
    }
    // A standby can wait for the primary's next running-transactions record.
    // A checkpoint writes one, and `pg_basebackup` waits for one too.
    if (Date.now() - nudged > 2_000) {
      nudged = Date.now();
      await withPrimary((sql) => sql`checkpoint`).catch(() => undefined);
    }
    await pause(50);
  }
  const status = await docker(["inspect", "-f", "{{.State.Status}}", container]);
  const ready = await docker(["exec", container, "pg_isready"]);
  throw new Error(
    `${message}: container ${status}, pg_isready "${ready}", last probe: ${last}\n` +
      (await replicaLog(container)),
  );
}

/** Output of one `docker` command, trimmed. A failed command returns its message. */
async function docker(args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return `${stdout}${stderr}`.trim();
}

/** The last lines the replica's server wrote. */
function replicaLog(container: string): Promise<string> {
  return docker(["logs", "--tail", "40", container]);
}

/**
 * Promotes a replica to a standalone primary (`pg_ctl promote`).
 *
 * The replica leaves the topology's stream. Call {@link rebuildReplica} when
 * the test is done. Returns once `pg_is_in_recovery()` is false.
 *
 * @param replica - Which replica
 */
export async function promoteReplica(replica: ReplicaName): Promise<void> {
  const service = replica === "a" ? "replica-a" : "replica-b";
  await compose(["exec", "-T", "-u", "postgres", service, "pg_ctl", "promote", "-w"]);
  await waitUntil(async () => {
    const sql = openPostgres(replicaUrl(replica));
    try {
      const rows = await sql<{ recovering: boolean }[]>`select pg_is_in_recovery() as recovering`;
      return rows[0]?.recovering === false;
    } catch {
      return false;
    } finally {
      await sql.end({ timeout: 5 });
    }
  }, `replica ${replica} did not leave recovery`);
}

/**
 * Throws a replica's container away and clones it again from the primary.
 *
 * Used after {@link promoteReplica}, and after a test that changed its settings.
 * Returns once the new standby is in recovery.
 *
 * @param replica - Which replica
 */
export async function rebuildReplica(replica: ReplicaName): Promise<void> {
  const service = replica === "a" ? "replica-a" : "replica-b";
  await compose(["rm", "-sfv", service]);
  await compose(["up", "-d", service]);
  await waitForStandby(replica, `replica ${replica} did not come back as a standby`, 90_000);
}

/** Runs `docker compose` for the topology and throws its stderr on a non-zero exit. */
async function compose(args: readonly string[]): Promise<void> {
  const proc = Bun.spawn(["docker", "compose", "-f", composeFile, "-p", "okmodel", ...args], {
    cwd: repoRoot,
    stdout: "ignore",
    stderr: "pipe",
    env: process.env,
  });
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed: ${stderr.trim()}`);
}

async function readLsn(sql: Sql, query: string): Promise<string> {
  const rows = await sql.unsafe<{ lsn: string | null }[]>(query);
  const lsn = rows[0]?.lsn;
  if (lsn === null || lsn === undefined || lsn === "") {
    throw new Error(`Query did not return an LSN: ${query}`);
  }
  return lsn;
}

async function withPrimary<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = openPostgres(primaryUrl());
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function withReplica<T>(replica: ReplicaName, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = openPostgres(replicaUrl(replica));
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  message: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(50);
  }
  throw new Error(message);
}

/** Gap between probes. The caller already awaits the condition itself. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
