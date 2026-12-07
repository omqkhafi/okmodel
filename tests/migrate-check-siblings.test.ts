/**
 * `okm migrate check` with two migration files that share a number, when the
 * target cannot give a history.
 *
 * Nothing here needs a database. The selected target is missing (OKM1845),
 * refuses the connection, or accepts it and never answers. Each run ends with
 * its own exit code inside a bound, and never advises deleting a file: the
 * only thing left to choose by is name order. Bound for the hanging target:
 * 3 s for the optional sibling read plus 5 s for the scratch-schema connect,
 * about 8 s measured, so a run that passes 30 s is a hang.
 */

import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { exitCodeForCode } from "../src/tooling/cli/outcome.js";
import { okm, okmWithin } from "./cli-output-harness.js";

const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };
/** A run that takes longer than this is a hang, not a slow target. */
const HANG_LIMIT_MS = 30_000;

function users(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("users", { id: t.integer().primaryKey(), name: t.text()${extra} })] });\n`;
}

function config(database: string | undefined): string {
  const target = database === undefined ? "" : `, database: ${JSON.stringify(database)}`;
  return `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations"${target} });\n`;
}

function setAside(dir: string, prefix: string, to: string): void {
  for (const file of readdirSync(join(dir, "migrations"))) {
    if (!file.startsWith(prefix)) continue;
    cpSync(join(dir, "migrations", file), join(to, file));
    rmSync(join(dir, "migrations", file));
  }
}

const scratch: string[] = [];
let project: string;
let server: Server;
const sockets = new Set<Socket>();
let accepted = 0;
let hangUrl: string;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-check-siblings-"));
  const branchA = mkdtempSync(join(tmpdir(), "okm-check-siblings-a-"));
  const branchB = mkdtempSync(join(tmpdir(), "okm-check-siblings-b-"));
  scratch.push(dir, branchA, branchB);
  project = dir;
  // Two branches generated from `0001_init`, then merged: `0002_a_avatar` and `0002_b_locale`.
  writeFileSync(join(dir, "okmodel.config.ts"), config(undefined));
  writeFileSync(join(dir, "schema.ts"), users(""));
  expect(okm(dir, ["generate", "init"], ENV).code).toBe(0);
  writeFileSync(join(dir, "schema.ts"), users(", avatar: t.text().nullable()"));
  expect(okm(dir, ["generate", "a_avatar"], ENV).code).toBe(0);
  setAside(dir, "0002_a_avatar", branchA);
  writeFileSync(join(dir, "schema.ts"), users(", locale: t.text().nullable()"));
  expect(okm(dir, ["generate", "b_locale"], ENV).code).toBe(0);
  for (const file of readdirSync(branchA))
    cpSync(join(branchA, file), join(dir, "migrations", file));
  writeFileSync(
    join(dir, "schema.ts"),
    users(", avatar: t.text().nullable(), locale: t.text().nullable()"),
  );
  expect(readdirSync(join(dir, "migrations")).filter((f) => f.startsWith("0002_"))).toHaveLength(4);

  // Accepts every connection and never writes a byte.
  server = createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  hangUrl = `postgres://okm:okm@127.0.0.1:${String(address.port)}/okm`;
}, 60_000);

afterAll(async () => {
  for (const path of scratch) rmSync(path, { recursive: true, force: true });
  // `close` waits for every open socket, and this server never ends one.
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}, 60_000);

function noAdvice(text: string): void {
  expect(text).not.toContain("Delete 0002_");
  expect(text).not.toContain("does not contain what 0002_a_avatar changed");
}

test("no configured target: refused as OKM1845 with its own exit code and no delete advice", async () => {
  writeFileSync(join(project, "okmodel.config.ts"), config(undefined));
  const ran = await okmWithin(project, ["migrate", "check"], ENV, HANG_LIMIT_MS);
  expect(ran.timedOut).toBe(false);
  expect(ran.stderr).toContain("OKM1845");
  expect(ran.code).toBe(exitCodeForCode("OKM1845"));
  noAdvice(`${ran.stdout}\n${ran.stderr}`);
}, 60_000);

test("an unreachable target is refused as unavailable at once, with no delete advice", async () => {
  writeFileSync(join(project, "okmodel.config.ts"), config("postgres://okm:okm@127.0.0.1:1/okm"));
  const ran = await okmWithin(project, ["migrate", "check"], ENV, HANG_LIMIT_MS);
  expect(ran.timedOut).toBe(false);
  expect(ran.code).toBe(5);
  expect(ran.stderr).toContain("I could not reach the target");
  noAdvice(`${ran.stdout}\n${ran.stderr}`);
}, 60_000);

test("a target that accepts the connection and never answers ends inside the connect bound", async () => {
  writeFileSync(join(project, "okmodel.config.ts"), config(hangUrl));
  const before = accepted;
  const ran = await okmWithin(project, ["migrate", "check"], ENV, HANG_LIMIT_MS);
  expect(accepted, "the child did connect").toBeGreaterThan(before);
  expect(ran.timedOut, `still running after ${String(HANG_LIMIT_MS)} ms`).toBe(false);
  expect(ran.code).toBe(5);
  expect(ran.stderr).toContain("I could not reach the target");
  noAdvice(`${ran.stdout}\n${ran.stderr}`);
}, 60_000);
