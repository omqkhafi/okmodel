/**
 * The TLS lab: two Postgres containers, and the one way to start them.
 *
 * Docker picks the host ports (`-p 127.0.0.1::5432`) and this module reads
 * them back with `docker port`, so the test and the lab share one value and
 * no fixed port can be busy. The containers are named after the checkout
 * (a short hash of its path), so two worktrees never reuse each other's lab
 * or certificates, and only a container with this checkout's name is removed.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const certs = fileURLToPath(new URL("../../.cache/tls-lab/", import.meta.url));
const id = createHash("sha256").update(root).digest("hex").slice(0, 8);

/** Container of the server whose certificate names localhost and 127.0.0.1. */
export const TLS_GOOD_NAME = `okm-tls-${id}-good`;

/** Container of the server whose certificate names another host. */
export const TLS_WRONG_NAME = `okm-tls-${id}-wrong`;

/** The host ports Docker gave the two servers. */
export interface TlsLabPorts {
  readonly good: number;
  readonly wrong: number;
}

/** Host port Docker published for a running container, or undefined. */
function publishedPort(name: string): number | undefined {
  const out = spawnSync("docker", ["port", name, "5432/tcp"], {
    encoding: "utf8",
  });
  if (out.status !== 0) return undefined;
  const port = /:(\d+)\s*$/m.exec(out.stdout)?.[1];
  return port === undefined ? undefined : Number(port);
}

function ready(name: string): boolean {
  const out = spawnSync("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "okm"], {
    stdio: "ignore",
  });
  return out.status === 0;
}

function running(): TlsLabPorts | undefined {
  if (!existsSync(`${certs}ca.crt`)) return undefined;
  const good = publishedPort(TLS_GOOD_NAME);
  const wrong = publishedPort(TLS_WRONG_NAME);
  if (good === undefined || wrong === undefined) return undefined;
  return ready(TLS_GOOD_NAME) && ready(TLS_WRONG_NAME) ? { good, wrong } : undefined;
}

/**
 * Reuses this checkout's lab when both servers answer, otherwise runs
 * `tls-lab.sh`. The script's output, with the container status and logs of a
 * lab that did not start, goes to this process's streams.
 *
 * @returns The ports Docker chose, or undefined when the lab did not start
 */
export function startTlsLab(): TlsLabPorts | undefined {
  const reused = running();
  if (reused !== undefined) return reused;
  const started = spawnSync("bash", [fileURLToPath(new URL("tls-lab.sh", import.meta.url))], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      OKM_TLS_GOOD_NAME: TLS_GOOD_NAME,
      OKM_TLS_WRONG_NAME: TLS_WRONG_NAME,
    },
  });
  if (started.status !== 0) return undefined;
  const good = publishedPort(TLS_GOOD_NAME);
  const wrong = publishedPort(TLS_WRONG_NAME);
  return good === undefined || wrong === undefined ? undefined : { good, wrong };
}
