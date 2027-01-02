/**
 * OkmError, nearest names, the doctor registry, and Postgres mapping.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { acquireTimeout, DriverError, outcomeUnknown, timedOut } from "../src/adapters/error.js";
import { OkmError, safe } from "../src/contracts/index.js";
import { nearestName, throwNamed } from "../src/contracts/internal.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { ERROR_DOCS, errorDoc } from "../src/tooling/errors/registry.js";

const SPEC_CODES = [
  "OKM1012",
  "OKM1020",
  "OKM1021",
  "OKM1022",
  "OKM1023",
  "OKM1024",
  "OKM1026",
  "OKM1027",
  "OKM1040",
  "OKM1052",
  "OKM1060",
  "OKM1101",
  "OKM1102",
  "OKM1104",
  "OKM1105",
  "OKM1111",
  "OKM1120",
  "OKM1121",
  "OKM1122",
  "OKM1123",
  "OKM1124",
  "OKM1125",
  "OKM1126",
  "OKM1127",
  "OKM1128",
  "OKM1129",
  "OKM1130",
  "OKM1131",
  "OKM1190",
  "OKM1200",
  "OKM1203",
  "OKM1210",
  "OKM1401",
  "OKM1402",
  "OKM1403",
  "OKM1510",
  "OKM1511",
  "OKM1512",
  "OKM1513",
  "OKM1514",
  "OKM1515",
  "OKM1516",
  "OKM1517",
  "OKM1518",
  "OKM1519",
  "OKM1520",
  "OKM1521",
  "OKM1522",
  "OKM1523",
  "OKM1524",
  "OKM1525",
  "OKM1526",
  "OKM1527",
  "OKM1528",
  "OKM1529",
  "OKM1530",
  "OKM1531",
  "OKM1532",
  "OKM1533",
  "OKM1534",
  "OKM1535",
  "OKM1536",
  "OKM1537",
  "OKM1538",
  "OKM1539",
  "OKM1540",
  "OKM1541",
  "OKM1542",
  "OKM1543",
  "OKM1544",
  "OKM1545",
  "OKM1546",
  "OKM1547",
  "OKM1548",
  "OKM1549",
  "OKM1550",
  "OKM1551",
  "OKM1552",
  "OKM1553",
  "OKM1554",
  "OKM1555",
  "OKM1556",
  "OKM1557",
  "OKM1558",
  "OKM1559",
  "OKM1560",
  "OKM1601",
  "OKM1602",
  "OKM1603",
  "OKM1605",
  "OKM1701",
  "OKM1702",
  "OKM1703",
  "OKM1704",
  "OKM1705",
  "OKM1706",
  "OKM1707",
  "OKM1708",
  "OKM1709",
  "OKM1710",
  "OKM1711",
  "OKM1712",
  "OKM1713",
  "OKM1714",
  "OKM1924",
  "OKM1938",
  "OKM1925",
  "OKM1927",
  "OKM1930",
  "OKM1929",
  "OKM1931",
  "OKM1932",
  "OKM1933",
  "OKM1934",
  "OKM1935",
  "OKM1937",
  "OKM1943",
  "OKM1944",
  "OKM1945",
  "OKM1946",
  "OKM1947",
  "OKM1951",
  "OKM1952",
  "OKM1953",
  "OKM1954",
  "OKM1955",
  "OKM1956",
  "OKM1957",
  "OKM1940",
  "OKM1928",
  "OKM1926",
  "OKM1923",
  "OKM1801",
  "OKM1802",
  "OKM1803",
  "OKM1804",
  "OKM1805",
  "OKM1806",
  "OKM1807",
  "OKM1808",
  "OKM1810",
  "OKM1811",
  "OKM1812",
  "OKM1813",
  "OKM1814",
  "OKM1820",
  "OKM1821",
  "OKM1822",
  "OKM1823",
  "OKM1824",
  "OKM1825",
  "OKM1826",
  "OKM1827",
  "OKM1830",
  "OKM1840",
  "OKM1841",
  "OKM1842",
  "OKM1843",
  "OKM1844",
  "OKM1845",
  "OKM1846",
  "OKM1847",
  "OKM1848",
  "OKM1849",
  "OKM1850",
  "OKM1851",
  "OKM1852",
  "OKM1853",
  "OKM1854",
  "OKM1855",
  "OKM1856",
  "OKM1857",
  "OKM1858",
  "OKM1859",
  "OKM1860",
  "OKM1862",
  "OKM1863",
  "OKM1864",
  "OKM1865",
  "OKM1866",
  "OKM1867",
  "OKM1881",
  "OKM1882",
  "OKM1883",
  "OKM1884",
  "OKM1885",
  "OKM1886",
  "OKM1887",
  "OKM1888",
  "OKM1890",
  "OKM2004",
  "OKM2005",
  "OKM2007",
  "OKM2008",
  "OKM2011",
  "OKM2012",
  "OKM2101",
  "OKM2102",
  "OKM2103",
  "OKM2104",
  "OKM2105",
  "OKM2106",
  "OKM2107",
  "OKM2108",
  "OKM2110",
  "OKM2111",
  "OKM2112",
  "OKM2113",
  "OKM2114",
  "OKM2115",
  "OKM2116",
  "OKM2117",
  "OKM2118",
  "OKM2119",
  "OKM2120",
  "OKM2123",
  "OKM2125",
  "OKM2126",
  "OKM2127",
  "OKM2128",
  "OKM2129",
  "OKM2130",
  "OKM2132",
  "OKM2133",
  "OKM2134",
  "OKM2135",
  "OKM2136",
  "OKM2137",
  "OKM2213",
  "OKM2121",
  "OKM2122",
  "OKM2124",
  "OKM1891",
  "OKM1892",
  "OKM1893",
  "OKM1894",
  "OKM1895",
  "OKM1896",
  "OKM1897",
  "OKM1898",
  "OKM1910",
  "OKM1911",
  "OKM1912",
  "OKM1913",
  "OKM1915",
  "OKM1914",
  "OKM1920",
  "OKM1921",
  "OKM1922",
  "OKM1899",
  "OKM1900",
  "OKM1901",
  "OKM1902",
  "OKM1903",
  "OKM2200",
  "OKM2201",
  "OKM2202",
  "OKM2203",
  "OKM2204",
  "OKM2205",
  "OKM2206",
  "OKM2208",
  "OKM2207",
  "OKM2131",
  "OKM2209",
  "OKM2210",
  "OKM2211",
  "OKM2212",
  "OKM2300",
] as const;

test("categories, statuses, match, and safe follow spec 14", async () => {
  const unique = new OkmError("unique", "Unique violation on users.email (email_taken)", {
    kind: "unique",
    table: "users",
    columns: ["email"],
    fieldReason: "email_taken",
  });
  expect(unique.category).toBe("conflict");
  expect(unique.summary).toBe(unique.message);
  expect(unique.retryable).toBe(false);
  expect(unique.fields()).toEqual({ email: "email_taken" });
  expect(unique.fields()).toBe(unique.fields());
  expect(unique.toHttp()).toEqual({
    status: 409,
    body: {
      code: "unique",
      reason: unique.summary,
      fields: { email: "email_taken" },
    },
  });
  expect(unique.toHttp({ conflict: 400 }).status).toBe(400);
  expect(unique.log()).toEqual({
    name: "OkmError",
    code: "unique",
    kind: "unique",
    category: "conflict",
    summary: unique.summary,
    retryable: false,
    batchIndex: null,
    fix: unique.fix,
    fields: { email: "email_taken" },
    table: "users",
    columns: ["email"],
  });

  const timed = new OkmError("timeout", "The call timed out", { kind: "timeout" });
  expect(timed.category).toBe("transient");
  expect(timed.retryable).toBe(true);
  expect(timed.toHttp().status).toBe(503);

  const cancelled = new OkmError("cancelled", "The call was cancelled", { kind: "cancelled" });
  expect(cancelled.retryable).toBe(false);

  const unknown = new OkmError("OKM1401", "The commit outcome is unknown");
  expect(unknown.kind).toBe("outcome_unknown");
  expect(unknown.retryable).toBe(false);
  expect(unknown.fix.summary).toContain("idempotency key");
  expect(unknown.toHttp().status).toBe(500);

  const acquire = new OkmError(
    "OKM1846",
    "Timed out waiting for a connection. This pool did not hand one out within timeouts.acquire.",
  );
  expect(acquire.kind).toBe("timeout");
  expect(acquire.retryable).toBe(true);

  const matched = unique.match({
    input: () => "input",
    conflict: (error) => error.fields().email,
    _: (error) => error.toHttp().status,
  });
  expect(matched).toBe("email_taken");
  const fell = timed.match({
    input: () => "input",
    _: (error) => error.kind,
  });
  expect(fell).toBe("timeout");

  const ok = await safe(Promise.resolve(1));
  expect(ok).toEqual({ ok: true, value: 1 });
  const failed = await safe(Promise.reject(unique));
  if (failed.ok) throw new Error("expected a failure");
  expect(failed.error).toBe(unique);
  const plain = await safe(Promise.reject(new Error("Key (email)=(ada@example.com) already")));
  if (plain.ok) throw new Error("expected a failure");
  expect(plain.error.kind).toBe("driver");
  expect(plain.error.message.includes("ada@example.com")).toBe(false);
});

test("OkmError.is narrows kind and table", () => {
  const error = new OkmError("unique", "Unique violation", {
    kind: "unique",
    table: "users",
    columns: ["email"],
  });
  expect(OkmError.is(error, "unique")).toBe(true);
  expect(OkmError.is(error, "unique", "users")).toBe(true);
  expect(OkmError.is(error, "unique", "tasks")).toBe(false);
  expect(OkmError.is(error, "not_null")).toBe(false);
  expect(OkmError.is(new Error("no"), "unique")).toBe(false);
});

test("nearest names hint unknown tables, fields, and options", () => {
  expect(nearestName("dueAt", ["title", "dueAt"])).toBeUndefined();
  expect(nearestName("dueat", ["title", "dueAt"])).toBe("dueAt");
  expect(nearestName("duAt", ["title", "dueAt"])).toBe("dueAt");
  expect(nearestName("zzzz", ["dueAt", "title"])).toBeUndefined();

  const users = table("users", { id: t.id(), email: t.text() });
  const tasks = table("tasks", {
    id: t.id(),
    ownerId: t.text().references("user"),
  });
  expect(() => schema({ tables: [users, tasks] })).toThrow(OkmError);
  try {
    schema({ tables: [users, tasks] });
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) {
      expect(error.code).toBe("OKM1020");
      expect(error.message).toContain("Accepted names:");
      expect(error.message).toContain("Did you mean `users`?");
      expect(error.fix.suggestion).toBe("users");
    }
  }

  let typo!: OkmError;
  try {
    table("tasks", { id: t.id() }, { preset: true } as never);
  } catch (error) {
    typo = error as OkmError;
  }
  expect(typo.code).toBe("OKM1120");
  expect(typo.fix.summary).toContain("Did you mean `presets`?");
  expect(typo.fix.summary).toContain("Accepted options:");

  expect(() =>
    throwNamed("OKM1020", "zzzz", ["users"], "Table zzzz is not in the schema."),
  ).toThrow("Table zzzz is not in the schema.");
});

test("a NOWAIT that meets a held lock says the lock was busy, a lock timeout keeps its name", () => {
  const busy = mapPostgresError(
    new DriverError('could not obtain lock on row in relation "jobs"', { sqlstate: "55P03" }),
  );
  expect(busy.kind).toBe("lock_timeout");
  expect(busy.summary).toBe("The lock was busy.");
  const timeout = mapPostgresError(
    new DriverError("canceling statement due to lock timeout", { sqlstate: "55P03" }),
  );
  expect(timeout.summary).toBe("Lock timeout");
});

test("a deadlock keeps the server DETAIL on a property that JSON and log() leave out", () => {
  const detail = "Process 41 waits for ShareLock on transaction 900; blocked by process 42.";
  const deadlock = mapPostgresError(
    new DriverError("deadlock detected", { sqlstate: "40P01", detail }),
  );
  expect(deadlock.kind).toBe("deadlock");
  expect(deadlock.detail).toBe(detail);
  expect(Object.keys(deadlock)).not.toContain("detail");
  expect(JSON.stringify(deadlock)).not.toContain("Process 41");
});

test("mapPostgresError reads SQLSTATE, constraint names, and batchIndex", () => {
  const unique = mapPostgresError(
    new DriverError("duplicate key value violates unique constraint", {
      sqlstate: "23505",
      constraint: "users_email_taken_key",
      table: "users",
      detail: "Key (email)=(ada@example.com) already exists.",
      batchIndex: 1,
    }),
  );
  expect(unique.kind).toBe("unique");
  expect(unique.summary).toBe("Unique violation on users.email (email_taken)");
  expect(unique.fields()).toEqual({ email: "email_taken" });
  expect(unique.batchIndex).toBe(1);
  expect(unique.values()).toBeUndefined();
  expect(JSON.stringify(unique)).not.toContain("ada@example.com");

  const exclusion = mapPostgresError(
    new DriverError('conflicting key value violates exclusion constraint "spans_one_excl"', {
      sqlstate: "23P01",
      constraint: "spans_one_excl",
      table: "spans",
      detail: "Key (r)=([4,6)) conflicts with existing key (r)=([1,5)).",
    }),
  );
  expect(exclusion.kind).toBe("exclusion");
  expect(exclusion.constraint).toBe("spans_one_excl");
  expect(exclusion.columns).toEqual(["r"]);
  expect(exclusion.message.includes("[4,6)")).toBe(false);
  expect(exclusion.message.includes("[1,5)")).toBe(false);
  expect(JSON.stringify(exclusion.log()).includes("[4,6)")).toBe(false);
  expect(exclusion.values()).toBeUndefined();

  const kept = mapPostgresError(
    new DriverError("duplicate", {
      sqlstate: "23505",
      constraint: "users_email_taken_key",
      table: "users",
      detail: "Key (email)=(ada@example.com) already exists.",
    }),
    { includeValues: true },
  );
  expect(kept.values()).toEqual({ email: "ada@example.com" });
  expect(kept.message.includes("ada@example.com")).toBe(false);
  expect(JSON.stringify(kept.log())).not.toContain("ada@example.com");

  const atCommit = mapPostgresError(
    new DriverError("duplicate", {
      sqlstate: "23505",
      constraint: "users_email_key",
      table: "users",
      detail: "Key (email)=(ada@example.com) already exists.",
      batchIndex: null,
    }),
  );
  expect(atCommit.batchIndex).toBe(null);
  expect(atCommit.fields()).toEqual({ email: "email" });

  expect(mapPostgresError(timedOut()).kind).toBe("timeout");
  expect(mapPostgresError(timedOut()).retryable).toBe(true);
  const lost = mapPostgresError(outcomeUnknown());
  expect(lost.code).toBe("OKM1401");
  expect(lost.kind).toBe("outcome_unknown");
  expect(lost.retryable).toBe(false);
  expect(lost.fix.summary).toContain("idempotency key");
  expect(lost.batchIndex).toBe(null);

  expect(
    mapPostgresError(new DriverError("cancel", { sqlstate: "57014", kind: "cancelled" })).kind,
  ).toBe("cancelled");
  expect(mapPostgresError(new DriverError("timeout", { sqlstate: "57014" })).kind).toBe("timeout");
  expect(mapPostgresError(new DriverError("closed", {})).kind).toBe("driver");
  expect(mapPostgresError(new DriverError("The pool is closed.")).kind).toBe("driver");
  const poolWait = mapPostgresError(new DriverError("timeout exceeded when trying to connect"));
  const acquire = acquireTimeout();
  expect(poolWait.code).toBe(acquire.code);
  expect(poolWait.kind).toBe("timeout");
  expect(poolWait.retryable).toBe(true);
  expect(poolWait.message).toBe(acquire.message);
  const terminatedRaw = new Error("Connection terminated unexpectedly");
  const terminated = mapPostgresError(
    new DriverError(terminatedRaw.message, { cause: terminatedRaw }),
  );
  expect(terminated.kind).toBe("unavailable");
  expect(terminated.retryable).toBe(true);
  expect(terminated.cause).toMatchObject({ message: "Connection terminated unexpectedly" });
  const timedRaw = new Error("Connection terminated due to connection timeout");
  const timedConnect = mapPostgresError(new DriverError(timedRaw.message, { cause: timedRaw }));
  expect(timedConnect.kind).toBe("unavailable");
  expect(timedConnect.retryable).toBe(true);
  expect(timedConnect.cause).toMatchObject({
    message: "Connection terminated due to connection timeout",
  });
  expect(
    mapPostgresError(
      Object.assign(new DriverError("The pool is closed."), { code: "CONNECTION_CLOSED" }),
    ).kind,
  ).toBe("unavailable");
  expect(mapPostgresError(new DriverError("write CONNECT_TIMEOUT 127.0.0.1:1")).kind).toBe(
    "driver",
  );
  expect(
    mapPostgresError(
      new DriverError("write CONNECT_TIMEOUT 127.0.0.1:1", {
        cause: Object.assign(new Error("write CONNECT_TIMEOUT 127.0.0.1:1"), {
          code: "CONNECT_TIMEOUT",
        }),
      }),
    ).kind,
  ).toBe("unavailable");
  expect(
    mapPostgresError(
      new DriverError('new row violates check constraint "no_CONNECT_zz"', {
        sqlstate: "23514",
        constraint: "no_CONNECT_zz",
      }),
    ).kind,
  ).toBe("check");
  expect(mapPostgresError(unique)).toBe(unique);
});

test("a refused or reset connect is unavailable and a SQLSTATE still wins", () => {
  const refused = mapPostgresError(
    new DriverError("Failed to connect", {
      cause: Object.assign(new Error("Failed to connect"), {
        code: "ERR_POSTGRES_CONNECTION_REFUSED",
      }),
    }),
  );
  expect(refused.kind).toBe("unavailable");
  expect(refused.retryable).toBe(true);
  expect(refused.cause).toMatchObject({ code: "ERR_POSTGRES_CONNECTION_REFUSED" });

  const source = Object.assign(new TypeError("Unable to connect"), { code: "ConnectionRefused" });
  const http = mapPostgresError(
    new DriverError("Error connecting to database", {
      cause: Object.assign(new Error("Error connecting to database"), { sourceError: source }),
    }),
  );
  expect(http.kind).toBe("unavailable");
  expect(http.cause).toMatchObject({ code: "ConnectionRefused" });

  const reset = Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
  expect(
    mapPostgresError(
      new DriverError("Error connecting to database", {
        cause: Object.assign(new Error("Error connecting to database"), { sourceError: reset }),
      }),
    ).kind,
  ).toBe("unavailable");

  class ErrorEvent {
    readonly error: Error;
    constructor(inner: Error) {
      this.error = inner;
    }
  }
  const socket = new Error(
    "WebSocket connection to 'ws://127.0.0.1:1/v2' failed: Failed to connect",
  );
  const websocket = mapPostgresError(
    new DriverError("driver error", { cause: new ErrorEvent(socket) }),
  );
  expect(websocket.kind).toBe("unavailable");
  expect(websocket.retryable).toBe(true);
  expect(websocket.cause).toMatchObject({ message: socket.message });

  const unique = mapPostgresError(
    new DriverError("duplicate", {
      sqlstate: "23505",
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );
  expect(unique.kind).toBe("unique");
  expect(mapPostgresError(new DriverError("driver bug", {})).kind).toBe("driver");
});

test("the error registry lists every spec 21 code and stays off the runtime entry", () => {
  expect(ERROR_DOCS.map((doc) => doc.code)).toEqual([...SPEC_CODES]);
  for (const doc of ERROR_DOCS) {
    expect(doc.title.length).toBeGreaterThan(0);
    expect(doc.title.length).toBeLessThan(40);
    expect(doc.summary.length).toBeGreaterThan(doc.title.length);
    expect(doc.fix.length).toBeGreaterThan(0);
    expect(errorDoc(doc.code)).toBe(doc);
  }

  const root = repoRoot();
  const entry = readFileSync(join(root, "src/contracts/index.ts"), "utf8");
  const errorSource = readFileSync(join(root, "src/contracts/error.ts"), "utf8");
  expect(entry.includes("error-registry")).toBe(false);
  expect(entry.includes("tooling/errors")).toBe(false);
  expect(errorSource.includes("ERROR_DOCS")).toBe(false);
  expect(errorSource.includes("idempotency key")).toBe(true);
});

test("OKM1060 names a bad column and a bad casing", () => {
  const doc = errorDoc("OKM1060");
  if (doc === undefined) throw new Error("OKM1060 is not in the registry");
  expect(doc.summary).toContain("casing");
  const index = errorDoc("OKM1903");
  if (index === undefined) throw new Error("OKM1903 is not in the registry");
  expect(index.summary).toContain("btree");
  expect(index.summary).toContain("gist");
  expect(doc.fix).toContain("snake or camel");
});

test("OKM1201, OKM1204, OKM1030, and OKM1936 are retired", () => {
  for (const code of ["OKM1201", "OKM1204", "OKM1030", "OKM1936"])
    expect(errorDoc(code)).toBeUndefined();
});

test("registered table columns narrow OkmError.is", () => {
  const proc = Bun.spawnSync(
    [
      "bunx",
      "tsc",
      "--noEmit",
      "--pretty",
      "false",
      "-p",
      join(repoRoot(), "tests/fixtures/errors"),
    ],
    { cwd: repoRoot(), stdout: "pipe", stderr: "pipe" },
  );
  const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
  expect(proc.exitCode, output).toBe(0);
});
