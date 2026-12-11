/**
 * The TLS lab's two host ports, and the one way to start it.
 *
 * `OKM_TLS_GOOD_PORT` and `OKM_TLS_WRONG_PORT` move the ports. The defaults
 * live here only: `tls-lab.sh` receives the values this module read.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function portFrom(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} is not a port: ${raw}`);
  }
  return port;
}

/** Host port of the server whose certificate names localhost and 127.0.0.1. */
export const TLS_GOOD_PORT = portFrom("OKM_TLS_GOOD_PORT", 55_440);

/** Host port of the server whose certificate names another host. */
export const TLS_WRONG_PORT = portFrom("OKM_TLS_WRONG_PORT", 55_441);

/**
 * Runs `tls-lab.sh` on the two ports. Its output, with the container status
 * and logs of a lab that did not start, goes to this process's streams.
 *
 * @returns Whether the script printed `ready`
 */
export function startTlsLab(): boolean {
  const started = spawnSync("bash", [fileURLToPath(new URL("tls-lab.sh", import.meta.url))], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    stdio: "inherit",
    env: {
      ...process.env,
      OKM_TLS_GOOD_PORT: String(TLS_GOOD_PORT),
      OKM_TLS_WRONG_PORT: String(TLS_WRONG_PORT),
    },
  });
  return started.status === 0;
}
