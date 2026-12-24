/**
 * Tooling option objects refuse a key or a value they do not take: one code (OKM1120), the
 * sentence `<call> does not accept the option \`key\`.`, and a fix that lists what is accepted.
 *
 * A generated matrix: `[label, call, message, fix]`. The call needs no database, because every
 * refusal comes before the first read. The config file itself is run through `okm check` in
 * `closed-tooling-config.test.ts`.
 *
 * `plan`, `apply`, `status` are closed against today's shape (a later unit reshapes the
 * programmatic API), and so is `testing()` (a later unit reshapes `testing`).
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { expandGrants } from "../src/dialects/pg/role/grants.js";
import { normalizeRoles, type RolesInput } from "../src/dialects/pg/role/config.js";
import { applyFleet, ensureHead } from "../src/tooling/migrate/index.js";
import { apply, plan, status } from "../src/tooling/migrate/api.js";
import { checkConfig } from "../src/tooling/migrate/config-check.js";
import { resolveFleetTargets } from "../src/tooling/migrate/fleet-config.js";
import { planFleet, statusFleet } from "../src/tooling/migrate/fleet-engine.js";
import { testing } from "../src/tooling/testing/index.js";

const never = (value: unknown): never => value as never;
const ENTRY = "Accepted options: name, env, connectionLimit, validUntil, memberOf, bypassRls.";
const RUN =
  "Accepted options: cwd, config, maxFailures, parallel, perHost, group, only, planPath, allowProtected, allowContractGap, allowBlocking, allowPooler, lockWaitMs, lockTimeoutMs, statementTimeoutMs, drift, onProgress, protected.";
const SHARED =
  "cwd, config, target, allowProtected, allowPooler, allowBlocking, lockTimeout, statementTimeout, lockWaitMs";
const roles = (extra: Record<string, unknown>): RolesInput =>
  never({ migration: { name: "m" }, app: { name: "a" }, ...extra });
const target = { a: { url: "postgres://x" } };

type Row = readonly [label: string, call: () => unknown, message: string, fix: readonly string[]];

const rows: readonly Row[] = [
  // defineConfig fleet
  [
    "fleet target: protectd",
    () => checkConfig({ fleet: { targets: { a: { url: "postgres://x", protectd: true } } } }),
    "defineConfig() fleet.targets.a does not accept the option `protectd`.",
    ["Accepted options: url, tags, protected.", "Did you mean `protected`?"],
  ],
  [
    "fleet target: tags that are not strings",
    () => checkConfig({ fleet: { targets: { a: { url: "postgres://x", tags: { a: 1 } } } } }),
    "defineConfig() fleet.targets.a does not accept a plain object for the option `tags`.",
    ["Pass tags as an object of strings"],
  ],
  [
    "fleet target: an entry that is not an object",
    () => checkConfig({ fleet: { targets: ["postgres://x"] } }),
    "defineConfig() fleet does not accept an array for the option `targets`.",
    ["Pass targets as a record"],
  ],
  [
    "fleet: an unknown key",
    () => checkConfig({ fleet: { targets: target, parallell: 2 } }),
    "defineConfig() fleet does not accept the option `parallell`.",
    [
      "Accepted options: targets, canary, parallel, perHost, maxFailures, groups, onResult.",
      "Did you mean `parallel`?",
    ],
  ],
  [
    "fleet: parallel 0",
    () => checkConfig({ fleet: { targets: target, parallel: 0 } }),
    "defineConfig() fleet does not accept `0` for the option `parallel`.",
    ["Pass parallel: 4, a whole number from 1 up."],
  ],
  [
    "fleet: perHost 1.5",
    () => checkConfig({ fleet: { targets: target, perHost: 1.5 } }),
    "defineConfig() fleet does not accept `1.5` for the option `perHost`.",
    ["Pass perHost: 2, a whole number from 1 up."],
  ],
  [
    "fleet: canary -1",
    () => checkConfig({ fleet: { targets: target, canary: -1 } }),
    "defineConfig() fleet does not accept `-1` for the option `canary`.",
    ["Pass canary: 1, a whole number from 0 up, or a function that takes a target."],
  ],
  [
    "fleet: maxFailures of the wrong shape",
    () => checkConfig({ fleet: { targets: target, maxFailures: "some" } }),
    'defineConfig() fleet does not accept `"some"` for the option `maxFailures`.',
    ['Pass maxFailures: 0, a count, a percent such as "10%", or MaxFailures.all.'],
  ],
  [
    "fleet: targets that are not a source",
    () => checkConfig({ fleet: { targets: 5 } }),
    "defineConfig() fleet does not accept `5` for the option `targets`.",
    ["Pass a record { acme: { url } }, a function that returns one, or"],
  ],
  [
    "fleet: an env source with a key it does not take",
    () => checkConfig({ fleet: { targets: { env: "FLEET", name: "x" } } }),
    "defineConfig() fleet targets does not accept the option `name`.",
    ["Accepted options: env."],
  ],
  [
    "fleet: a group key",
    () =>
      checkConfig({
        fleet: { targets: target, groups: [{ name: "g", match: () => true, x: 1 }] },
      }),
    "defineConfig() fleet groups does not accept the option `x`.",
    ["Accepted options: name, match, parallel."],
  ],
  [
    "fleet: a group match that is not a function",
    () => checkConfig({ fleet: { targets: target, groups: [{ name: "g", match: "eu" }] } }),
    'defineConfig() fleet groups does not accept `"eu"` for the option `match`.',
    ["Pass match as a function that takes a target and returns true or false."],
  ],
  [
    "fleet: onResult that is not a function",
    () => checkConfig({ fleet: { targets: target, onResult: true } }),
    "defineConfig() fleet does not accept `true` for the option `onResult`.",
    ["Pass onResult as a function."],
  ],
  // defineConfig, other keys
  [
    "namespace that is not a schema name",
    () => checkConfig({ namespace: "Bad Name; drop" }),
    'defineConfig() does not accept `"Bad Name; drop"` for the option `namespace`.',
    ['such as "billing".'],
  ],
  [
    "namespace past 63 characters",
    () => checkConfig({ namespace: "a".repeat(64) }),
    "for the option `namespace`.",
    ["63 characters at most"],
  ],
  [
    "timeouts.lock below zero",
    () => checkConfig({ timeouts: { lock: -5 } }),
    "defineConfig() timeouts `lock` must be a duration",
    ['Pass lock: "30s", or a number of milliseconds.'],
  ],
  [
    "grants that is not an object",
    () => checkConfig({ grants: "read" }),
    'defineConfig() does not accept `"read"` for the option `grants`.',
    ['Pass grants as an object keyed by role, such as { app: "read" }.'],
  ],
  [
    "grants key that is not a role key",
    () => checkConfig({ roles: roles({}), grants: { reportng: "read" } }),
    "defineConfig() grants does not accept the option `reportng`.",
    ["Each key is a key of `roles`, or `public`.", "Accepted options: migration, app, public."],
  ],
  [
    "grants value that is not a schema privilege",
    () => checkConfig({ grants: { app: ["usage", "select"] } }),
    'defineConfig() grants does not accept `"select"` for the role `app`.',
    ['Pass "read", or a list of "usage" and "create".'],
  ],
  // roles
  [
    "role entry: pasword",
    () => normalizeRoles(roles({ migration: { name: "m", pasword: "x" } })),
    "defineConfig() roles.migration does not accept the option `pasword`.",
    [ENTRY, "never a password", "okm roles set-password"],
  ],
  [
    "role entry: password",
    () => normalizeRoles(roles({ app: { name: "a", password: "x" } })),
    "defineConfig() roles.app does not accept the option `password`.",
    [ENTRY, "okm roles set-password"],
  ],
  [
    "role entry: superuser",
    () => normalizeRoles(roles({ app: { name: "a", superuser: true } })),
    "defineConfig() roles.app does not accept the option `superuser`.",
    [ENTRY, "never a password or a privilege flag"],
  ],
  [
    "role entry: connectionLimt",
    () => normalizeRoles(roles({ app: { name: "a", connectionLimt: 3 } })),
    "defineConfig() roles.app does not accept the option `connectionLimt`.",
    [ENTRY, "Did you mean `connectionLimit`?"],
  ],
  [
    "role entry of a custom role: validUntl",
    () => normalizeRoles(roles({ worker: { name: "w", validUntl: "2030-01-01" } })),
    "defineConfig() roles.worker does not accept the option `validUntl`.",
    [ENTRY, "Did you mean `validUntil`?"],
  ],
  [
    "custom role key near reporting",
    () => normalizeRoles(roles({ repoting: { name: "c" } })),
    "defineConfig() roles does not accept the role key `repoting`.",
    [
      "`repoting` is within a typo of the reserved key `reporting`. Use `reporting`, or choose a custom role name that is not close to a reserved key.",
    ],
  ],
  [
    "custom role key near migration",
    () => normalizeRoles(roles({ migrations: { name: "c" } })),
    "defineConfig() roles does not accept the role key `migrations`.",
    ["Use `migration`"],
  ],
  [
    "memberOf: an unknown key",
    () => normalizeRoles(roles({ app: { name: "a", memberOf: [{ role: "x", setd: true }] } })),
    "defineConfig() roles.app.memberOf does not accept the option `setd`.",
    ["Accepted options: role, inherit, set, admin.", "Did you mean `set`?"],
  ],
  [
    "memberOf: inherit that is not a boolean",
    () => normalizeRoles(roles({ app: { name: "a", memberOf: [{ role: "x", inherit: "yes" }] } })),
    'defineConfig() roles.app.memberOf does not accept `"yes"` for the option `inherit`.',
    ["Pass true or false."],
  ],
  [
    "a column grant with a privilege it does not take",
    () =>
      expandGrants(
        { app: { select: ["id"], selct: ["id"] } },
        "table",
        normalizeRoles(roles({})),
        "Table notes",
      ),
    "Table notes grants app does not accept the option `selct`.",
    ["Accepted options: select, insert, update, references.", "Did you mean `select`?"],
  ],
  // programmatic migrate API, closed against today's shape
  [
    "plan(): an unknown option",
    () => plan("init", never({ lockTimeot: "1s" })),
    "migrate plan() does not accept the option `lockTimeot`.",
    [`Accepted options: ${SHARED}, replace.`, "Did you mean `lockTimeout`?"],
  ],
  [
    "plan(): onProgress belongs to apply",
    () => plan("init", never({ onProgress: () => undefined })),
    "migrate plan() does not accept the option `onProgress`.",
    [`Accepted options: ${SHARED}, replace.`],
  ],
  [
    "apply(): an unknown option",
    () => apply(never({ allowProtectd: true })),
    "migrate apply() does not accept the option `allowProtectd`.",
    [`Accepted options: ${SHARED}, onProgress.`, "Did you mean `allowProtected`?"],
  ],
  [
    "apply(): replace belongs to plan",
    () => apply(never({ replace: ["a"] })),
    "migrate apply() does not accept the option `replace`.",
    [`Accepted options: ${SHARED}, onProgress.`],
  ],
  [
    "status(): an unknown option",
    () => status(never({ targt: "prod" })),
    "migrate status() does not accept the option `targt`.",
    [`Accepted options: ${SHARED}.`, "Did you mean `target`?"],
  ],
  [
    "apply(): a flag that is not a boolean names the call",
    () => apply(never({ allowBlocking: "yes" })),
    'migrate apply() does not accept `"yes"` for the option `allowBlocking`.',
    ["Pass true or false."],
  ],
  [
    "status(): lockWaitMs below zero",
    () => status({ lockWaitMs: -1 }),
    "migrate status() does not accept `-1` for the option `lockWaitMs`.",
    ["Pass lockWaitMs: 5000, a number of milliseconds, 0 or more."],
  ],
  // programmatic fleet API
  [
    "statusFleet(): an unknown option",
    () => statusFleet({ targets: target }, never({ paralel: 2 })),
    "fleet does not accept the option `paralel`.",
    [RUN, "Did you mean `parallel`?"],
  ],
  [
    "planFleet(): an unknown option",
    () => planFleet({ targets: target }, never({ planPth: "x" })),
    "fleet does not accept the option `planPth`.",
    [RUN, "Did you mean `planPath`?"],
  ],
  [
    "applyFleet(): an unknown option",
    async () => {
      for await (const event of applyFleet({ targets: target }, never({ zzz: 1 }))) {
        void event;
      }
    },
    "fleet does not accept the option `zzz`.",
    [RUN],
  ],
  [
    "ensureHead(): an unknown option",
    () => ensureHead(never({ url: "postgres://x", protectd: true })),
    "ensureHead() does not accept the option `protectd`.",
    ["Accepted options: url,", "Did you mean `protected`?"],
  ],
  [
    "fleet target from a function: protectd",
    () => resolveFleetTargets(() => never({ a: { url: "postgres://x", protectd: true } })),
    "fleet.targets.a does not accept the option `protectd`.",
    ["Accepted options: url, tags, protected.", "Did you mean `protected`?"],
  ],
  [
    "fleet target from an env var: protectd",
    () =>
      resolveFleetTargets(
        { env: "FLEET" },
        { FLEET: '{"a":{"url":"postgres://x","protectd":true}}' },
      ),
    "fleet.targets.a does not accept the option `protectd`.",
    ["Did you mean `protected`?"],
  ],
  [
    "fleet target from an env var: protected that is not a boolean",
    () =>
      resolveFleetTargets(
        { env: "FLEET" },
        { FLEET: '{"a":{"url":"postgres://x","protected":"yes"}}' },
      ),
    'fleet.targets.a does not accept `"yes"` for the option `protected`.',
    ["Pass true or false."],
  ],
  // testing()
  [
    "testing(): an unknown option",
    () => testing(never({}), never({ schema: {}, seeed: 2 })),
    "testing() does not accept the option `seeed`.",
    ["Accepted options: schema, seed, migrate, with.", "Did you mean `seed`?"],
  ],
  [
    "testing(): migrate that is not a boolean",
    () => testing(never({}), never({ schema: {}, migrate: "no" })),
    'testing() does not accept `"no"` for the option `migrate`.',
    ["Pass true or false."],
  ],
  [
    "testing(): a seed that is not a whole number",
    () => testing(never({}), never({ schema: {}, seed: 1.5 })),
    "testing() does not accept `1.5` for the option `seed`.",
    ["Pass seed: 1, a whole number."],
  ],
];

async function refusal(call: () => unknown): Promise<OkmError> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("the call was accepted");
}

for (const [label, call, message, fix] of rows) {
  test(`${label} is OKM1120 with the accepted set and a fix`, async () => {
    const error = await refusal(call);
    expect(error.code).toBe("OKM1120");
    expect(error.message).toContain(message);
    for (const part of fix) expect(error.fix.summary).toContain(part);
    expect(error.fix.summary).not.toBe(error.message);
  });
}

test("a valid fleet, roles, and grants config passes", () => {
  expect(() =>
    checkConfig({
      roles: roles({ reporting: { name: "r" }, worker: { name: "w", connectionLimit: 3 } }),
      grants: { app: "read", reporting: ["usage", "create"], public: [] },
      fleet: {
        targets: { a: { url: "postgres://x", tags: { region: "eu" }, protected: false } },
        canary: () => true,
        parallel: 2,
        perHost: 1,
        maxFailures: "10%",
        groups: [{ name: "eu", match: () => true, parallel: 1 }],
        onResult: () => undefined,
      },
    }),
  ).not.toThrow();
  expect(() => checkConfig({ fleet: { targets: { env: "FLEET" } } })).not.toThrow();
  expect(() => checkConfig({ fleet: { targets: () => target } })).not.toThrow();
});
