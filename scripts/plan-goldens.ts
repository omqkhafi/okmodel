/**
 * Regenerates plan goldens from the request stored in each file.
 *
 *   bun ./scripts/plan-goldens.ts --write
 * `--write` replans every stored request and writes the coverage requests for
 * step kinds no stored golden produces. A `source: "parse"` file is raw SQL:
 * the planner never emits that kind, so the golden is `parsePlan` output.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { compositeType } from "../src/contracts/catalog/composite.js";
import { canonicalJson, type Json } from "../src/contracts/catalog/json.js";
import { staticNamespace } from "../src/contracts/catalog/identity.js";
import { column, sequence, table } from "../src/contracts/catalog/object.js";
import { policyObject } from "../src/contracts/catalog/policy.js";
import { defaultPrivilegeObject, roleObject } from "../src/contracts/catalog/privilege.js";
import { functionObject, triggerObject } from "../src/contracts/catalog/routine.js";
import { sha256 } from "../src/contracts/sha256.js";
import type { DdlStep } from "../src/dialects/ddl.js";
import { schemaDeclarations } from "../src/dialects/pg/declarations.js";
import "../src/dialects/pg/event/index.js";
import { auditDdl, Enabled } from "../src/dialects/pg/event/index.js";
import { eventTriggerType, fn, trigger } from "../src/dialects/pg/fn/index.js";
import { schema, sql as sqlText, t, table as defineTable } from "../src/dialects/pg/index.js";
import { composite } from "../src/dialects/pg/composite.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { searchLanguage } from "../src/dialects/pg/search-language.js";
import { sequence as series } from "../src/dialects/pg/seq/index.js";
import { formatPlanJson } from "../src/tooling/migrate/plan-json.js";
import {
  formatPlan,
  parsePlan,
  planMigration,
  type PlanRequest,
} from "../src/tooling/migrate/plan.js";
import { repoRoot } from "./root.js";

const directory = join(repoRoot(), "tests/fixtures/plan-goldens");
const provenance = { origin: "file", name: "schema.ts" } as const;
const namespace = staticNamespace("public");
const parent = { namespace, name: "notes" };

type SlimStep = {
  readonly sql: string;
  readonly class: DdlStep["class"];
  readonly kind?: DdlStep["kind"];
  readonly lock: string;
  readonly transactional: boolean;
};

type Golden = {
  readonly source?: "parse";
  readonly request?: PlanRequest;
  readonly text: string;
  readonly json: string;
  readonly steps: readonly SlimStep[];
};

const RAW_SQL = "-- name: hand\n\nselect 1;\n";

const write = process.argv.includes("--write");
const names = readdirSync(directory)
  .filter((name) => name.endsWith(".json"))
  .sort();
let changed = 0;
const covered = new Set<string>();

for (const name of names) {
  const path = join(directory, name);
  const raw = readFileSync(path, "utf8");
  const golden = JSON.parse(raw) as Golden;
  const next = render(golden);
  cover(next);
  if (next !== raw) {
    changed += 1;
    if (write) writeFileSync(path, next);
    else console.log(`stale ${name}`);
  }
}

for (const request of coverageRequests()) {
  const name = `${sha256(canonicalJson(jsonRequest(request))).slice(0, 16)}.json`;
  const path = join(directory, name);
  const golden: Golden = { request, text: "", json: "", steps: [] };
  const next = render(golden);
  const previous = names.includes(name) ? readFileSync(path, "utf8") : undefined;
  // A request whose hash moved adds nothing while every kind it plans has a golden.
  if (previous === undefined && !cover(next)) continue;
  if (previous !== next) {
    changed += 1;
    if (write) writeFileSync(path, next);
    else console.log(`missing ${name}`);
  }
}

const rawPath = join(directory, "raw-sql.json");
const rawGolden: Golden = { source: "parse", text: RAW_SQL, json: "", steps: [] };
const rawNext = render(rawGolden);
const rawPrevious = names.includes("raw-sql.json") ? readFileSync(rawPath, "utf8") : undefined;
if (rawPrevious !== rawNext) {
  changed += 1;
  if (write) writeFileSync(rawPath, rawNext);
  else console.log("missing raw-sql.json");
}

if (!write && changed > 0) {
  console.error(`plan-goldens: ${String(changed)} file(s) differ. Run with --write.`);
  process.exit(1);
}
console.log(`plan-goldens: ${write ? "wrote" : "checked"} ${String(changed)} change(s)`);

/** Records the step kinds of a rendered golden. True when one of them was new. */
function cover(rendered: string): boolean {
  const before = covered.size;
  for (const step of (JSON.parse(rendered) as Golden).steps) {
    if (step.kind !== undefined) covered.add(step.kind);
  }
  return covered.size > before;
}

function coverageRequests(): readonly PlanRequest[] {
  const bare = catalog([
    table({ namespace, name: "notes", provenance }),
    column({
      parent,
      name: "id",
      dataType: "bigint",
      nullable: false,
      provenance,
    }),
  ]);
  const audit = staticNamespace("audit");
  const moved = catalog([
    table({ namespace: audit, name: "notes", provenance }),
    column({
      parent: { namespace: audit, name: "notes" },
      name: "id",
      dataType: "bigint",
      nullable: false,
      provenance,
    }),
  ]);
  const policy = policyObject({
    parent,
    name: "notes_tenant",
    command: "all",
    expression: "(true)",
    force: true,
    provenance,
  });
  const seq = sequence({ namespace, name: "job_no", provenance });
  const role = roleObject({ name: "app", provenance });
  const privilege = defaultPrivilegeObject({
    forRole: "app",
    namespace,
    objectKind: "table",
    grantee: "reader",
    privilege: "select",
    provenance,
  });
  const touch = functionObject({
    namespace,
    name: "touch",
    returns: "trigger",
    language: "plpgsql",
    body: "begin return null; end",
    volatility: "volatile",
    security: "invoker",
    provenance,
  });
  const touched = (referencing?: { readonly new: string }) =>
    catalog([
      ...bare.objects,
      touch,
      triggerObject({
        parent,
        name: "notes_touch",
        timing: "after",
        events: ["insert"],
        level: "statement",
        calls: { namespace, name: "touch", argTypes: [] },
        ...(referencing === undefined ? {} : { referencing }),
        provenance,
      }),
    ]);
  const searching = (stem: string) =>
    schema({
      tables: [],
      searchLanguages: [
        searchLanguage("arabic_english", { copy: "arabic", mapping: { asciiword: stem } }),
      ],
    }).catalog;
  return [
    { before: catalog([]), after: searching("simple"), name: "create-search-language" },
    {
      before: searching("simple"),
      after: searching("english_stem"),
      name: "alter-search-language",
    },
    { before: searching("simple"), after: catalog([]), name: "drop-search-language" },
    { before: touched(), after: touched({ new: "added" }), name: "replace-trigger" },
    { before: catalog([]), after: catalog([seq]), name: "create-sequence" },
    { before: catalog([seq]), after: catalog([]), name: "drop-sequence" },
    {
      before: catalog([]),
      after: schema({
        tables: [defineTable("notes", { id: t.integer().primaryKey() }, { comment: "Kept" })],
      }).catalog,
      name: "comment-table",
    },
    {
      before: schema({ tables: [defineTable("jobs", { n: t.bigint().primaryKey() })] }).catalog,
      after: schema({ tables: [defineTable("jobs", { n: t.identity() })] }).catalog,
      name: "add-identity",
    },
    { before: bare, after: moved, placed: true, name: "set-table-schema" },
    { before: catalog([...bare.objects, policy]), after: bare, name: "drop-policy" },
    {
      before: catalog([role, privilege]),
      after: catalog([role]),
      name: "revoke-default",
    },
    {
      before: catalog([]),
      after: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { street: t.text(), city: t.text() }),
          }),
        ],
      }).catalog,
      name: "create-composite",
    },
    {
      before: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { street: t.text(), city: t.text() }),
          }),
        ],
      }).catalog,
      after: catalog([]),
      name: "drop-composite",
    },
    {
      before: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { street: t.text(), city: t.text() }),
          }),
        ],
      }).catalog,
      after: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", {
              street: t.text(),
              city: t.text(),
              note: t.text().nullable(),
            }),
          }),
        ],
      }).catalog,
      name: "add-attribute",
    },
    {
      before: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { street: t.text(), city: t.text(), zip: t.text() }),
          }),
        ],
      }).catalog,
      after: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { street: t.text(), city: t.text() }),
          }),
        ],
      }).catalog,
      name: "drop-attribute",
    },
    (() => {
      const after = schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", {
              street: t.text(),
              city: t.text().renamedFrom("town"),
            }),
          }),
        ],
      });
      return {
        before: schema({
          tables: [
            defineTable("people", {
              id: t.identity(),
              home: composite("address", { street: t.text(), town: t.text() }),
            }),
          ],
        }).catalog,
        after: after.catalog,
        renames: schemaDeclarations(after).renames,
        name: "rename-attribute",
      };
    })(),
    {
      before: catalog([
        compositeType({
          namespace,
          name: "address",
          provenance,
          fields: [{ name: "city", dataType: "text", nullable: false }],
        }),
      ]),
      after: catalog([
        compositeType({
          namespace,
          name: "address",
          provenance,
          fields: [{ name: "city", dataType: "integer", nullable: false }],
        }),
      ]),
      name: "alter-attribute",
    },
    {
      before: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { city: t.text() }),
          }),
        ],
      }).catalog,
      after: schema({
        tables: [
          defineTable("people", {
            id: t.identity(),
            home: composite("address", { city: t.integer() }),
          }),
        ],
      }).catalog,
      confirmTypeChanges: true,
      name: "set-composite-column",
    },
    {
      before: schema({
        tables: [
          defineTable("notes", { n: t.integer(), total: t.integer().generated(() => sqlText`1`) }),
        ],
      }).catalog,
      after: schema({
        tables: [
          defineTable("notes", { n: t.integer(), total: t.integer().generated(() => sqlText`2`) }),
        ],
      }).catalog,
      postgres: 17,
      name: "set-generated",
    },
    {
      before: catalog([
        ...bare.objects,
        policyObject({
          parent,
          name: "own",
          command: "select",
          expression: "(true)",
          force: false,
          roles: ["app"],
          provenance,
        }),
      ]),
      after: catalog([
        ...bare.objects,
        policyObject({
          parent,
          name: "own",
          command: "select",
          expression: "(false)",
          force: false,
          roles: ["app"],
          provenance,
        }),
      ]),
      name: "alter-policy",
    },
    {
      before: catalog([]),
      after: schema({
        tables: [defineTable("docs", { id: t.bigint().primaryKey(), n: series().column() })],
      }).catalog,
      name: "own-sequence",
    },
    {
      before: schema({
        tables: [defineTable("docs", { id: t.bigint().primaryKey(), tenantId: t.uuid() })],
      }).catalog,
      after: schema({
        tables: [
          defineTable("docs", {
            id: t.bigint().primaryKey(),
            tenantId: t.uuid(),
            n: series("doc_no").column({ scope: ["tenantId"] }),
          }),
        ],
      }).catalog,
      name: "seed-counter",
    },
    {
      before: catalog([]),
      after: schema({
        tables: [
          defineTable("marks", {
            id: t.identity(),
            during: rangeType("span", { subtype: t.integer() }),
          }),
        ],
      }).catalog,
      name: "create-range",
    },
    (() => {
      const log = fn("log_ddl", {
        returns: eventTriggerType,
        language: "plpgsql",
        body: sqlText`begin end`,
      });
      const on = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.origin,
          }),
        ],
      }).catalog;
      return { before: catalog([]), after: on, name: "create-event-trigger" };
    })(),
    (() => {
      const log = fn("log_ddl", {
        returns: eventTriggerType,
        language: "plpgsql",
        body: sqlText`begin end`,
      });
      const on = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.origin,
          }),
        ],
      }).catalog;
      return { before: on, after: catalog([]), name: "drop-event-trigger" };
    })(),
    (() => {
      const log = fn("log_ddl", {
        returns: eventTriggerType,
        language: "plpgsql",
        body: sqlText`begin end`,
      });
      const on = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.origin,
          }),
        ],
      }).catalog;
      const off = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.off,
          }),
        ],
      }).catalog;
      return { before: on, after: off, name: "alter-event-trigger" };
    })(),
    (() => {
      const log = fn("log_ddl", {
        returns: eventTriggerType,
        language: "plpgsql",
        body: sqlText`begin end`,
      });
      const before = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.origin,
          }),
        ],
      }).catalog;
      const after = schema({
        tables: [],
        functions: [log],
        triggers: [
          trigger("log_ddl_2", {
            kind: "event",
            event: "ddl_command_end",
            calls: log,
            enabled: Enabled.origin,
          }),
        ],
      }).catalog;
      return { before, after, name: "rename-event-trigger" };
    })(),
    (() => {
      const audit = auditDdl();
      return {
        before: catalog([]),
        after: schema({
          tables: [defineTable("notes", { id: t.identity() }), audit.transactions, audit.commands],
          triggers: [audit],
        }).catalog,
        name: "audit-ddl",
      };
    })(),
    {
      before: schema({ tables: [defineTable("notes", { id: t.integer().primaryKey() })] }).catalog,
      after: schema({
        tables: [
          defineTable("notes", { id: t.integer().primaryKey() }, { storage: { fillfactor: 70 } }),
        ],
      }).catalog,
      name: "set-reloptions",
    },
    {
      before: schema({ tables: [defineTable("notes", { id: t.integer().primaryKey() })] }).catalog,
      after: schema({
        tables: [
          defineTable("notes", { id: t.integer().primaryKey() }, { storage: { unlogged: true } }),
        ],
      }).catalog,
      name: "set-persistence",
    },
  ];
}

function render(golden: Golden): string {
  if (golden.source === "parse") {
    const plan = parsePlan(golden.text);
    return `${JSON.stringify({ source: "parse", text: golden.text, json: formatPlanJson(plan, []), steps: slim(plan.steps) })}\n`;
  }
  if (golden.request === undefined) throw new Error("plan golden has no request");
  const plan = planMigration(golden.request);
  return `${JSON.stringify({ request: golden.request, text: formatPlan(plan), json: formatPlanJson(plan, []), steps: slim(plan.steps) })}\n`;
}

function jsonRequest(request: PlanRequest): Json {
  return JSON.parse(JSON.stringify(request)) as Json;
}

function slim(steps: readonly DdlStep[]): readonly SlimStep[] {
  return steps.map((step) => ({
    sql: step.sql,
    class: step.class,
    ...(step.kind === undefined ? {} : { kind: step.kind }),
    lock: step.lock,
    transactional: step.transactional,
  }));
}
