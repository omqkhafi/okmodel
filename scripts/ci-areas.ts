/**
 * What each part of the repository is about: an area owns source paths and test files. A pull
 * request runs the core, the areas that own its changed files, the test files it changes, and the
 * test files that import a changed module (decision:a-pull-request-runs-the-areas-it-touches).
 *
 * Selection is by subject, not by what a test loads: `schema()`, `connect()`, and the adapters are
 * loaded by nearly every test file, so an import graph or a coverage map selects almost all of
 * them.
 *
 *   bun ./scripts/ci-areas.ts
 *
 * The command is the check that keeps the map true, run by `static`: every test file is in an area
 * or in the core, every `src/` file has an owner, and no pattern is left that matches nothing,
 * each name inside `{a,b}` on its own.
 *
 * Patterns are `Bun.Glob` over paths from the repository root. A test pattern without a `/` at the
 * start of `tests/`, `packages/`, or `scripts/` is under `tests/`, without the `.test.ts` suffix:
 * `"watch*"` is `tests/watch*.test.ts`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** One subject. */
export interface Area {
  readonly name: string;
  /** Paths the area owns. A change to one selects the area. */
  readonly owns: readonly string[];
  /** Test files about the subject. */
  readonly tests: readonly string[];
  /** Handbook pages (from `site/content/docs/`) whose programs use the subject. */
  readonly pages?: readonly string[];
  /** A framework example uses these modules. */
  readonly examples?: true;
  /** `lifecycle / 18` proves what this area changes. */
  readonly lifecycle?: true;
  /** The PgBouncer job runs with the area. */
  readonly pooler?: true;
}

/** `src/tooling/migrate/{a,b}.ts`. */
const migrate = (names: string): string => `src/tooling/migrate/{${names}}.ts`;
const dialect = (names: string): string => `src/dialects/pg/{${names}}.ts`;
const runtime = (names: string): string => `src/runtime/{${names}}.ts`;
const adapter = (names: string): string => `src/adapters/pg/{${names}}.ts`;

/**
 * The core: runs on any `src/` change. One or two files per layer that prove connect, read, write,
 * transaction, tenancy isolation, plan, apply, and check, and the conformance suite over every
 * driver. Under 60 seconds by the committed timings (`ci-areas.test.ts`).
 */
export const CORE_TESTS: readonly string[] = [
  "driver-suite",
  "pg-read",
  "pg-write",
  "expect-tx-pg",
  "tenancy",
  "tenancy-pg",
  "tenancy-strategies-pg",
  "migrate",
  "migrate-pg",
  "apply-pg",
  "migrate-check-cleanup-pg",
  "connect-features-pg",
  "bun-adapter-regressions-pg",
  "neon-wire-types-pg",
  "pglite-numbers",
];

/**
 * Modules every area uses. A change to one runs the core, and the areas that own the other files of
 * the diff. A hub that no area owns is owned by the core.
 */
export const HUBS: readonly string[] = [
  "src/runtime/{client,types,version,compat-words,connect-options}.ts",
  "src/adapters/pg/{call,result,pg.d}.ts",
  "src/contracts/{calls,error,index,internal,feature,option,rows,location,guard,within,utf8,nearest,generator,call-scope}.ts",
  "src/contracts/catalog/{index,types,words,object,identifier,order,view,json,action,held}.ts",
  "src/dialects/pg/{index,index.workerd,model,schema,table,errors,handles,strict-handles,declarations,misuse,floor,owner}.ts",
  "src/dialects/internal.ts",
  "packages/harness/**",
];

export const AREAS: readonly Area[] = [
  {
    name: "tenancy",
    owns: [
      "src/runtime/tenancy/**",
      runtime("namespace,namespace-http,commit-clear"),
      dialect("tenancy,namespace"),
      migrate("tenancy-check,tenancy-record,namespaces,namesakes,foreign-target"),
      "src/runtime/place.ts",
      "src/tooling/testing/isolation.ts",
    ],
    tests: [
      "tenancy*",
      "tenant-*",
      "rls-*",
      "namespace-*",
      "namesake-*",
      "startup-namespace-pg",
      "isolation.property",
      "scoped-*",
      "call-scope-pg",
      "call-guard",
      "cross-table-redact*",
      "row-violations",
      "exposure.property",
      "raw-tenant-pg",
      "security/secret-canary-pg",
      "two-apps-pg",
    ],
    pages: [
      "concepts/tenant-isolation.mdx",
      "guides/multi-tenant.mdx",
      "schema/{tenancy,visibility}.mdx",
    ],
    examples: true,
  },
  {
    name: "sessions",
    owns: [
      "src/runtime/session/**",
      dialect("session-slot"),
      migrate("session-keys,session-key-check"),
      "src/contracts/sha256.ts",
    ],
    tests: [
      "closed-runtime-options",
      "signed-*",
      "session-settings*",
      "read-only*",
      "write-sql*",
      "sha256",
      "session-sha256",
    ],
    pages: ["operate/session-*.mdx", "operate/read-only-client.mdx", "operate/typed-in-writes.mdx"],
  },
  {
    name: "policies-and-roles",
    owns: [
      "src/dialects/pg/role/**",
      dialect("policy,policy-compile,policy-slot,forbidden"),
      migrate(
        "roles-cli,roles-cmd,roles-schema,policy,policy-plan,policy-rules,protect,protected-store,access-cmd,purpose-url,set-option,sandbox,public-grant,as-role,policy-reads",
      ),
    ],
    tests: [
      "roles*",
      "agent-roles-pg",
      "policy-*",
      "policies*",
      "check-policy-subquery-pg",
      "grant-*",
      "grants-*",
      "audit-grant-pg",
      "public-grant",
      "public-grant-pg",
      "protected-policy",
      "protection",
      "access*",
      "forbidden-error*",
      "startup-role-names*",
    ],
    pages: [
      "operate/protected-targets-and-roles.mdx",
      "reference/config-roles.mdx",
      "schema/policies.mdx",
    ],
  },
  {
    name: "planner",
    owns: [
      migrate(
        "plan,authored-text,routine-names,stable,plan-json,composite-plan,range-plan,key-swap,generated-swap,generated-rebuild,column-readers,generated-check,generated-probe,classify,acted-class,safe,adopt-step,equal,snapshot,schema-facts,schema-rules,sql-template,sql-lex,values,expr-sql,data-check,data-probe,data-splice,data-questions,data-loss,row-violations,type-order,sequence-owners,optional-read,plural,escape-regexp,text,fingerprint,allows,confirm-allow,procedure-rules,event-check,use-order,live-uses,scratch-functions,names-identifier,requirements,server-requirements,weight,weight-rate",
      ),
      "src/dialects/{ddl,ddl-step,step-class,sql-scan,extension-type,type-name}.ts",
      dialect(
        "ddl,emit,compile,catalog-arm,catalog-compile,catalog-draft,catalog-load,place-catalog,generated-hold,generated-print,key-swap,type-change,table-safe,sql-text,external,storage,sequence-home,links,part-text",
      ),
      "src/dialects/pg/catalog-require.d.ts",
      "src/contracts/catalog/{build,document,plan-order,rewrite,rename,privilege,identity}.ts",
      "src/runtime/{artifact-file,drift,drift-detail}.ts",
    ],
    tests: [
      "type-order-pg",
      "call-order",
      "call-order-pg",
      "correct-schema-pg",
      "routine-names",
      "held-types",
      "held-types-pg",
      // Recorded output of the planner: the plan goldens, and the SQL, hashes, and CLI text that
      // other tests hold.
      "composite-range-values",
      "feature-values",
      "cli-output",
      "cli-output-pg",

      "plural",
      "plan-*",
      "composite-*",
      "migrate-plan-*",
      "migrate-preview",
      "migrate-config",
      "migrate-live-match*",
      "migrate-guards*",
      "ddl-*",
      "drop-*",
      "generate-*",
      "classify",
      "allows",
      "safe-rewrite*",
      "recreate-pg",
      "key-change*",
      "not-null-*",
      "fill-new-column-pg",
      "required-column-empty-target-pg",
      "data-aware*",
      "catalog*",
      "stored-rows-pg",
      "step-weight*",
      "server-check",
      "canonical-json",
      "crlf-safety*",
      "p88-*",
      "p86-*",
      "schema-rules",
      "generated-shows-hidden",
      "comment-live-plan-pg",
      "fixtures-schema",
    ],
    pages: ["migrations/**", "concepts/migrations-and-drift.mdx", "guides/required-column.mdx"],
    lifecycle: true,
  },
  {
    name: "schema-objects",
    owns: [
      "src/contracts/catalog/{not-null,enum,enum-type,composite,range,identity-key,policy,extension,event-trigger,routine}.ts",
      dialect(
        "column,column-mark,constraint-index,index-body,index-print,exclusion,not-null,enum,casing,quote,text,keys,raw-key,type-home,introspect",
      ),
      migrate(
        "index-rules,index-form,check-value,reprint,reprint-types,exclusion-probe,opclass-extensions,vector-sources,reference,lint-rules,pg-probe,invalid-index,filter-scan",
      ),
      "src/runtime/{encode-column,numeric-type}.ts",
    ],
    tests: [
      "reference",
      "strings-off",
      "type-*",
      "column-*",
      "default-*",
      "constraint-*",
      "index-*",
      "keyset-index-pg",
      "path-index-pg",
      "adopt-index-pg",
      "operator-indexes-pg",
      "invalid-index",
      "invalid-index-check-pg",
      "cic-failure-pg",
      "exclusion-*",
      "range-exclusion-pg",
      "domain*",
      "enum-*",
      "picklist-*",
      "unique-*",
      "numeric-default*",
      "comments-pg",
      "sequences*",
      "sequence-namespace-pg",
      "seq-counter-pg",
      "trigger-*",
      "check-columns-pg",
      "check-reprint*",
      "reprint-home*",
      "check-value",
      "checks",
      "own-column-check-pg",
      "identity-*",
      "temporal-key-add-pg",
      "table-*",
      "generated-*",
      "computed-declared-pg",
      "dialect-seam",
      "schema-api*",
      "schema-spelling*",
      "schema-tables*",
      "schema-warnings-check",
      "foreign-key-unknown-target",
    ],
    pages: [
      "schema/{tables,indexes,checks,defaults,keys-and-identity,references,names-and-casing,comments,required-rows,the-schema}.mdx",
      "concepts/the-schema-is-the-catalog.mdx",
    ],
  },
  {
    name: "apply",
    owns: [
      migrate(
        "apply,engine,runner,step-engine,step-failure,step-journal,ledger,status,lock-wait,database-lock,lost,backfill,estimate,api,index,files,paths,project,project-import,applied-history,retired,retired-steps,managed,resolve,baseline,provision,seed,sandbox,scratch-check,scratch-types,scratch-unverified,check,dev,postgres-dialect,replication-check,scram,driver-url,schema-right",
      ),
      dialect("create-schema"),
      migrate("fleet-config,fleet-engine,siblings,sibling-runs"),
    ],
    tests: [
      "stored-rows-pg",
      "packages/reference-app/test/{rehearsal,preview,topology}.test.ts",
      "check-lock-timeout-pg",
      "apply*",
      "backfill*",
      "push-*",
      "step-*",
      "lock-wait*",
      "advisory-lock-wait-pg",
      "estimate*",
      "migrate-check*",
      "verify-provision-*",
      "migrate-api-pg",
      "migrate-push-check*",
      "migrate-session-lost-pg",
      "migration-history-order-pg",
      "scratch-check",
      "fleet*",
      "sibling-*",
      "seed*",
      "provision-pg",
      "baseline-pg",
      "old-migrations-pg",
      "ledger-*",
      "db-paths-pg",
      "project-import",
      "quote-*",
      "sql-lex",
      "sql-scan*",
      "lifecycle/*",
    ],
    pages: ["migrations/**", "guides/migrations-in-ci.mdx"],
    lifecycle: true,
  },
  {
    name: "error-registry",
    owns: ["src/contracts/error.ts", "src/tooling/errors/**"],
    tests: ["error", "error-pages", "error-text-sentences", "codes-not-reached", "probe-refusal"],
    pages: ["operate/errors.mdx"],
  },
  {
    name: "cli",
    owns: [
      "src/tooling/cli/**",
      "src/tooling/{cli,prompt,workspaces,untrusted,untrusted-paths,node-version,canonical-json,driver-report,driver-test}.ts",
      "src/tooling/{init,agents,describe,github,capabilities}/**",
      migrate(
        "commands,config,config-check,discover,doctor,doctor-bundle,doctor-drift,doctor-production,lint,export,schema-api,call-cmd",
      ),
    ],
    tests: [
      "probe-refusal",
      "cli-*",
      "okm-run",
      "init*",
      "config-*",
      "doctor-*",
      "lint*",
      "describe-*",
      "agents-*",
      "capability-*",
      "capabilities",
      "error-pages",
      "error-text-sentences",
      "codes-not-reached",
      "closed-tooling-*",
      "untrusted*",
      "driver-test",
      "driver-runner",
      "qa3-error-texts",
      "qa3-minors-pg",
      "qa-p70*",
      "gate-0.3",
    ],
    pages: [
      "reference/cli/**",
      "reference/config*.mdx",
      "reference/environment-variables.mdx",
      "reference/github-action.mdx",
      "reference/schema-api.mdx",
      "operate/errors.mdx",
      "ai/**",
    ],
  },
  {
    name: "pull-and-drift",
    owns: [
      migrate(
        "pull,pull-calls,pull-emit,pull-handles,pull-key-expr,pull-layout,pull-partition,pull-routines,sql-calls,pull-tenancy,pull-tenancy-record,pull-types,pull-verify,drift,drizzle-casing,import-drizzle,unpulled",
      ),
      dialect("introspect,qualifier"),
    ],
    tests: [
      "identity-composite-key-pg",
      "pull-*",
      "drift*",
      "domain-default-drift-pg",
      "index-expression-drift-pg",
      "introspect-*",
      "import-drizzle*",
      "drizzle-casing",
      "casing*",
      "replay-pull-pg",
      "resolve-adopt-pg",
      "meta-readers-pg",
      "check-no-meta-pg",
      "snapshot-reads",
    ],
    pages: ["migrations/adopt-*.mdx", "migrations/from-drizzle.mdx"],
  },
  {
    name: "types-and-codecs",
    owns: [
      dialect(
        "time,time-codec,temporal,decimal,integer,bool,json,network,range,range-type,composite,composite-mark,array-literal,raw-codec,custom,finite,geometry,column",
      ),
      "src/dialects/pg/temporal.local.d.ts",
      "src/runtime/ids/**",
      adapter("bun-binary"),
    ],
    tests: [
      "uuidv7-apply-pg",
      "number-reads-pg",
      "numeric-non-finite*",
      "bigint-range-pg",
      "*-number-bigint-pg",
      "explain-bigint-pg",
      "time-*",
      "timestamp-zone-pg",
      "interval-*",
      "boolean-input",
      "decode-*",
      "codec-messages-pg",
      "bytea-output-pg",
      "array-dims-pg",
      "in-list-*",
      "network-mapped*",
      "pg-codecs*",
      "pg-columns",
      "pg-keys",
      "pg-schema",
      "postgres-range",
      "range-object-bounds",
      "okid*",
      "client-id",
      "versioned-sortable*",
      "server-text-pg",
      "min-postgres",
    ],
    pages: [
      "schema/{columns,codecs-and-row-types,number-columns,time-columns,text-columns,binary-json-id-columns,postgres-specific-columns,range-types,composite-types,enums-arrays-picklists}.mdx",
    ],
  },
  {
    name: "reads",
    owns: [
      runtime(
        "predicate,sort,sort-bind,order-relation,page,include,aggregate,bucket-group,distinct,result-name,served-by,tree,paths,presets,preset-stack,computed,operator-sql,window,sql-fragment,raw,read-stream,limits,param-limit,plan,exposure,trait-read",
      ),
      "src/dialects/pg/{where,lower,filters,filter-parse,operators,operator-fit,relations,through,path-types,path-endpoint,path-sql,preset,computed-sql,computed-types,morph,integer}.ts",
      "src/dialects/pg/{expr,ops}/**",
    ],
    tests: [
      "pg-read",
      "pg-rows",
      "pg-operators",
      "pg-bundle",
      "where-*",
      "filters-parse",
      "filter-name-clash-pg",
      "distinct-pg",
      "count-*",
      "aggregate-*",
      "named-aggregates-pg",
      "having-pg",
      "page-*",
      "nulls-order-pg",
      "order-relation-pg",
      "stream-*",
      "relations-*",
      "morph*",
      "include-*",
      "tree-*",
      "presets*",
      "computed*",
      "expr-*",
      "operator-cache-key",
      "operator-key-collision",
      "collation-pg",
      "buckets-pg",
      "topn-windows-pg",
      "raw-typed*",
      "raw-scan",
      "raw-sql-paths",
      "sql-fragment*",
      "sql-lane*",
      "param-*",
      "limits*",
      "optional-read",
      "lower-result-pg",
      "plan-key-statement",
      "closed-read-options",
      "composite-range-values",
      "statements.shape",
      "wire-counts-pg",
      "option-matrix",
      "one-spelling",
      "one-word",
      "closed-values*",
      "closed-runtime-*",
      "closed-definition-*",
      "honest-calls",
    ],
    pages: ["queries/**", "guides/paginate.mdx", "schema/relations.mdx"],
    examples: true,
  },
  {
    name: "writes",
    owns: [
      runtime("write,conflict,safety-hook,hookm,sync"),
      "src/runtime/safety/**",
      adapter("batch"),
    ],
    tests: [
      "composition/*",
      "pg-write",
      "write-*",
      "insert-*",
      "claim*",
      "first-or-create-pg",
      "returning-forms-pg",
      "safety*",
      "supplied-id-allow",
      "sensitive-*",
      "reserved-columns-pg",
      "queue-rescue-pg",
      "conflict-message",
      "okm1120-*",
      "raw-sync*",
      "tree-sync",
      "tree-sync-pg",
      "gate-sensitivity",
      "class-guard-*",
      "sanitize-*",
    ],
    pages: ["queries/guard-calls.mdx", "guides/queues-leases.mdx", "concepts/the-safety-model.mdx"],
    examples: true,
  },
  {
    name: "validate",
    owns: ["src/runtime/validate/**"],
    tests: [
      "validate*",
      "input-objects-pg",
      "default-validation",
      "field-exposure",
      "hidden-column*",
      "include-hidden",
    ],
    pages: ["queries/request-filters.mdx", "schema/validation.mdx"],
  },
  {
    name: "search-and-extensions",
    owns: [
      dialect("search"),
      "src/dialects/pg/{search-language,search-slot,search-ddl,search-stand-in}.ts",
      "src/contracts/catalog/search-language.ts",
      migrate("search-language-plan"),
      "src/dialects/pg/ext/**",
      "src/dialects/pg/ops/{search-query,matches,headline,relevance}.ts",
      runtime("text-search"),
      migrate("ext,ext-surface,extensions"),
    ],
    tests: [
      "search*",
      "pgvector*",
      "pglite-pgvector",
      "pglite-extensions",
      "trait-search-pg",
      "ext-*",
      "extension*",
      "reporting-*",
    ],
    pages: ["queries/search-and-trees.mdx", "schema/extensions.mdx", "schema/search-languages.mdx"],
  },
  {
    name: "traits-and-archive",
    owns: [
      runtime("archive,archive-handle,archive-rules"),
      "src/runtime/traits/**",
      dialect("archive-bind,trait,series-slot,series-counter"),
      migrate("series-doctor,series-plan"),
    ],
    tests: ["closed-definition-*", "archive*", "trait*", "traits*", "lazy-table-handles"],
    pages: ["guides/soft-delete.mdx", "schema/traits*.mdx"],
  },
  {
    name: "views-and-functions",
    owns: ["src/dialects/pg/{view,fn,event,seq}/**", dialect("qualifier"), runtime("procedure")],
    tests: [
      "view*",
      "views*",
      "typed-views-pg",
      "routines*",
      "procedures*",
      "fn-call",
      "function-parallel-pg",
      "event-triggers*",
      "builder-fn-pg",
    ],
    pages: ["schema/{views,functions,procedures,triggers,event-triggers}.mdx"],
  },
  {
    name: "partitions",
    owns: [
      dialect("partition,partition-compile,partition-index,partition-sql"),
      migrate("leftover-index,partition-cmd,partition-maintain,partition-probe"),
    ],
    tests: ["feature-values*", "partition*", "partitions*"],
    pages: ["schema/partitions.mdx"],
  },
  {
    name: "watch-and-listen",
    owns: [
      "src/runtime/{watch,listen}*.ts",
      "src/runtime/pg/{watch,listen}.ts",
      adapter("watch"),
      "src/dialects/pg/watch-*.ts",
      migrate("doctor-watch"),
    ],
    tests: [
      "feature-values*",
      "watch*",
      "listen*",
      "arm-listen",
      "subscriber-pg",
      "mark-gap",
      "listener-pressure-pg",
    ],
    pages: ["queries/watch.mdx"],
  },
  {
    name: "topology-and-replicas",
    owns: ["src/runtime/topology.ts", "src/runtime/pg/topology.ts"],
    tests: ["topology*", "replica-*", "replication", "routing", "selection", "consistency"],
    pages: ["operate/replicas-and-topology.mdx", "operate/target.mdx"],
  },
  {
    name: "named-and-pooler",
    owns: [
      "src/runtime/named.ts",
      "src/runtime/pg/named.ts",
      adapter("bunsql-named,bunsql-shared,named-gate,search-path"),
      dialect("pooler-url"),
      migrate("pooler,pooler-probe,recycle-named"),
    ],
    tests: ["named-*", "bunsql-named*", "pooler-*", "*-pooler-pg", "statement-fingerprint"],
    pages: ["operate/drivers.mdx"],
    pooler: true,
  },
  {
    name: "batch-and-transactions",
    owns: [
      runtime("tx,tx-outcome,tx-probe,transaction,batch,lock,lock-mode,discard,inflight"),
      adapter("batch,pg-unit,reserved,drain,cursor"),
      "src/runtime/pg/lock.ts",
      dialect("raw-lock"),
    ],
    tests: [
      "composition/*",
      "tx*",
      "batch-*",
      "expect-tx-pg",
      "commit-cleanup-pg",
      "reserved-release-pg",
      "reserved-batch-pg",
      "reserved-reset",
      "idle-in-transaction-pg",
      "read-unit-pg",
      "raw-lock-isolation-pg",
      "lost-classify-pg",
      "write-unsent-pg",
      "write-connection-lost-pg",
    ],
    pages: ["queries/transactions.mdx"],
  },
  {
    name: "connections",
    owns: [
      "src/adapters/{capabilities,error,failure,lazy-errors}.ts",
      adapter("outcome,idle-ms,startup-client,no-inflight-timeout,session,session-extra"),
      "src/contracts/{driver,connection,connection-text,closed-client}.ts",
      dialect("connect-failure"),
      runtime("connection-url,server-check,observe-emit,catalog-cache"),
    ],
    tests: [
      "rls-guards-pg",
      "timestamp-zone-pg",
      "write-unsent-pg",
      "pglite-pgvector",
      "driver-*",
      "connect-*",
      "connection-*",
      "client-close",
      "close-dead-peer-pg",
      "closed-client-code-pg",
      "closed-loop-ports",
      "error",
      "error-suite",
      "error-brand",
      "error-call-site",
      "adapter-rejection-order",
      "read-sql-failure-pg",
      "compatibility*",
      "tls-pg",
      "acquire-timeout-pg",
      "pool-idle-timeout-pg",
      "inflight-timeout",
      "cancel-closes-connection-pg",
      "early-close",
      "idle-socket-dead-pg",
      "deferred-pool",
      "startup-compat-pg",
      "open-idle",
      "derived-dispose-pg",
      "call-kinds",
      "operation-class",
      "escape-hatch-text",
      "http-error-bodies",
      "harness",
    ],
    pages: [
      "operate/connect.mdx",
      "operate/drivers.mdx",
      "operate/startup-check.mdx",
      "operate/tls.mdx",
    ],
  },
  {
    name: "driver-postgresjs",
    owns: [adapter("postgresjs,postgres-extra"), "src/runtime/pg/postgresjs.ts"],
    tests: [
      "adapter-rejection-order",
      "decode-frames-pg",
      "postgresjs-*",
      "postgres-close-wait-pg",
      "postgres-kill-storm-pg",
      "driver-suite",
    ],
    examples: true,
  },
  {
    name: "driver-pg",
    owns: [adapter("nodepostgres,nodepostgres-extra"), "src/runtime/pg/pg.ts"],
    tests: ["driver-suite", "driver-storm-pg", "connect-features-pg", "named-adapters-pg"],
  },
  {
    name: "driver-bun",
    owns: ["src/adapters/pg/bun*.ts", "src/runtime/pg/bun.ts"],
    tests: [
      "advisory-lock-wait-pg",
      "scoped-commit-clear-pg",
      "tx-cancel-wait-pg",
      "reserved-release-pg",
      "bun-*",
      "bunsql-*",
      "driver-suite",
    ],
  },
  {
    name: "driver-neon",
    owns: ["src/adapters/pg/neon*.ts", "src/runtime/pg/neon*.ts"],
    tests: ["neon*"],
    examples: true,
  },
  {
    name: "driver-pglite",
    owns: ["src/adapters/pg/pglite*.ts", "src/runtime/pg/pglite.ts"],
    tests: ["pglite*", "driver-suite"],
  },
  {
    name: "observability",
    owns: [
      "src/runtime/{observe,observe-keys,observe-query,observe-types,otel}.ts",
      "src/runtime/warnings/**",
    ],
    tests: ["inspect-explain-redact-pg", "observe*", "otel", "warnings*"],
    pages: ["operate/observability.mdx"],
  },
  {
    name: "testing-tool",
    owns: ["src/tooling/testing/**"],
    tests: ["testing*"],
    pages: ["operate/testing.mdx"],
  },
  {
    name: "package",
    owns: [
      "package.json",
      "bun.lock",
      "tsconfig*.json",
      "bunfig.toml",
      ".bun-version",
      "schemas/**",
      "skills/**",
    ],
    tests: [
      "engine-version",
      "api-surface",
      "export-shake",
      "package",
      "package.*",
      "packed-*",
      "quickstart",
      "release-gate",
      "release-flow",
      "verify-release",
      "provenance",
      "specifiers",
      "pack-*",
      "size-*",
      "ts-range",
      "connect-bundle",
      "catalog-workers-entry",
      "dead-exports",
      "duplicates",
      "import-once",
      "frameworks-examples-sync",
      "recipes",
      "ci-tier",
      "ci-driver-floor",
      "bun-floor",
    ],
  },
  {
    name: "repo-docs",
    owns: ["docs/**", "README.md", "changelog.md"],
    tests: ["decisions", "dm-coverage", "docs-capabilities", "docs-hygiene", "docs-support"],
  },
  {
    name: "handbook",
    owns: ["site/content/**"],
    tests: [
      "docs-*",
      "decisions",
      "dm-coverage",
      "handbook-*",
      "wave2a-docs*",
      "guides-docs-pg",
      "start-docs-pg",
      "lock-wait-docs-pg",
    ],
  },
  {
    name: "reference-app",
    owns: ["packages/reference-app/**"],
    tests: ["packages/reference-app/**/*.test.ts"],
  },
  {
    name: "ci-scripts",
    owns: ["scripts/**", ".github/**"],
    tests: ["perf-suites", "scripts/**/*.test.ts"],
  },
];

/** A test pattern, as a glob over repository paths. */
export function testPattern(pattern: string): string {
  return /^(?:tests|packages|scripts)\//.test(pattern) ? pattern : `tests/${pattern}.test.ts`;
}

const globs = new Map<string, Bun.Glob>();

/** Whether a path matches any of the patterns. */
export function matches(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => {
    let glob = globs.get(pattern);
    if (glob === undefined) globs.set(pattern, (glob = new Bun.Glob(pattern)));
    return glob.match(path);
  });
}

/** Whether a test file is one of the patterns. */
export function testMatches(patterns: readonly string[], file: string): boolean {
  return matches(patterns.map(testPattern), file);
}

/** The areas that own a path. */
export function owners(path: string): readonly Area[] {
  return AREAS.filter((area) => matches(area.owns, path));
}

/** Specifiers a file loads at runtime, relative ones only are followed. */
const SPECIFIER =
  /(?:^|[\s;}])(?:import|export)(?!\s+type\s)(?:[\s\w{},*$]*?\sfrom\s*|\s*\(\s*|\s+)["'](\.[^"']+)["']/g;

/**
 * The test files that name each module in an import of their own. A worker or helper beside them
 * is not followed.
 *
 * @param root - Repository root
 * @param files - Files to read
 * @returns Module path to the files that import it
 */
export function directImporters(
  root: string,
  files: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const importers = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    for (const match of source.matchAll(SPECIFIER)) {
      const target = relative(root, join(root, dirname(file), match[1]!))
        .split(sep)
        .join("/")
        .replace(/\.js$/, ".ts");
      const list = importers.get(target) ?? [];
      if (!list.includes(file)) importers.set(target, [...list, file]);
    }
  }
  return importers;
}

/**
 * Every file under `src/`.
 *
 * @param root - Repository root
 * @returns Paths from the repository root, sorted
 */
export function sourceFiles(root: string): readonly string[] {
  return readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

/**
 * The handbook pages, from `site/content/docs/`.
 *
 * @param root - Repository root
 * @returns Page paths, sorted
 */
export function handbookPages(root: string): readonly string[] {
  return [...new Bun.Glob("**/*.mdx").scanSync({ cwd: join(root, "site/content/docs") })]
    .map((page) => page.split(sep).join("/"))
    .sort();
}

/** `a.{b,c}` as `a.b` and `a.c`, so that one dead name in a list is seen. */
function alternatives(pattern: string): readonly string[] {
  const list = /\{([^{}]*)\}/.exec(pattern);
  if (list === null) return [pattern];
  const head = pattern.slice(0, list.index);
  const tail = pattern.slice(list.index + list[0].length);
  return list[1]!.split(",").flatMap((name) => alternatives(`${head}${name}${tail}`));
}

/**
 * Every file git knows or would add.
 *
 * @param root - Repository root
 * @returns Paths from the repository root
 */
export function repoFiles(root: string): readonly string[] {
  const { stdout, exitCode } = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root },
  );
  if (exitCode !== 0) throw new Error("ci-areas: git ls-files failed");
  return stdout.toString().split("\0").filter(Boolean);
}

/**
 * What is wrong with the map.
 *
 * @param tests - Discovered test files
 * @param sources - Files under `src/`
 * @param pages - Handbook pages
 * @param files - Every file of the repository, which `owns` and `HUBS` name
 * @returns One line per problem, saying what to add or remove
 */
export function areaProblems(
  tests: readonly string[],
  sources: readonly string[],
  pages: readonly string[],
  files: readonly string[],
): readonly string[] {
  const problems: string[] = [];
  const patterns = [...CORE_TESTS, ...AREAS.flatMap((area) => area.tests)].map(testPattern);
  for (const file of tests) {
    if (!matches(patterns, file)) {
      problems.push(
        `${file}: in no area. Add it to the \`tests\` of the area it is about in scripts/ci-areas.ts.`,
      );
    }
  }
  for (const file of sources) {
    if (owners(file).length === 0 && !matches(HUBS, file)) {
      problems.push(
        `${file}: no area owns it. Add it to the \`owns\` of an area in scripts/ci-areas.ts, or to HUBS when every area uses it.`,
      );
    }
  }
  const named: readonly (readonly [string, readonly string[], readonly string[]])[] = [
    ["CORE_TESTS", CORE_TESTS.map(testPattern), tests],
    ["HUBS", HUBS, files],
    ...AREAS.flatMap((area) => [
      [`${area.name} owns`, area.owns, files] as const,
      [`${area.name} tests`, area.tests.map(testPattern), tests] as const,
      [`${area.name} pages`, area.pages ?? [], pages] as const,
    ]),
  ];
  for (const [where, list, universe] of named) {
    for (const pattern of list.flatMap(alternatives)) {
      if (!universe.some((file) => matches([pattern], file))) {
        problems.push(`${where}: ${pattern} matches no file. Remove it from scripts/ci-areas.ts.`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const { discoverTestFiles } = await import("./postgres-suite.js");
  const { repoRoot } = await import("./root.js");
  const root = repoRoot();
  const tests = discoverTestFiles(root);
  const sources = sourceFiles(root);
  const problems = areaProblems(tests, sources, handbookPages(root), repoFiles(root));
  for (const problem of problems) console.error(`ci-areas: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(
    `ci-areas: ${String(AREAS.length)} areas hold ${String(tests.length)} test files and ${String(sources.length)} source files`,
  );
}
