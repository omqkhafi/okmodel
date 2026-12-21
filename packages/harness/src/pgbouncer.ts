import { chmodSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A PgBouncer in transaction mode in front of the topology primary. */
export type Pgbouncer = {
  /** Connection URL for a client that goes through the pooler. */
  readonly url: string;
  /** Stops the container and removes its config. */
  stop(): Promise<void>;
};

/** Where each PgBouncer version is published. The entrypoint is replaced, so the images only need the binary. */
export const PGBOUNCER_IMAGES = {
  "1.22": { image: "pgbouncer/pgbouncer:1.22.1", binary: "/opt/pgbouncer/pgbouncer" },
  "1.26": { image: "edoburu/pgbouncer:v1.26.1-p0", binary: "/usr/bin/pgbouncer" },
} as const;

/**
 * Starts PgBouncer with `pool_mode = transaction` and a small server pool.
 *
 * @param version - Which image to run
 * @param maxPrepared - `max_prepared_statements`
 * @param port - Listen port on the host network
 * @param primary - Primary URL the pooler connects to
 * @param stock - When true, no `ignore_startup_parameters`: only `pool_mode = transaction` is set, as a fresh install
 * @returns The pooler
 */
export async function startPgbouncer(
  version: keyof typeof PGBOUNCER_IMAGES,
  maxPrepared: number,
  port: number,
  primary: string,
  stock = false,
): Promise<Pgbouncer> {
  const upstream = new URL(primary);
  const dir = mkdtempSync(join(tmpdir(), "okm-pgb-"));
  writeFileSync(
    join(dir, "pgbouncer.ini"),
    [
      "[databases]",
      `* = host=${upstream.hostname} port=${upstream.port}`,
      "[pgbouncer]",
      "listen_addr = 127.0.0.1",
      `listen_port = ${String(port)}`,
      "auth_type = plain",
      `auth_file = /cfg/userlist.txt`,
      "pool_mode = transaction",
      "default_pool_size = 2",
      `max_prepared_statements = ${String(maxPrepared)}`,
      ...(stock ? [] : ["ignore_startup_parameters = extra_float_digits,options"]),
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "userlist.txt"),
    `"${decodeURIComponent(upstream.username)}" "${decodeURIComponent(upstream.password)}"\n`,
  );
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "pgbouncer.ini"), 0o644);
  chmodSync(join(dir, "userlist.txt"), 0o644);
  const name = `okm-pgb-${String(port)}`;
  const run = Bun.spawnSync([
    "docker",
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--network",
    "host",
    "-v",
    `${dir}:/cfg:ro`,
    "--entrypoint",
    PGBOUNCER_IMAGES[version].binary,
    PGBOUNCER_IMAGES[version].image,
    "/cfg/pgbouncer.ini",
  ]);
  if (run.exitCode !== 0) throw new Error(`pgbouncer did not start: ${run.stderr.toString()}`);
  const url = new URL(primary);
  url.port = String(port);
  url.hostname = "127.0.0.1";
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const probe = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {},
        open(socket) {
          socket.end();
        },
      },
    }).catch(() => undefined);
    if (probe !== undefined) break;
    if (attempt === 149) {
      const logs = Bun.spawnSync(["docker", "logs", name]);
      Bun.spawnSync(["docker", "rm", "-f", name]);
      throw new Error(
        `pgbouncer never listened on ${String(port)}: ${logs.stderr.toString()}${logs.stdout.toString()}`,
      );
    }
    await Bun.sleep(100);
  }
  return {
    url: url.toString(),
    async stop() {
      Bun.spawnSync(["docker", "rm", "-f", name]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
