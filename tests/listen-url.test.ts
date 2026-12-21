/**
 * The session URL `watch` derives behind Neon and Supabase. No database.
 */

import { expect, test } from "bun:test";

import { sessionUrlFor } from "../src/dialects/pg/pooler-url.js";
import { repoRoot } from "../scripts/root.js";

const NEON = "postgres://u:s3cretpw@ep-cool-123-pooler.eu-central-1.aws.neon.tech/app";
const NEON_DIRECT = "postgres://u:s3cretpw@ep-cool-123.eu-central-1.aws.neon.tech/app";
const SUPABASE = "postgresql://postgres.ref:s3cretpw@aws-0-eu-central-1.pooler.supabase.com";

test("a Neon pooled host loses -pooler and keeps everything else", () => {
  expect(sessionUrlFor(NEON)).toBe(NEON_DIRECT);
  expect(sessionUrlFor(`${NEON}?sslmode=require&channel_binding=require`)).toBe(
    `${NEON_DIRECT}?sslmode=require&channel_binding=require`,
  );
  // An encoded password and a user that looks like the host are not touched.
  expect(
    sessionUrlFor("postgres://a-pooler.x:p%40-pooler.@ep-a-pooler.c-2.aws.neon.tech:5432/db"),
  ).toBe("postgres://a-pooler.x:p%40-pooler.@ep-a.c-2.aws.neon.tech:5432/db");
});

test("a Supavisor transaction port becomes the session port", () => {
  expect(sessionUrlFor(`${SUPABASE}:6543/postgres`)).toBe(`${SUPABASE}:5432/postgres`);
  expect(sessionUrlFor(`${SUPABASE}:6543/postgres?pgbouncer=true`)).toBe(
    `${SUPABASE}:5432/postgres?pgbouncer=true`,
  );
});

test("another pooler, a direct host, and text that is not a URL derive nothing", () => {
  for (const url of [
    "postgres://u:p@db.example.com:6432/app",
    "postgres://u:p@pgbouncer.internal/app",
    "postgres://u:p@db.example.com:5432/app?pgbouncer=true",
    "postgres://u:p@db.abc.supabase.co:6543/postgres",
    `${SUPABASE}:5432/postgres`,
    NEON_DIRECT,
    "postgres://u:p@ep-cool-123-pooler.example.com/app",
    "not a url",
  ]) {
    expect(sessionUrlFor(url)).toBeUndefined();
  }
});

function watched(...args: string[]): { opened: string[]; warnings: string[] } {
  const proc = Bun.spawnSync(["bun", "tests/listen-url.worker.ts", ...args], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const out = proc.stdout.toString();
  expect(proc.exitCode, `${out}${proc.stderr.toString()}`).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
    opened: string[];
    warnings: string[];
  };
}

test("watch listens on the derived URL, and the warning names it without the password", () => {
  const { opened, warnings } = watched(`${NEON}?sslmode=require`);
  // The parser takes the TLS parameter off the URL the driver opens.
  expect(opened).toEqual([NEON_DIRECT]);
  expect(warnings).toEqual([
    'okmodel: watch is polling (the delivery self-test received nothing). Tried listen: "postgres://u:***@ep-cool-123.eu-central-1.aws.neon.tech/app?sslmode=require", derived from the pooler URL. Pass connect({ listen }) a session URL that delivers.',
  ]);
}, 40_000);

test("an explicit listen is opened as written", () => {
  const { opened, warnings } = watched(NEON, NEON);
  expect(opened).toEqual([NEON]);
  expect(warnings).toEqual([
    'okmodel: watch is polling (the delivery self-test received nothing). Pass connect({ listen: "<session URL>" }).',
  ]);
}, 40_000);
