/**
 * What a person reads when a connection fails.
 *
 * postgres.js words its failures as `write CONNECT_TIMEOUT host:port`, with
 * `undefined` for a host it never learned. The messages here come from real
 * sockets: a closed port, a socket that accepts and never answers, and a
 * client that already ended.
 */

import { expect, test } from "bun:test";
import net from "node:net";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import { failureText } from "../src/tooling/cli/failure.js";
import { sessionFailure } from "../src/tooling/migrate/lost.js";

const gate = await loadPostgresGate();

async function listening(accept: boolean): Promise<{ url: string; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  if (!accept) await new Promise((resolve) => server.close(resolve));
  return {
    url: `postgres://okm:okm@127.0.0.1:${String(port)}/okm`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("The call did not fail.");
}

test("postgres.js on a socket that never answers says it timed out connecting to its host and port", async () => {
  const silent = await listening(true);
  try {
    const pool = openPostgresJs({ url: silent.url, max: 1 });
    const error = await failure(() => pool.execute("select 1"));
    await pool.close();
    const mapped = sessionFailure(error);
    expect(mapped?.message).toBe(`Timed out connecting to ${new URL(silent.url).host}.`);
    expect(failureText(mapped)).toContain("I could not reach the target");
  } finally {
    await silent.close();
  }
}, 20_000);

test("postgres.js on a closed port names the host and port it refused", async () => {
  const closed = await listening(false);
  const pool = openPostgresJs({ url: closed.url, max: 1 });
  const error = await failure(() => pool.execute("select 1"));
  await pool.close();
  const port = new URL(closed.url).port;
  expect(sessionFailure(error)?.message).toBe(`connect ECONNREFUSED 127.0.0.1:${port}`);
});

postgresTest(gate, "postgres.js after end() names the host and port it had ended", async () => {
  const sql = openPostgres();
  await sql.end();
  const error = await failure(() => sql.unsafe("select 1"));
  const port = new URL(primaryUrl()).port;
  expect(sessionFailure(error)?.message).toBe(
    `The connection to 127.0.0.1:${port} had already ended.`,
  );
});

test("node-postgres on a closed port names the host and port it refused", async () => {
  const closed = await listening(false);
  const pool = openPg({ url: closed.url, max: 1 });
  const error = await failure(() => pool.execute("select 1"));
  await pool.close();
  const port = new URL(closed.url).port;
  expect(sessionFailure(error)?.message).toBe(`connect ECONNREFUSED 127.0.0.1:${port}`);
});

test("node-postgres on a socket that never answers keeps its own plain message", async () => {
  const silent = await listening(true);
  try {
    const pool = openPg({ url: silent.url, max: 1, timeouts: { acquire: 1_000 } });
    const error = await failure(() => pool.execute("select 1"));
    await pool.close();
    expect((error as Error).message).toBe("Connection terminated due to connection timeout");
  } finally {
    await silent.close();
  }
}, 20_000);

function watchWarnings(driver: string, mode: string): string[] {
  const proc = Bun.spawnSync(
    ["bun", join(repoRoot(), "tests/watch-reason.worker.ts"), driver, mode],
    { cwd: repoRoot(), stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  const out = proc.stdout.toString();
  expect(proc.exitCode, `${out}${proc.stderr.toString()}`).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1) ?? "[]") as string[];
}

test("watch on postgres.js says it timed out connecting to the database", () => {
  expect(watchWarnings("postgres.js", "silent")).toEqual([
    "okmodel: watch is polling (timed out connecting to the database).",
  ]);
}, 40_000);

test("watch on a closed port keeps the host out of the warning", () => {
  for (const driver of ["postgres.js", "pg"]) {
    const warnings = watchWarnings(driver, "refused");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith("okmodel: watch is polling (");
    expect(warnings[0]).not.toContain("127.0.0.1");
  }
}, 40_000);
