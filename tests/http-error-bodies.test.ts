/**
 * `toHttp()` bodies.
 *
 * The snapshot was taken on 0.11 and pins what each registry code, each kind and
 * each mapped driver error answers. A body changes only where a code was added
 * on purpose. An error that is not an OKModel or driver error answers
 * `Internal error` with HTTP 500, and its text stays in `log()` and `cause`.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DriverError } from "../src/adapters/error.js";
import { ERROR_KINDS, OkmError, safe, type HttpError } from "../src/contracts/error.js";
import { attachHttp } from "../src/runtime/client.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { ERROR_DOCS } from "../src/tooling/errors/registry.js";
import { repoRoot } from "../scripts/root.js";

type Snapshot = Record<
  string,
  { status: number; body: { code: string; reason: string; fields: object } }
>;

const snapshot = JSON.parse(
  readFileSync(join(repoRoot(), "tests/fixtures/http-error-bodies.snap.json"), "utf8"),
) as Snapshot;

/** Codes added after the snapshot, each with its own test. */
const ADDED = [
  "OKM1129",
  "OKM1131",
  "OKM1402",
  "OKM1403",
  "OKM1560",
  "OKM1703",
  "OKM1710",
  "OKM1711",
  "OKM1712",
  "OKM1713",
  "OKM1714",
  "OKM1805",
  "OKM1806",
  "OKM1807",
  "OKM1808",
  "OKM1826",
  "OKM1827",
  "OKM1849",
  "OKM1938",
  "OKM1951",
  "OKM1952",
  "OKM1953",
  "OKM1954",
  "OKM1955",
  "OKM1956",
  "OKM1957",
  "OKM2132",
  "OKM2133",
  "OKM2134",
  "OKM2135",
  "OKM2136",
  "OKM2137",
];

function driver(message: string, fields: ConstructorParameters<typeof DriverError>[1]): OkmError {
  return mapPostgresError(new DriverError(message, fields));
}

function current(): Snapshot {
  const out: Snapshot = {};
  for (const doc of ERROR_DOCS) {
    out[`code:${doc.code}`] = new OkmError(doc.code, "the message", {
      fix: { summary: doc.fix },
    }).toHttp();
  }
  for (const kind of ERROR_KINDS)
    out[`kind:${kind}`] = new OkmError(kind, `a ${kind} failure`).toHttp();
  const mapped: Record<string, OkmError> = {
    unique: driver('duplicate key value violates unique constraint "users_email_key"', {
      sqlstate: "23505",
      table: "users",
      constraint: "users_email_key",
      detail: "Key (email)=(a@b.c) already exists.",
    }),
    fk: driver(
      'insert or update on table "tasks" violates foreign key constraint "tasks_owner_id_fkey"',
      {
        sqlstate: "23503",
        table: "tasks",
        constraint: "tasks_owner_id_fkey",
        detail: 'Key (owner_id)=(1) is not present in table "users".',
      },
    ),
    not_null: driver('null value in column "title" violates not-null constraint', {
      sqlstate: "23502",
      table: "tasks",
      column: "title",
    }),
    check: driver('new row violates check constraint "tasks_total_check"', {
      sqlstate: "23514",
      table: "tasks",
      constraint: "tasks_total_check",
    }),
    serialization: driver("could not serialize access", { sqlstate: "40001" }),
    deadlock: driver("deadlock detected", { sqlstate: "40P01" }),
    lock_timeout: driver("canceling statement due to lock timeout", {
      sqlstate: "55P03",
    }),
    statement_timeout: driver("canceling statement due to statement timeout", {
      sqlstate: "57014",
    }),
    conn: driver("connection failure", { sqlstate: "08006" }),
    invalid: driver('invalid input syntax for type integer: "x"', {
      sqlstate: "22P02",
    }),
    undefined_table: driver('relation "x" does not exist', {
      sqlstate: "42P01",
    }),
    timeout_kind: driver("The call timed out.", { kind: "timeout" }),
    cancel_kind: driver("The call was cancelled.", { kind: "cancelled" }),
    unknown: driver("something odd", {}),
  };
  for (const [name, error] of Object.entries(mapped)) out[`driver:${name}`] = error.toHttp();
  return out;
}

test("every body a code, a kind or a mapped driver error answered on 0.11 is unchanged", () => {
  const now = current();
  for (const [key, expected] of Object.entries(snapshot)) {
    expect(now[key], key).toEqual(expected);
  }
});

test("the only codes the snapshot lacks are the ones added on purpose", () => {
  const added = Object.keys(current())
    .filter((key) => key.startsWith("code:") && snapshot[key] === undefined)
    .map((key) => key.slice("code:".length));
  expect(added.sort()).toEqual(ADDED);
});

test("a TypeError from the caller's code answers Internal error with 500", () => {
  const thrown = new TypeError(
    "Cannot read properties of undefined (reading 'secret') at /srv/app/db.ts:42",
  );
  const error = OkmError.from(thrown);
  expect(error.kind).toBe("driver");
  expect(error.toHttp()).toEqual({
    status: 500,
    body: { code: "driver", reason: "Internal error", fields: {} },
  });
  expect(error.message).toContain("Cannot read properties of undefined");
  expect(error.log().summary).toContain("Cannot read properties of undefined");
  expect(error.cause).toBe(thrown);
  expect(JSON.stringify(error.toHttp())).not.toContain("secret");
});

test("a non-Error value, a mapped foreign error and safe() answer the same", async () => {
  expect(OkmError.from("boom").toHttp().body.reason).toBe("Internal error");
  expect(OkmError.from(undefined).toHttp().body.reason).toBe("Internal error");
  const mapped = mapPostgresError(new RangeError("bad range in my code"));
  expect(mapped.toHttp().body.reason).toBe("Internal error");
  const settled = await safe(Promise.reject(new TypeError("x is not a function")));
  if (settled.ok) throw new Error("expected a failure");
  expect(settled.error.toHttp()).toEqual({
    status: 500,
    body: { code: "driver", reason: "Internal error", fields: {} },
  });
  // A status override still applies to the category.
  expect(settled.error.toHttp({ internal: 502 }).status).toBe(502);
});

test("an OKModel error and a driver error keep their own text", () => {
  const okm = new OkmError("OKM1120", "Unknown field nmae.");
  expect(okm.toHttp().body.reason).toBe("Unknown field nmae.");
  const fromDriver = OkmError.from(new DriverError("driver says no", {}));
  expect(fromDriver.toHttp().body.reason).toBe("driver says no");
  expect(fromDriver.toHttp().status).toBe(500);
});

test("the copy made to attach connect({ errors }) statuses keeps the generic reason and the cause", () => {
  const thrown = new TypeError("secret path /srv/x");
  const copy = attachHttp({ internal: 502 }, OkmError.from(thrown));
  expect<HttpError>(copy.toHttp()).toEqual({
    status: 502,
    body: { code: "driver", reason: "Internal error", fields: {} },
  });
  expect(copy.cause).toBe(thrown);
  expect(copy.message).toContain("secret path");
});

test("a foreign key violation with no tenant guard keeps its reason and fields", () => {
  const mapped = driver("violates foreign key constraint", {
    sqlstate: "23503",
    table: "tasks",
    constraint: "tasks_org_id_fkey",
    detail: "Key (org_id)=(1) is not present in table orgs.",
  });
  expect(mapped.toHttp().body.reason).toBe("Foreign key violation on tasks.org_id (org_id)");
  expect(mapped.fields()).toEqual({ org_id: "org_id" });
});
