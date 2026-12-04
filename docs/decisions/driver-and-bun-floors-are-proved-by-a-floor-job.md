# driver-and-bun-floors-are-proved-by-a-floor-job — Driver and Bun floors are proved by a floor job

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** none

---

Each peer range now starts at a version a job installs and runs: postgres.js `^4.2.0`, node-postgres `^8.16.0`, `@neondatabase/serverless` `^1.2.1`, PGlite `^0.6.1`, and `engines.bun` `>=1.4.4`. postgres.js 3 is no longer supported. The adapter's 3.x-only code is gone: the process-level `uncaughtException` handler and the `Live` registry, `onexecute` and `options.onclose` patching, and the pool-wait timers. postgres.js 4.2.0 does not raise the storm those paths caught, and 90 tests pass without them (`tests/postgresjs-upstream-storm-pg.test.ts` now asserts zero).

The `floors` job in `postgres-suite.yml` runs on Postgres 18 only. `scripts/ci-driver-floor.ts <driver> <version>` installs one version in a scratch directory (`bun add --cwd`), links it over the locked one in the root and in each workspace package, checks the installed number, and runs that driver's rows of the driver, error, and transaction suites, its own test files, and the time files in Asia/Riyadh and America/Los_Angeles. Each driver runs at its floor and at `latest`; PGlite has only one release in range. `REQUIRE_DOCKER=1` makes an unreachable server a failure, and `tests/ci-driver-floor.test.ts` holds the workflow list equal to `peerDependencies`. A driver that fails at its declared floor raises the floor to the lowest version that passes; nothing is patched around it. The old special install of 4.1.1 in the `selection` shard is removed: the lockfile is the floor.

The Bun floor is one constant, `BUN_FLOOR` in `src/adapters/pg/bun-floor.ts`. `tests/bun-floor.test.ts` holds it equal to `engines.bun` and `.bun-version`. `okmodel/pg/bun` calls `assertBunFloor(Bun.version)` when a pool opens and refuses an older Bun with OKM1947. The check is lazy: no other adapter and no shared module imports it, and the `okm driver test` guard reuses the same function. The handbook states the Bun floor once, in Installation, and the README once; other pages link there.

Two workarounds were tested against Bun 1.4.4. `refuseInt8` is removed (amends D260): Bun.sql returns SQLSTATE 22003 for an integer outside int8, and `tests/bigint-range-pg.test.ts` passes without the check. The OKM1120 refusal of `prepared: "named"` stays: with `prepare: true` Bun 1.4.4 still returns `int4`, `numeric`, `float8`, `bool`, `bytea`, `timestamptz`, and `int4[]` cells in binary, and writes a `jsonb` parameter as a JSON string (`jsonb_typeof` is `string`). `closeWithin` stays: eight runs of the Bun kill and eviction tests on 1.4.4 did not hang with a plain `close()`, but a race that shows up in some runs is not disproved by that.

postgres.js 4.2.0 changed one behavior the adapter had to follow: the server chooses parameter types, so a parameterized statement is described before it runs, and a cancel that lands during that phase waits for the server. The adapter's late-call timeout now settles the call itself after a short grace instead of waiting for the driver. neon 1.2.1 and later resolve `Pool.end()` while statements still run, so the adapter drains its own in-flight calls before it ends the pool.

No public type or error kind changes. OKM1947 is new. The peer ranges and `engines.bun` rise, which is breaking for postgres.js 3, Bun below 1.4.4, and neon below 1.2.1.
