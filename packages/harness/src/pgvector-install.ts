/**
 * Starts a Postgres container that already includes pgvector.
 *
 * Official `postgres` images do not ship it (D281). Installing the PGDG
 * package into the suite containers upgrades the server minor and breaks
 * libraries still mapped by the running process, so these proofs use
 * `pgvector/pgvector:pg<major>` on their own port. A missing tag is a skip.
 *
 * Every `docker` command is awaited, never run synchronously. The image pull takes
 * longer than a connect timeout, and a blocked event loop would fail the connects
 * that other tasks of the same file have open.
 */

import { postgresVersionFromEnv } from "./version.js";

const CONTAINER = "okmodel-pgvector";

/**
 * The pgvector image for the major under test.
 *
 * @returns The image tag the proof container runs
 */
export function pgvectorImage(): string {
  return `pgvector/pgvector:pg${postgresVersionFromEnv()}`;
}

/**
 * Ensures the pgvector container is accepting connections.
 *
 * @param docker - The `docker` command
 * @returns The database URL, or why this major has no image
 */
export async function ensurePgvector(
  docker = "docker",
): Promise<
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string }
> {
  const image = pgvectorImage();
  const port = process.env.OKM_PGVECTOR_PORT ?? "55435";
  const url = `postgres://okm:okm@127.0.0.1:${port}/okm`;
  if ((await runningImage(docker)) === image && (await vectorReady(docker))) {
    return { ok: true, url };
  }
  await run([docker, "rm", "-f", CONTAINER]);
  const started = await run([
    docker,
    "run",
    "-d",
    "--name",
    CONTAINER,
    "-e",
    "POSTGRES_USER=okm",
    "-e",
    "POSTGRES_PASSWORD=okm",
    "-e",
    "POSTGRES_DB=okm",
    "-p",
    `${port}:5432`,
    image,
  ]);
  if (started.status !== 0) {
    const detail = `${started.stdout}${started.stderr}`;
    const missing = detail.includes("manifest unknown") || detail.includes("not found");
    return {
      ok: false,
      reason: missing ? `${image} has no build for this major` : `${image} did not start`,
    };
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await vectorReady(docker)) return { ok: true, url };
    await Bun.sleep(500);
  }
  return { ok: false, reason: `${image} did not accept connections` };
}

/**
 * The image of the running proof container, when one exists.
 *
 * @param docker - The `docker` command
 * @returns The image name, or `undefined` when the container is absent
 */
async function runningImage(docker: string): Promise<string | undefined> {
  const inspect = await run([docker, "inspect", "-f", "{{.Config.Image}}", CONTAINER]);
  if (inspect.status !== 0) return undefined;
  const image = inspect.stdout.trim();
  return image.length > 0 ? image : undefined;
}

/**
 * Reports whether `vector` can be created in the proof container.
 *
 * The probe connects over TCP. While the image initializes it runs a temporary
 * server on the Unix socket only, and a probe there passes before the published
 * port answers, so the first connect from the host is reset.
 *
 * @param docker - The `docker` command
 * @returns `true` when the extension is listed
 */
async function vectorReady(docker: string): Promise<boolean> {
  const probe = await run([
    docker,
    "exec",
    CONTAINER,
    "psql",
    "-h",
    "127.0.0.1",
    "-U",
    "okm",
    "-d",
    "okm",
    "-tAc",
    "select 1 from pg_available_extensions where name = 'vector'",
  ]);
  return probe.status === 0 && probe.stdout.trim() === "1";
}

/**
 * Runs one command to its end. A command that cannot start has status 1.
 *
 * @param command - Program and arguments
 * @returns Exit status and what it wrote
 */
async function run(
  command: string[],
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { status, stdout, stderr };
  } catch (error) {
    return { status: 1, stdout: "", stderr: String(error) };
  }
}
