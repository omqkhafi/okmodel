/**
 * A Postgres server that is not part of the topology: its own cluster, so its
 * `system_identifier` differs from the primary's. Tests use it as the "replica"
 * that is really another server.
 */

import { openPostgres, postgresReachable } from "./postgres.js";
import { postgresVersionFromEnv } from "./version.js";

/** A running standalone server. */
export type StandalonePostgres = {
  /** `postgres://` URL of database `okm`. */
  readonly url: string;
  /** Removes the container. */
  stop(): Promise<void>;
};

/**
 * Starts a throwaway server on a free local port and waits until it answers.
 *
 * @returns Its URL and a stop function
 */
export async function startStandalonePostgres(): Promise<StandalonePostgres> {
  const image = `postgres:${postgresVersionFromEnv()}`;
  const run = Bun.spawn(
    [
      "docker",
      "run",
      "-d",
      "--rm",
      "-p",
      "127.0.0.1::5432",
      "-e",
      "POSTGRES_USER=okm",
      "-e",
      "POSTGRES_PASSWORD=okm",
      "-e",
      "POSTGRES_DB=okm",
      image,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const id = (await new Response(run.stdout).text()).trim();
  if ((await run.exited) !== 0 || id === "") {
    throw new Error(`docker run ${image} failed: ${await new Response(run.stderr).text()}`);
  }
  const stop = async (): Promise<void> => {
    const proc = Bun.spawn(["docker", "rm", "-f", id], { stdout: "ignore", stderr: "ignore" });
    await proc.exited;
  };
  try {
    const port = await publishedPort(id);
    const url = `postgres://okm:okm@127.0.0.1:${port}/okm`;
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (await answers(url)) return { url, stop };
      if (Date.now() > deadline) throw new Error("the standalone server did not start");
      await Bun.sleep(250);
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

async function publishedPort(id: string): Promise<string> {
  const proc = Bun.spawn(["docker", "port", id, "5432/tcp"], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const port = /:(\d+)\s*$/m.exec(text)?.[1];
  if (port === undefined) throw new Error(`no published port for ${id}`);
  return port;
}

/** The server accepts a query. The image restarts once during init, so reachability alone is not enough. */
async function answers(url: string): Promise<boolean> {
  if (!(await postgresReachable(url))) return false;
  const sql = openPostgres(url);
  try {
    await sql`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}
