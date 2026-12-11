/**
 * A socket that closes before startup finished is `unavailable` and retryable on every driver.
 *
 * Bun.sql said `driver`, not retryable (`ERR_POSTGRES_CONNECTION_FAILED`, "Connection closed
 * before the connection was established"). postgres.js and node-postgres already said
 * `unavailable`. A close after the statement was sent stays OKM1402 (`_CLOSED`). No database:
 * a local TCP server accepts and closes, and a reserved `.invalid` name never resolves.
 */

import { createServer, type AddressInfo, type Server } from "node:net";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { DriverError } from "../src/adapters/error.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";

const notes = table("closed_notes", { id: t.text().primaryKey() });
const app = schema({ casing: "snake", tables: [notes] });

type Db = { readonly connected: Promise<unknown>; close(): Promise<void> };

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (url: string) => Db;
}[] = [
  {
    name: "postgres.js",
    open: (url) => connectPostgresjs(url, { schema: app, max: 1 }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: (url) => connectPg(url, { schema: app, max: 1 }) as unknown as Db,
  },
  { name: "bun.sql", open: (url) => connectBun(url, { schema: app, max: 1 }) as unknown as Db },
];

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

async function failureOf(db: Db): Promise<OkmError> {
  try {
    await db.connected;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  } finally {
    await db.close().catch(() => undefined);
  }
  throw new Error("expected connected to reject");
}

for (const driver of DRIVERS) {
  test(`${driver.name}: a server that accepts and closes is unavailable and retryable`, async () => {
    const error = await failureOf(driver.open(`postgres://u:p@127.0.0.1:${port}/db`));
    expect(error.kind).toBe("unavailable");
    expect(error.retryable).toBe(true);
  }, 30_000);

  test(`${driver.name}: a name that does not resolve is unavailable and retryable`, async () => {
    const error = await failureOf(driver.open("postgres://u:p@no-such-host.invalid:5432/db"));
    expect(error.kind).toBe("unavailable");
    expect(error.retryable).toBe(true);
  }, 30_000);
}

/** What a driver error looks like once the adapter has wrapped it. */
function wrapped(code: string, message: string): DriverError {
  return new DriverError(message, { cause: Object.assign(new Error(message), { code }) });
}

function sent(error: DriverError): DriverError {
  Reflect.set(error, "okmSent", true);
  return error;
}

test("Bun.sql closed before the connection was established: a read is unavailable", () => {
  const error = mapPostgresError(
    wrapped(
      "ERR_POSTGRES_CONNECTION_FAILED",
      "Connection closed before the connection was established",
    ),
  );
  expect(error.kind).toBe("unavailable");
  expect(error.retryable).toBe(true);
});

test("Bun.sql closed before the connection was established: a write was never sent, so not OKM1402", () => {
  const error = mapPostgresError(
    sent(
      wrapped(
        "ERR_POSTGRES_CONNECTION_FAILED",
        "Connection closed before the connection was established",
      ),
    ),
  );
  expect(error.code).not.toBe("OKM1402");
  expect(error.kind).toBe("unavailable");
  expect(error.retryable).toBe(true);
});

test("Bun.sql closed after a write was sent stays OKM1402", () => {
  const error = mapPostgresError(
    sent(wrapped("ERR_POSTGRES_CONNECTION_CLOSED", "Connection closed")),
  );
  expect(error.code).toBe("OKM1402");
  expect(error.kind).toBe("outcome_unknown");
  expect(error.retryable).toBe(false);
});
