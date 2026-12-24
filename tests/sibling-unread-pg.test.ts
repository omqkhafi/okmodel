/**
 * Sibling migration files when a configured target cannot be read.
 *
 * The file that ran on a target is the one to keep. A target that does not
 * connect may have run either file, so the refusal names it and does not
 * advise deleting a file on the strength of name order alone.
 */

import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer, type Socket } from "node:net";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { readSiblingRuns } from "../src/tooling/migrate/sibling-runs.js";
import { exitCodeForCode } from "../src/tooling/cli/outcome.js";
// `okmWithin` starts real processes: a hung run has to be killed.
import { okmWithin } from "./cli-output-harness.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };
/** Nothing listens on port 1: the connection is refused at once. */
const UNREACHABLE = "postgres://okm:okm@127.0.0.1:1/okm";

function users(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("users", { id: t.integer().primaryKey(), name: t.text()${extra} })] });\n`;
}

function config(targets: Record<string, string>, extra = ""): string {
  return `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations"${extra}, targets: ${JSON.stringify(targets)} });\n`;
}

function setAside(dir: string, prefix: string, to: string): void {
  for (const file of readdirSync(join(dir, "migrations"))) {
    if (!file.startsWith(prefix)) continue;
    cpSync(join(dir, "migrations", file), join(to, file));
    rmSync(join(dir, "migrations", file));
  }
}

function bring(dir: string, from: string): void {
  for (const file of readdirSync(from)) cpSync(join(from, file), join(dir, "migrations", file));
}

type Setup = {
  readonly dir: string;
  readonly cleanup: () => Promise<void>;
};

/**
 * Two merged branches, `0002_a_avatar` and `0002_b_locale`.
 *
 * `ran` says which target ran which file. The `production` URL is then
 * replaced with `unreadable`, so that target cannot be read. By default nothing
 * listens on it.
 */
async function merged(
  ran: { staging: "a" | "b" | undefined },
  unreadable: string = UNREACHABLE,
): Promise<Setup> {
  const staging = await createIsolatedDatabase();
  const production = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-unread-"));
  const branchA = mkdtempSync(join(tmpdir(), "okm-unread-a-"));
  const branchB = mkdtempSync(join(tmpdir(), "okm-unread-b-"));
  const targets = { staging: staging.url, production: production.url };
  const apply = async (target: string) =>
    await okm(dir, ["migrate", "apply", "--target", target], ENV);
  writeFileSync(join(dir, "okmodel.config.ts"), config(targets));
  writeFileSync(join(dir, "schema.ts"), users(""));
  expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
  expect((await apply("staging")).code).toBe(0);
  expect((await apply("production")).code).toBe(0);
  writeFileSync(join(dir, "schema.ts"), users(", avatar: t.text().nullable()"));
  expect((await okm(dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
  setAside(dir, "0002_a_avatar", branchA);
  writeFileSync(join(dir, "schema.ts"), users(", locale: t.text().nullable()"));
  expect((await okm(dir, ["generate", "b_locale"], ENV)).code).toBe(0);
  setAside(dir, "0002_b_locale", branchB);
  // Production ran the later file. Staging ran the earlier one, or neither.
  bring(dir, branchB);
  expect((await apply("production")).code).toBe(0);
  setAside(dir, "0002_b_locale", branchB);
  if (ran.staging === "a") {
    bring(dir, branchA);
    expect((await apply("staging")).code).toBe(0);
    setAside(dir, "0002_a_avatar", branchA);
  }
  bring(dir, branchA);
  bring(dir, branchB);
  writeFileSync(
    join(dir, "schema.ts"),
    users(", avatar: t.text().nullable(), locale: t.text().nullable()"),
  );
  // Production is now out of reach.
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    config({ staging: staging.url, production: unreadable }),
  );
  return {
    dir,
    cleanup: async () => {
      for (const path of [dir, branchA, branchB]) rmSync(path, { recursive: true, force: true });
      await staging.close();
      await production.close();
    },
  };
}

postgresTest(
  gate,
  "an unreachable target that ran the later sibling gets no delete advice, in every caller",
  async () => {
    const setup = await merged({ staging: undefined });
    try {
      const runs: [string, string[]][] = [
        ["apply", ["migrate", "apply", "--target", "staging"]],
        ["generate", ["generate", "fix"]],
        ["doctor", ["doctor"]],
        ["check", ["migrate", "verify", "--target", "staging"]],
      ];
      for (const [caller, args] of runs) {
        const result = await okm(setup.dir, args, ENV);
        const text = `${result.stdout}\n${result.stderr}`;
        expect(text, caller).toContain("OKM1548");
        expect(text, caller).toContain("Not read: production");
        expect(text, caller).toContain("not confirmed");
        expect(text, caller).toContain("Do not delete either file yet");
        expect(text, caller).not.toContain("Delete 0002_");
        expect(text, caller).not.toContain("does not contain what 0002_a_avatar changed");
      }
    } finally {
      await setup.cleanup();
    }
  },
  60_000,
);

/** Accepts every connection and never writes a byte. */
async function silentServer(): Promise<{
  url: string;
  accepted: () => number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `postgres://okm:okm@127.0.0.1:${String(address.port)}/okm`,
    accepted: () => sockets.size,
    close: async () => {
      // `close` waits for every open socket, and this server never ends one.
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

postgresTest(
  gate,
  "a target that accepts the connection and never answers is not read, inside the connect bound",
  async () => {
    const silent = await silentServer();
    const setup = await merged({ staging: undefined }, silent.url);
    try {
      const refusal = exitCodeForCode("OKM1547");
      const runs: [string, string[], number][] = [
        ["generate", ["generate", "fix"], refusal],
        ["check", ["migrate", "verify", "--target", "staging"], refusal],
        // doctor reports the finding and exits 0, as it does for every finding.
        ["doctor", ["doctor"], 0],
      ];
      for (const [caller, args, code] of runs) {
        // The optional sibling read waits 3 s to connect. 20 s is a hang.
        const result = await okmWithin(setup.dir, args, ENV, 20_000);
        const text = `${result.stdout}\n${result.stderr}`;
        expect(result.timedOut, `${caller} still running at 20 s`).toBe(false);
        expect(result.code, caller).toBe(code);
        expect(text, caller).toContain("OKM1548");
        expect(text, caller).toContain("Not read: production");
        expect(text, caller).toContain("not confirmed");
        expect(text, caller).toContain("Do not delete either file yet");
        expect(text, caller).not.toContain("Delete 0002_");
      }
      expect(silent.accepted(), "the sibling read did connect").toBeGreaterThan(0);
    } finally {
      await setup.cleanup();
      await silent.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "an unreachable target is listed, and the keeper an answering target established stays",
  async () => {
    const setup = await merged({ staging: "a" });
    try {
      for (const args of [["generate", "fix"], ["doctor"]]) {
        const result = await okm(setup.dir, args, ENV);
        const text = `${result.stdout}\n${result.stderr}`;
        expect(text).toContain("0002_a_avatar already ran on target staging");
        expect(text).toContain("Not read: production");
        expect(text).toContain("Delete 0002_b_locale.sql and 0002_b_locale.catalog.json");
      }
      const applied = await okm(setup.dir, ["migrate", "apply", "--target", "staging"], ENV);
      expect(applied.stderr).toContain("0002_a_avatar already ran on target staging");
      expect(applied.stderr).toContain("Not read: production");
    } finally {
      await setup.cleanup();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a target with no history table answers, and a namespaced config reads the table apply writes",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-unread-ns-"));
    try {
      const body = config({ default: database.url }, ', namespace: "app_ns"');
      writeFileSync(join(dir, "okmodel.config.ts"), body);
      writeFileSync(join(dir, "schema.ts"), users(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      const loaded = (await import(join(dir, "okmodel.config.ts"))).default;
      // Nothing applied yet: no history table, so the target answers with nothing run.
      const before = await readSiblingRuns(loaded);
      expect(before.unread).toEqual([]);
      expect([...(before.ran.get("default") ?? ["x"])]).toEqual([]);

      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      const sql = openPostgres(database.url);
      try {
        const where = await sql.unsafe<{ schema: string }[]>(
          "select table_schema as schema from information_schema.tables where table_name = 'okm_history'",
        );
        expect(where.map((row) => row.schema)).toEqual(["app_ns"]);
      } finally {
        await sql.end({ timeout: 5 });
      }
      const after = await readSiblingRuns(loaded);
      expect(after.unread).toEqual([]);
      expect([...(after.ran.get("default") ?? [])]).toEqual(["0001_init"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
