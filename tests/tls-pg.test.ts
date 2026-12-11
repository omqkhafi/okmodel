/**
 * `ssl` and the connection URL on the local TLS servers.
 *
 * One server presents a certificate for localhost and 127.0.0.1. Another
 * presents a certificate for a different name. A SCRAM user, a cleartext user,
 * and a cert user share the first server. Postgres 17. The other majors run
 * in CI when this file is on a shard; this lab is the local proof.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { Ssl, connect as connectPg, open as openPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { listen } from "../src/runtime/pg/listen.js";
import { topology } from "../src/runtime/pg/topology.js";
import { startTlsLab, TLS_GOOD_PORT, TLS_WRONG_PORT } from "./helpers/tls-lab.js";

const notes = table("notes", { id: t.integer().primaryKey() });
const app = schema({ tables: [notes] });
const good = `postgres://scram:scram@127.0.0.1:${String(TLS_GOOD_PORT)}/okm`;
const wrong = `postgres://scram:scram@127.0.0.1:${String(TLS_WRONG_PORT)}/okm`;
const clear = `postgres://clear:clear@127.0.0.1:${String(TLS_GOOD_PORT)}/okm`;
const certUser = `postgres://okmcert@127.0.0.1:${String(TLS_GOOD_PORT)}/okm`;
const drivers = [
  { name: "pg", connect: connectPg },
  { name: "postgres", connect: connectPostgres },
  { name: "bun", connect: connectBun },
] as const;

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const requireDocker = process.env.REQUIRE_DOCKER;
if (!(await portOpen(TLS_GOOD_PORT)) || !(await portOpen(TLS_WRONG_PORT))) {
  if (!startTlsLab()) {
    throw new Error(
      requireDocker === "1"
        ? "REQUIRE_DOCKER=1 and the TLS lab did not start."
        : "The TLS lab did not start.",
    );
  }
}

const lab = new URL("../.cache/tls-lab/", import.meta.url);
const ca = readFileSync(new URL("ca.crt", lab), "utf8");
const clientCert = readFileSync(new URL("client.crt", lab), "utf8");
const clientKey = readFileSync(new URL("client.key", lab));
const clientKeyText = readFileSync(new URL("client.key", lab), "utf8");
const encryptedKey = readFileSync(new URL("client.enc.key", lab), "utf8");

async function sslOf(application: string): Promise<boolean | undefined> {
  const postgres = (await import("postgres")).default;
  const sql = postgres(`postgres://okm:okm@127.0.0.1:${String(TLS_GOOD_PORT)}/okm`, {
    ssl: "require",
    max: 1,
  });
  try {
    const rows = await sql<{ ssl: boolean }[]>`
      select s.ssl
      from pg_stat_activity a
      join pg_stat_ssl s on s.pid = a.pid
      where a.application_name = ${application}
      limit 1
    `;
    return rows[0]?.ssl;
  } finally {
    await sql.end();
  }
}

for (const driver of drivers) {
  const connect = driver.connect as (
    url: string,
    options: object,
  ) => { readonly connected: Promise<void>; close(): Promise<void> };

  test(`${driver.name}: Ssl.require encrypts, and it wins over sslmode=disable`, async () => {
    const db = connect(`${good}?sslmode=disable`, { schema: app, ssl: Ssl.require, max: 1 });
    try {
      await db.connected;
      expect(await sslOf("okmodel")).toBe(true);
    } finally {
      await db.close();
    }
  });

  test(`${driver.name}: verifyCa accepts the wrong name and verifyFull refuses it`, async () => {
    const passed = connect(wrong, {
      schema: app,
      ssl: { mode: Ssl.verifyCa, ca },
      max: 1,
    });
    try {
      await passed.connected;
    } finally {
      await passed.close();
    }
    const failed = connect(wrong, {
      schema: app,
      ssl: { mode: Ssl.verifyFull, ca },
      max: 1,
    });
    try {
      let message = "";
      try {
        await Promise.resolve(failed.connected);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toBe("");
    } finally {
      await failed.close();
    }
  });

  test(`${driver.name}: listen uses the same ssl`, async () => {
    const db = connect(good, { schema: app, ssl: Ssl.require, max: 1 });
    try {
      await db.connected;
      // The handler runs at start, before the listen socket exists. `run()` waits for that socket.
      const subscription = listen(db, "okm_tls", () => undefined);
      try {
        await subscription.run();
        expect(subscription.state).toBe("push");
        expect(await sslOf("okm-listen")).toBe(true);
      } finally {
        await subscription.stop();
      }
    } finally {
      await db.close();
    }
  });
}

test("postgres.js and Bun.sql refuse a cleartext user when channel_binding=require", async () => {
  for (const connect of [connectPostgres, connectBun]) {
    const db = connect(`${clear}?channel_binding=require`, {
      schema: app,
      ssl: Ssl.require,
      max: 1,
    });
    try {
      let message = "";
      try {
        await Promise.resolve(db.connected);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/channel/i);
    } finally {
      await db.close();
    }
  }
});

test("node-postgres refuses channel_binding require and prefer", async () => {
  for (const binding of ["require", "prefer"]) {
    const db = connectPg(`${good}?channel_binding=${binding}`, {
      schema: app,
      ssl: Ssl.require,
    });
    try {
      let refused: unknown;
      try {
        await db.connected;
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(OkmError);
    } finally {
      await db.close();
    }
  }
});

test("a client certificate is sent as text, bytes, and an encrypted key", async () => {
  for (const ssl of [
    { mode: Ssl.require, cert: clientCert, key: clientKeyText },
    { mode: Ssl.require, cert: clientCert, key: clientKey },
    { mode: Ssl.require, cert: clientCert, key: encryptedKey, passphrase: "secret" },
  ]) {
    const db = connectPostgres(certUser, { schema: app, ssl, max: 1 });
    try {
      await db.connected;
    } finally {
      await db.close();
    }
  }
});

test("a replica's ssl wins over connect's ssl", async () => {
  const db = await connectPostgres(
    topology({
      primary: good,
      replicas: [{ url: wrong, ssl: { mode: Ssl.verifyCa, ca } }],
    }),
    { schema: app, ssl: Ssl.require, max: 1 },
  );
  try {
    await db.connected;
  } finally {
    await db.close();
  }
});

test("ssl on a pool is refused, and a pool from another driver is refused", async () => {
  const pool = openPg({ url: good, ssl: Ssl.require, max: 1 });
  try {
    expect(() => connectPg(pool, { schema: app, ssl: Ssl.require })).toThrow(/ssl belongs to open/);
    expect(() => connectPostgres(pool, { schema: app })).toThrow(/plain object/);
  } finally {
    await pool.close();
  }
});

const neonUrl = process.env.NEON_URL;
test.skipIf(neonUrl === undefined)("Neon accepts sslmode=require and refuses ssl", async () => {
  const { connect: connectNeon, Neon } = await import("../src/runtime/pg/neon.js");
  const url = neonUrl ?? "";
  const withMode = url.includes("?") ? `${url}&sslmode=require` : `${url}?sslmode=require`;
  const db = await connectNeon(withMode, { schema: app, transport: Neon.ws });
  try {
    await db.connected;
  } finally {
    await db.close();
  }
  expect(() => connectNeon(url, { schema: app, ssl: Ssl.require } as never)).toThrow(/ssl/);
});
