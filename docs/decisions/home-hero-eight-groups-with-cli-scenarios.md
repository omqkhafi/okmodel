# home-hero-eight-groups-with-cli-scenarios — Home hero: eight groups with CLI scenarios

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

The home page hero has eight groups, in this order: Safe by default, Read, Migrate safely, Model, Tenancy and access, Postgres native, Production, and Adopt. It has 42 scenarios. The old Migrate, Model, and Query groups and every old group id are gone, with no alias. Group membership is one list, `HERO_GROUPS` in `site/lib/hero-groups.ts`, and a scenario spec does not name its group. A group may mix kinds. The walk, the hover pause, and the tab pin are unchanged, and the group strip scrolls to keep the shown group in view.

A scenario is one of three kinds. `migrate` is a schema edit with the real plan, lint, and types. `query` is a call run with the real client on PGlite, with its SQL, result, and rules. `cli` is a project, a database, and the `okm` commands a reader would type, with what the CLI printed and the files it wrote. A `cli` scenario runs in a scratch project against PGlite behind a socket (`@electric-sql/pglite-socket`), so no server is needed and the Site workflow regenerates it. `HERO_PG_URL` points the same run at a real server. The seven `cli` scenarios printed the same text on PostgreSQL 15, 17, and 19 and on PGlite, so no label `needs: postgres` is used. Only two values are changed in the output: the scratch directory becomes `.`, and the `notice: oxfmt missing` line is dropped. On a real server the major in `PostgreSQL <n>` is read as the PGlite major, for the comparison only. The CLI runs with no formatter on the path, so `okm pull` writes the same files everywhere. Nothing in `hero-derived.json` is typed by hand.

Each scenario has a hand-written `problem` line, one sentence that names the incident or the job, shown on the stage without hover. It also has an `href` to a handbook section and an `anchor`, an identifier the shown program uses. A site test requires the linked section to show the anchor in a code fence, and a second test removes that fence in memory and shows the gate fails. A prose mention does not count. The gate found eight scenarios whose section had no such fence. Seven links moved to a section that has one, and `okm check` got one `sh` fence. The home markdown twin lists the same groups, problems, and links.

Three candidates were dropped. `transaction`: the `query` kind records the statement a handle returns from `sql()`, and `tx()` has no such handle. `upsert`: `inspect()` lists no rules for an insert, and a `query` scenario must show its rules. `fromPrisma`: there is no Prisma import command. `typeWiden` shows both statements in one plan: the varchar step has no weight and no finding, and the bigint step is marked `rewrite` and stopped by OKM1524.
