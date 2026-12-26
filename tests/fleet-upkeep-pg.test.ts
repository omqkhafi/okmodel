/**
 * Fleet apply on a target with no pending migration.
 *
 * It skipped such a target, so a changed signing key list never reached it, and neither did a new
 * required row or the grant on `okm_meta`. A target with none of those to write is still skipped,
 * with the statements of the status read and no other.
 */

import { connect as connectTcp, createServer, type Socket } from "node:net";

import { expect } from "bun:test";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";
import { kids, NEW, OLD, program, signedWith } from "./signed-project.js";

const gate = await loadPostgresGate();
const PASSWORD = "fleetupkeep";
const NAMES = ["a00", "a01"] as const;

const fleetOf = (urls: readonly string[]): string =>
  `fleet: { targets: ${JSON.stringify(Object.fromEntries(urls.map((url, index) => [NAMES[index], { url }])))} }`;

/** Two empty databases, and a migration role and app role when `body` wants them. */
async function withTargets(
  body: (context: {
    readonly urls: readonly string[];
    readonly admins: readonly ((text: string) => Promise<Record<string, unknown>[]>)[];
    readonly migration: string;
    readonly app: string;
  }) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const migration = `fleet_mig_${suffix}`;
  const app = `fleet_app_${suffix}`;
  const databases = [await createIsolatedDatabase(), await createIsolatedDatabase()];
  const clients = databases.map((database) => openPostgres(database.url));
  const cluster = openPostgres();
  try {
    await cluster.unsafe(`create role ${quoteIdent(migration)} nologin`);
    await cluster.unsafe(
      `create role ${quoteIdent(app)} login password '${PASSWORD}' nosuperuser nobypassrls`,
    );
    for (const client of clients) {
      await client.unsafe(`alter schema public owner to ${quoteIdent(migration)}`);
    }
    await body({
      urls: databases.map((database) => database.url),
      admins: clients.map((client) => async (text: string) => [...(await client.unsafe(text))]),
      migration,
      app,
    });
  } finally {
    for (const client of clients) await client.end({ timeout: 5 });
    for (const database of databases) await database.close();
    for (const role of [app, migration]) {
      await cluster.unsafe(`drop role if exists ${quoteIdent(role)}`);
    }
    await cluster.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "fleet apply writes a changed key list on targets that are up to date",
  async () => {
    await withTargets(async ({ urls, admins, migration, app }) => {
      const as = (url: string): string => {
        const next = new URL(url);
        next.username = app;
        next.password = PASSWORD;
        return next.href;
      };
      const stored = async (): Promise<string[][]> =>
        Promise.all(
          admins.map(async (rows) =>
            (await rows("select kid from okm_session_keys"))
              .map((row) => String(row.kid))
              .toSorted((a, b) => a.localeCompare(b)),
          ),
        );
      await withLoopProject(
        urls[0] ?? "",
        program([OLD]),
        async (project) => {
          const run = async (...argv: string[]): Promise<string> => {
            const ran = await project.run(...argv);
            expect(ran.status, ran.out).toBe(0);
            return ran.out;
          };
          await run("generate", "init");
          await run("migrate", "apply", "--fleet");
          for (const [index, rows] of admins.entries()) {
            // A row, so a read calls the policy and with it the signature check.
            await signedWith(as(urls[index] ?? ""), OLD, async (scoped) => {
              await scoped.notes.insert({ id: 1, body: "hello" });
            });
            // Records who writes a key.
            await rows("create table writers (name text)");
            await rows(`grant insert on writers to public`);
            await rows(
              "create function note_writer() returns trigger language plpgsql as $$ begin insert into public.writers values (current_user); return null; end $$",
            );
            await rows(
              "create trigger writers after insert or update on okm_session_keys for each statement execute function note_writer()",
            );
          }

          project.write(program([NEW, OLD]));
          for (const command of ["status", "plan"]) {
            expect(await run("migrate", command, "--fleet")).toContain(
              "apply writes the signing keys: a00, a01",
            );
          }
          expect(await stored()).toEqual([kids([OLD]), kids([OLD])]);

          const applied = await run("migrate", "apply", "--fleet");
          expect(applied).toContain("a00  current, wrote signing keys");
          expect(applied).toContain("wrote signing keys: a00, a01");
          expect(await stored()).toEqual([kids([NEW, OLD]), kids([NEW, OLD])]);
          for (const [index, rows] of admins.entries()) {
            expect(await rows("select distinct name from writers")).toEqual([{ name: migration }]);
            await signedWith(as(urls[index] ?? ""), NEW, async (scoped) => {
              expect(await scoped.notes.count()).toBe(1);
            });
          }
        },
        `${fleetOf(urls)}, roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`,
      );
    });
  },
  180_000,
);

const KINDS = `import { schema, table, t } from "okmodel/pg";

const kinds = table(
  "kinds",
  { code: t.text().primaryKey() },
  { requiredRows: { key: "code", rows: [{ code: "open" }] } },
);
export default schema({ tables: [kinds] });
`;

postgresTest(
  gate,
  "fleet apply writes a missing required row and the grant on okm_meta on an up-to-date target",
  async () => {
    await withTargets(async ({ urls, admins, migration, app }) => {
      await withLoopProject(
        urls[0] ?? "",
        KINDS,
        async (project) => {
          const run = async (...argv: string[]): Promise<void> => {
            const ran = await project.run(...argv);
            expect(ran.status, ran.out).toBe(0);
          };
          await run("generate", "init");
          await run("migrate", "apply", "--fleet");
          for (const rows of admins) {
            await rows("delete from kinds");
            await rows(`revoke select on okm_meta from ${quoteIdent(app)}`);
          }
          await run("migrate", "apply", "--fleet");
          for (const rows of admins) {
            expect(await rows("select code from kinds")).toEqual([{ code: "open" }]);
            expect(
              await rows(`select has_table_privilege('${app}', 'okm_meta', 'select') as reads`),
            ).toEqual([{ reads: true }]);
          }
        },
        `${fleetOf(urls)}, roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`,
      );
    });
  },
  180_000,
);

/** The SQL a client sends through `url`, one entry per query or parse message. */
async function recorded(url: string): Promise<{
  readonly url: string;
  readonly sent: string[];
  connections(): number;
  close(): Promise<void>;
}> {
  const server = new URL(url);
  const sent: string[] = [];
  const sockets: Socket[] = [];
  let connections = 0;
  const proxy = createServer((client) => {
    connections += 1;
    const upstream = connectTcp(Number(server.port), server.hostname);
    sockets.push(client, upstream);
    let buffer = Buffer.alloc(0);
    // The startup message has a length and no type byte.
    let started = false;
    client.on("data", (chunk: Buffer) => {
      upstream.write(chunk);
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= (started ? 5 : 4)) {
        const head = started ? 1 : 0;
        const size = head + buffer.readInt32BE(head);
        if (buffer.length < size) return;
        const type = started ? String.fromCharCode(buffer[0] ?? 0) : "";
        const body = buffer.subarray(5, size).toString("utf8");
        if (type === "Q") sent.push(body.split("\0")[0] ?? "");
        if (type === "P") sent.push(body.split("\0")[1] ?? "");
        // An SSL request is followed by another message without a type.
        started ||= !(size === 8 && buffer.readInt32BE(4) === 80_877_103);
        buffer = buffer.subarray(size);
      }
    });
    upstream.pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  const next = new URL(url);
  next.hostname = "127.0.0.1";
  next.port = String(typeof address === "object" ? (address?.port ?? 0) : 0);
  return {
    url: next.href,
    sent,
    connections: () => connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
    },
  };
}

postgresTest(
  gate,
  "an unsigned fleet with nothing to write sends only the status read",
  async () => {
    await withTargets(async ({ urls }) => {
      const proxy = await recorded(urls[0] ?? "");
      try {
        await withLoopProject(
          urls[0] ?? "",
          `import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("notes", { id: t.integer().primaryKey() })] });
`,
          async (project) => {
            const run = async (...argv: string[]): Promise<void> => {
              const ran = await project.run(...argv);
              expect(ran.status, ran.out).toBe(0);
            };
            const traffic = async (
              command: string,
            ): Promise<{ sent: string[]; connections: number }> => {
              const from = proxy.sent.length;
              const before = proxy.connections();
              await run("migrate", command, "--fleet");
              return { sent: proxy.sent.slice(from), connections: proxy.connections() - before };
            };
            await run("generate", "init");
            await run("migrate", "apply", "--fleet");
            const status = await traffic("status");
            expect(status.connections).toBe(1);
            expect(status.sent.length).toBeGreaterThan(0);
            expect(await traffic("apply")).toEqual(status);
          },
          fleetOf([proxy.url]),
        );
      } finally {
        await proxy.close();
      }
    });
  },
  180_000,
);
