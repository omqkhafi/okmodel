/**
 * The closed connection-URL list and the `ssl` object, without a database.
 *
 * Every refusal is OKM1120 and names the fix. A URL with no query stays the
 * string the caller passed.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { Ssl, sslFor } from "../src/runtime/connect-options.js";
import { prepareConnection, rewriteDriverUrl } from "../src/runtime/connection-url.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";

const URL_ = "postgres://okm:okm@127.0.0.1:5432/okm";

function refused(
  url: string,
  includes: string,
  driver: "pg" | "postgres" | "bun" | "neon-http" | "neon-ws" = "postgres",
): OkmError {
  try {
    prepareConnection(url, driver, undefined, undefined);
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    const okm = error as OkmError;
    expect(okm.code).toBe("OKM1120");
    expect(`${okm.message} ${okm.fix?.summary ?? ""}`).toContain(includes);
    return okm;
  }
  throw new Error(`expected a refusal for ${url}`);
}

test("a URL with no query is unchanged and does not load a mode", () => {
  const prepared = prepareConnection(URL_, "pg", undefined, undefined);
  expect(prepared.wire).toBe(URL_);
  expect(prepared.ssl).toBeUndefined();
});

test("ssl wins over sslmode, and the parameter leaves the URL the driver opens", () => {
  const prepared = prepareConnection(`${URL_}?sslmode=verify-full`, "pg", Ssl.require, undefined);
  expect(prepared.ssl).toEqual({ rejectUnauthorized: false });
  expect(prepared.wire).toBe(URL_);
  expect(prepared.url).toContain("sslmode=verify-full");
});

test("sslmode maps to the Ssl constants", () => {
  expect(prepareConnection(`${URL_}?sslmode=disable`, "postgres", undefined, undefined).ssl).toBe(
    "disable",
  );
  expect(prepareConnection(`${URL_}?sslmode=require`, "postgres", undefined, undefined).ssl).toBe(
    "require",
  );
  expect(prepareConnection(`${URL_}?sslmode=verify-full`, "bun", undefined, undefined).ssl).toBe(
    "verify-full",
  );
  const ca = prepareConnection(`${URL_}?sslmode=verify-ca`, "pg", undefined, undefined).ssl;
  expect(ca).toEqual({ rejectUnauthorized: true, checkServerIdentity: expect.any(Function) });
});

test("allow, prefer, no-verify, and an unknown sslmode are refused", () => {
  for (const mode of ["allow", "prefer", "no-verify", "magic"]) {
    refused(`${URL_}?sslmode=${mode}`, "disable, require, verify-ca, or verify-full");
  }
});

test("sslrootcert=system is verify-full, and a path is refused", () => {
  const prepared = prepareConnection(
    `${URL_}?sslrootcert=system`,
    "postgres",
    undefined,
    undefined,
  );
  expect(prepared.ssl).toBe("verify-full");
  refused(`${URL_}?sslrootcert=/tmp/ca.pem`, "ssl: { mode, ca }");
  refused(`${URL_}?sslmode=require&sslrootcert=system`, "verify-full");
});

test("certificate URL parameters are refused", () => {
  refused(`${URL_}?sslcert=/tmp/c.pem`, "cert, key, passphrase");
  refused(`${URL_}?sslkey=/tmp/k.pem`, "cert, key, passphrase");
  refused(`${URL_}?sslpassword=secret`, "passphrase");
});

test("channel_binding=require is refused on node-postgres and kept on postgres.js", () => {
  refused(`${URL_}?channel_binding=require`, "sslmode=verify-full", "pg");
  refused(`${URL_}?channel_binding=prefer`, "SCRAM-SHA-256-PLUS", "pg");
  const prepared = prepareConnection(
    `${URL_}?channel_binding=require`,
    "postgres",
    undefined,
    undefined,
  );
  expect(prepared.channelBinding).toBe("require");
  expect(prepared.wire).toBe(URL_);
});

test("known URL keys name their fix, and an unknown key lists the accepted set", () => {
  refused(`${URL_}?connect_timeout=5`, "timeouts.acquire");
  refused(`${URL_}?target_session_attrs=read-write`, "replicas");
  refused(`${URL_}?schema=app`, "schema option");
  refused(`${URL_}?require_auth=scram-sha-256`, "not supported");
  refused(`${URL_}?sslnegotiation=direct`, "not supported");
  refused(`${URL_}?uselibpqcompat=true`, "one meaning");
  refused(`${URL_}?sslMode=require`, "sslmode");
  refused(`${URL_}?channelBinding=require`, "channel_binding");
  refused(`${URL_}?application_name_typo=ok`, "Accepted URL parameters");
  refused(`${URL_}?TimeZone=UTC`, "Accepted URL parameters");
});

test("application_name and options stay on the URL", () => {
  const prepared = prepareConnection(
    `${URL_}?application_name=ok&options=-cstatement_timeout=1s`,
    "pg",
    undefined,
    undefined,
  );
  expect(prepared.wire).toContain("application_name=ok");
  expect(prepared.wire).toContain("options=");
});

test("a host list and a keyword string are refused, and a socket host stays", () => {
  refused("postgres://okm@127.0.0.1,10.0.0.2:5432/okm", "replicas");
  refused("host=a,b port=5432", "replicas");
  const socket = prepareConnection(`${URL_}?host=/tmp`, "pg", undefined, undefined);
  expect(socket.wire).toContain("host=");
});

test("pgbouncer is removed from the wire URL and kept on the original", () => {
  const prepared = prepareConnection(`${URL_}?pgbouncer=true`, "pg", undefined, undefined);
  expect(prepared.url).toContain("pgbouncer=true");
  expect(prepared.wire).toBe(URL_);
  expect(rewriteDriverUrl(`${URL_}?pgbouncer=true&sslmode=require`)).toContain("sslmode=require");
  expect(rewriteDriverUrl(`${URL_}?pgbouncer=true&sslmode=require`)).not.toContain("pgbouncer");
});

test("an ssl object is checked, and material is copied onto the native value", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----";
  const key = "-----BEGIN PRIVATE KEY-----\nYQ==\n-----END PRIVATE KEY-----";
  try {
    prepareConnection(URL_, "pg", { mode: Ssl.require, ca: pem } as never, undefined);
    throw new Error("ca with require should be refused");
  } catch (error) {
    expect((error as OkmError).code).toBe("OKM1120");
  }
  try {
    prepareConnection(URL_, "pg", { mode: Ssl.require, cert: pem } as never, undefined);
    throw new Error("cert without key should be refused");
  } catch (error) {
    expect((error as OkmError).message).toContain("pair");
  }
  try {
    prepareConnection(URL_, "pg", "require" as never, undefined);
    throw new Error("a string should be refused");
  } catch (error) {
    expect((error as OkmError).code).toBe("OKM1120");
  }
  const prepared = prepareConnection(
    URL_,
    "pg",
    { mode: Ssl.verifyFull, ca: pem, cert: pem, key, passphrase: "secret" },
    undefined,
  );
  expect(prepared.ssl).toMatchObject({
    ca: pem,
    cert: pem,
    key,
    passphrase: "secret",
    rejectUnauthorized: true,
  });
});

test("Neon accepts require and refuses disable, a CA, and ssl", () => {
  const accepted = prepareConnection(`${URL_}?sslmode=require`, "neon-ws", undefined, undefined);
  expect(accepted.ssl).toBeUndefined();
  expect(accepted.wire).toBe(URL_);
  try {
    prepareConnection(`${URL_}?sslmode=disable`, "neon-http", undefined, undefined);
    throw new Error("disable should be refused");
  } catch (error) {
    expect((error as OkmError).message).toContain("disable");
  }
  try {
    prepareConnection(`${URL_}?application_name=ok`, "neon-http", undefined, undefined);
    throw new Error("application_name on HTTP should be refused");
  } catch (error) {
    expect((error as OkmError).message).toContain("Neon.http");
  }
  const ws = prepareConnection(`${URL_}?application_name=ok`, "neon-ws", undefined, undefined);
  expect(ws.wire).toContain("application_name=ok");
  try {
    prepareConnection(URL_, "neon-ws", Ssl.require, undefined);
    throw new Error("ssl on Neon should be refused");
  } catch (error) {
    expect((error as OkmError).message).toContain("Neon does not take ssl");
  }
});

test("a constant Ssl maps without reading a URL that has no query", () => {
  expect(sslFor("postgres", Ssl.require)).toBe("require");
  expect(sslFor("pg", Ssl.require)).toEqual({ rejectUnauthorized: false });
  expect(sslFor("bun", Ssl.disable)).toBe("disable");
});

const notes = table("notes", { id: t.integer().primaryKey() });
const app = schema({ tables: [notes] });

test("node-postgres rejects connected for channel_binding and close settles", async () => {
  const db = connectPg(`${URL_}?channel_binding=require`, { schema: app });
  let refused: unknown;
  try {
    await db.connected;
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(OkmError);
  await db.close();
});
