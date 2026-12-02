/**
 * A PgBouncer in front of the topology primary, for the pooler checks.
 *
 * A test that needs it gates on {@link poolerGate}: a missing binary fails the test in the CI pooler
 * job and is a printed skip elsewhere. Older tests here still return early without one.
 */

import { test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { primaryUrl } from "../packages/harness/src/topology.js";
import { poolerConfig, POOLER_PORT } from "../scripts/pooler-proof.js";

/**
 * Runs a body with a transaction-mode PgBouncer in front of the primary.
 *
 * @param roundRobin - `server_round_robin`
 * @param body - Receives the pooler URL
 * @param settings - Extra `[pgbouncer]` lines, extra `[databases]` lines, and the server
 *   connections one pool may open
 */
export async function withPgbouncer(
  roundRobin: 0 | 1,
  body: (url: string) => Promise<void>,
  settings: {
    readonly lines?: string;
    readonly databases?: string;
    readonly poolSize?: number;
  } = {},
): Promise<void> {
  const primary = new URL(primaryUrl());
  const dir = mkdtempSync(join(tmpdir(), "okm-roles-pooler-"));
  const port = POOLER_PORT + 10 + roundRobin;
  writeFileSync(join(dir, "users.txt"), '"okm" ""\n');
  const ini = poolerConfig(
    primary.hostname,
    primary.port,
    decodeURIComponent(primary.username),
    decodeURIComponent(primary.password),
    dir,
  ).replace(`listen_port = ${String(POOLER_PORT)}`, `listen_port = ${String(port)}`);
  writeFileSync(
    join(dir, "pgbouncer.ini"),
    ini
      .replace("[pgbouncer]", `${settings.databases ?? ""}\n[pgbouncer]`)
      .replace(/server_round_robin = 1/, `server_round_robin = ${String(roundRobin)}`)
      .replace(
        "pool_mode = transaction",
        `pool_mode = transaction\ndefault_pool_size = ${String(settings.poolSize ?? 2)}\n${settings.lines ?? ""}`,
      ),
  );
  const child = Bun.spawn(["pgbouncer", join(dir, "pgbouncer.ini")], {
    cwd: dir,
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    await waitForPort(port);
    await body(`postgres://okm:okm@127.0.0.1:${String(port)}/okm`);
  } finally {
    child.kill();
    await child.exited.catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: { data() {} },
    }).catch(() => undefined);
    if (socket !== undefined) {
      socket.end();
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error(`pgbouncer did not open 127.0.0.1:${String(port)}`);
}

/** The PgBouncer version on the PATH, or `undefined`. */
export async function pgbouncerVersion(): Promise<{ major: number; minor: number } | undefined> {
  try {
    const proc = Bun.spawn(["pgbouncer", "--version"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const match = /PgBouncer (\d+)\.(\d+)/.exec(out);
    if (match?.[1] === undefined || match?.[2] === undefined) return undefined;
    return { major: Number(match[1]), minor: Number(match[2]) };
  } catch {
    return undefined;
  }
}

/**
 * What a pooler test does when there is no `pgbouncer` binary.
 *
 * `fail` is set where the binary is promised: the CI `pooler` job installs it and sets
 * `OKM_REQUIRE_POOLER=1`, and a missing one there is a broken job. Anywhere else, the Postgres suite
 * shards and a local run included, the test is a skip, and `message` says why, so a green run never
 * hides it.
 */
export type PoolerGate = {
  readonly run: boolean;
  readonly fail: boolean;
  readonly message: string;
};

/**
 * Probes for the `pgbouncer` binary once per test file and prints the skip reason.
 *
 * @param alternative - A pooler URL the run was given instead of a binary, if any
 * @returns Whether the pooler tests can run, and what to do when they cannot
 */
export async function poolerGate(alternative?: string): Promise<PoolerGate> {
  if (alternative !== undefined && alternative !== "") {
    return { run: true, fail: false, message: "" };
  }
  if ((await pgbouncerVersion()) !== undefined) return { run: true, fail: false, message: "" };
  const fail = process.env.OKM_REQUIRE_POOLER === "1";
  const message =
    "No pgbouncer binary on the PATH. Install pgbouncer 1.26 to run the pooler tests.";
  if (!fail) console.warn(`SKIPPED pooler tests: ${message}`);
  return { run: false, fail, message };
}

/**
 * Registers a test that needs PgBouncer: it fails where the binary is required and is skipped
 * elsewhere when it is missing. The Postgres gate is separate: wrap the body with `postgresTest`.
 *
 * @param gate - Result of {@link poolerGate}
 * @param name - Test name, used when the pooler is missing
 * @param register - Registers the real test
 */
export function poolerRegistration(gate: PoolerGate, name: string, register: () => void): void {
  if (gate.run) return register();
  if (gate.fail) {
    test(name, () => {
      throw new Error(gate.message);
    });
    return;
  }
  test.skip(name, () => undefined);
}
