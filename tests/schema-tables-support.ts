/**
 * Apps and the capture the `schemaTables` and `filtersJsonSchema` tests share.
 *
 * `capture` runs every field against every operator and every target through
 * `validators(app).<table>.filters(spec)`. The golden file next to the tests holds what the base
 * (5d6db990) printed, so the tests prove the new writer says the same.
 */

import { createHash } from "node:crypto";

import { one, schema, t, table } from "../src/dialects/pg/index.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import { trait } from "../src/runtime/traits/index.js";
import { timestamps } from "../src/runtime/traits/index.js";
import type { FilterSpec } from "../src/dialects/pg/table.js";
import { filtersJsonSchema, validators, type TablesInput } from "../src/runtime/validate/index.js";

export const TARGETS = ["draft-2020-12", "draft-07", "openapi-3.0"] as const;

export const OPS = [
  "eq",
  "in",
  "inList",
  "notIn",
  "lt",
  "lte",
  "gt",
  "gte",
  "between",
  "startsWith",
  "endsWith",
  "contains",
  "like",
  "ilike",
  "not",
  "containedBy",
  "overlaps",
  "hasKey",
  "hasAnyKey",
] as const;

const vec = pgvector();

const owners = table("owners", {
  id: t.text().primaryKey(),
  name: t.text(),
  age: t.integer().nullable(),
  secretNote: t.text().hidden().nullable(),
});

const notes = table(
  "notes",
  {
    id: t.uuid().primaryKey(),
    title: t.text().sqlName("headline"),
    code: t.varchar(12).nullable(),
    rank: t.integer(),
    small: t.smallint(),
    score: t.real().nullable(),
    ratio: t.double().nullable(),
    active: t.boolean().default(true),
    price: t.numeric(8, 2),
    big: t.bigint(),
    meta: t.jsonb().nullable(),
    tags: t.text().array().nullable(),
    status: t.enum("note_status", ["open", "done"]),
    dueAt: t.timestamptz().nullable(),
    day: t.date().nullable(),
    body: t.tsvector(),
    embedding: vec.vector(3).nullable(),
    secret: t.text().hidden().nullable(),
    lookup: t.text().hidden({ filterable: true }).nullable(),
    token: t.text().sensitive().nullable(),
    ownerId: t.text().references("owners"),
  },
  { relations: { owner: one("owners", "ownerId") }, sqlName: "note_rows" },
);

/** Casing, a SQL-name override, a table whose SQL name differs from its key. */
export const main = schema({
  casing: "snake",
  tables: [notes, owners],
  extensions: [vec],
});

const ledger = table("ledger", {
  id: t.bigint().primaryKey(),
  total: t.numeric(10, 2),
  fee: t.numeric(),
  hits: t.bigint().nullable(),
  label: t.text(),
});

/** `defaults: { bigint, numeric }` is "number" (bug 1). */
export const numbers = schema({
  defaults: { bigint: "number", numeric: "number" },
  tables: [ledger],
});

const audited = trait("audited", {
  fields: { auditNote: t.text().hidden().nullable(), auditBy: t.text().nullable() },
});

const jobs = table("jobs", { id: t.integer().primaryKey(), name: t.text() });
const tagged = table(
  "tagged",
  { id: t.integer().primaryKey(), jobId: t.integer().references("jobs") },
  {
    relations: { job: one("jobs", "jobId") },
  },
);

/** A trait adds a hidden column, and `timestamps()` adds columns with defaults (bugs 2 and 3). */
export const traited = schema({
  traits: [audited, timestamps()],
  tables: [jobs, tagged],
});

/** Every app under its name, for the tests. */
export const APPS = { main, numbers, traited } as const;

type Anyvalidators = Record<string, { filters(spec: unknown): Record<string, unknown> }>;

/** Writes one filters JSON Schema: through `validators(app)`, or through a facts value. */
export type Maker = (name: string, spec: unknown, target: string) => unknown;

/** Today's path: `validators(app).<table>.filters(spec).jsonSchema(target)`. */
export function viaValidators(app: object): Maker {
  const shapes = validators(app as never) as unknown as Anyvalidators;
  return (name, spec, target) => filtersOf(shapes, name, spec).jsonSchema(target);
}

/** The pure path: `filtersJsonSchema(tables, table, spec, { target })`. */
export function viaFacts(tables: TablesInput): Maker {
  return (name, spec, target) => filtersJsonSchema(tables, name, spec as FilterSpec, { target });
}

/**
 * One entry per table, field, operator, and target.
 *
 * The key is `table.field.op.target`. The value is the JSON Schema, or `error:<code>` when the
 * call threw.
 */
export function capture(app: object, make: Maker = viaValidators(app)): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  const model = (app as { model: Record<string, { columns: { field: string }[] }> }).model;
  for (const name of Object.keys(model)) {
    const fields = model[name]?.columns.map((column) => column.field) ?? [];
    for (const field of fields) {
      for (const op of OPS) {
        for (const target of TARGETS) {
          found[`${name}.${field}.${op}.${target}`] = attempt(() =>
            make(name, { allow: { [field]: [op] } }, target),
          );
        }
      }
      found[`${name}.${field}.all.draft-2020-12`] = attempt(() =>
        make(name, { allow: { [field]: [...OPS] } }, "draft-2020-12"),
      );
      found[`${name}.${field}.sort`] = attempt(() =>
        make(name, { sort: [field] }, "draft-2020-12"),
      );
      found[`${name}.${field}.noop`] = attempt(() =>
        make(name, { allow: { [field]: [] } }, "draft-2020-12"),
      );
    }
  }
  return found;
}

/** Specs the field-by-field walk does not reach: relations, page parameters, bad operators. */
export function captureSpecs(
  app: object,
  cases: Record<string, [string, unknown]>,
  make: Maker = viaValidators(app),
): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  for (const [label, [name, spec]] of Object.entries(cases)) {
    for (const target of TARGETS) {
      found[`${label}.${target}`] = attempt(() => make(name, spec, target));
    }
  }
  return found;
}

export const SPEC_CASES: Record<string, Record<string, [string, unknown]>> = {
  main: {
    relation: ["notes", { relations: { owner: ["name", "age"] } }],
    relationHidden: ["notes", { relations: { owner: ["secretNote"] } }],
    relationUnknownField: ["notes", { relations: { owner: ["nope"] } }],
    relationUnknownName: ["notes", { relations: { nope: ["name"] } }],
    fullSpec: [
      "notes",
      {
        allow: { title: ["eq", "startsWith"], rank: ["between"], dueAt: ["gt"] },
        sort: ["title", "rank"],
        relations: { owner: ["name"] },
      },
    ],
    hiddenAllow: ["notes", { allow: { secret: ["eq"] } }],
    hiddenSort: ["notes", { sort: ["secret"] }],
    filterableHidden: ["notes", { allow: { lookup: ["eq"] }, sort: ["lookup"] }],
    pageLimit: ["notes", { allow: { limit: ["eq"] } }],
    pageAfter: ["notes", { allow: { after: ["eq"] } }],
    pageSort: ["notes", { allow: { sort: ["eq"] }, sort: ["rank"] }],
    pageSortEmpty: ["notes", { allow: { sort: ["eq"] } }],
    badOperator: ["notes", { allow: { title: ["nope"] } }],
    closed: ["notes", { allow: {}, extra: 1 }],
    unknownField: ["notes", { allow: { nope: ["eq"] } }],
    empty: ["notes", {}],
  },
  traited: {
    traitHidden: ["jobs", { allow: { auditNote: ["eq"] } }],
    traitHiddenSort: ["jobs", { sort: ["auditNote"] }],
    traitPlain: ["jobs", { allow: { auditBy: ["eq", "startsWith"], createdAt: ["gt"] } }],
    traitRelation: ["tagged", { relations: { job: ["auditNote"] } }],
    traitRelationPlain: ["tagged", { relations: { job: ["name", "auditBy"] } }],
  },
};

function filtersOf(shapes: Anyvalidators, name: string, spec: unknown) {
  const entry = shapes[name];
  if (entry === undefined) throw new Error(`no table ${name}`);
  return entry.filters(spec) as { jsonSchema(target: string): unknown };
}

function attempt(run: () => unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(run())) as unknown;
  } catch (error) {
    const code = (error as { code?: string }).code ?? "throw";
    return `error:${code}`;
  }
}

/**
 * The golden file: the digest of each distinct result once, and per app the pool index of each
 * case in capture order. A digest keeps the file small. A mismatch prints the live value.
 */
export type Golden = {
  readonly pool: readonly string[];
  readonly apps: Readonly<Record<string, readonly number[]>>;
};

/** Every case of every app, in capture order. */
export function captureAll(
  maker: (app: object) => Maker = viaValidators,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, app] of Object.entries(APPS)) {
    const make = maker(app);
    out[name] = { ...capture(app, make), ...captureSpecs(app, SPEC_CASES[name] ?? {}, make) };
  }
  return out;
}

/** Packs captured cases into a {@link Golden}. */
export function pack(all: Record<string, Record<string, unknown>>): Golden {
  const pool: string[] = [];
  const index = new Map<string, number>();
  const apps: Record<string, number[]> = {};
  for (const [name, cases] of Object.entries(all)) {
    apps[name] = Object.values(cases).map((value) => {
      const text = digest(value);
      let at = index.get(text);
      if (at === undefined) {
        at = pool.length;
        pool.push(text);
        index.set(text, at);
      }
      return at;
    });
  }
  return { pool, apps };
}

/** Twelve hex characters of the SHA-1 of a result's JSON. */
export function digest(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}

/** Reads a {@link Golden} back as the digest of each case, keyed like the live capture of the app. */
export function unpack(
  golden: Golden,
  app: string,
  keys: readonly string[],
): Record<string, string> {
  const at = golden.apps[app] ?? [];
  if (at.length !== keys.length) {
    throw new Error(`golden for ${app} has ${at.length} cases, not ${keys.length}`);
  }
  return Object.fromEntries(keys.map((key, i) => [key, golden.pool[at[i] ?? 0] ?? ""]));
}
