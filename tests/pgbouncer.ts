/**
 * A PgBouncer in front of the topology primary, for the pooler checks.
 *
 * The tests that need it return early when no `pgbouncer` binary is on the PATH.
 */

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
 * @param settings - Extra `[pgbouncer]` lines, and the server connections one pool may open
 */
export async function withPgbouncer(
  roundRobin: 0 | 1,
  body: (url: string) => Promise<void>,
  settings: { readonly lines?: string; readonly poolSize?: number } = {},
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
    const proc = Bun.spawn(["pgbouncer", "--version"], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const match = /PgBouncer (\d+)\.(\d+)/.exec(out);
    if (match?.[1] === undefined || match?.[2] === undefined) return undefined;
    return { major: Number(match[1]), minor: Number(match[2]) };
  } catch {
    return undefined;
  }
}
