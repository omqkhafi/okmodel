/**
 * Operator variants for the plan-cache tests.
 *
 * A family is one operator shape: one column, one position in `where`, and
 * several operators or operands that compile to different SQL. `pred` is the
 * oracle: plain JavaScript over the seeded row, so no variant's expected rows
 * come from the code under test. `OPERATOR_FILES` is the registry the tests
 * check: a new file under `src/dialects/pg/ops/` fails them until it is covered
 * by a family or named in `EXEMPT` with a reason.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";

import {
  adjacent,
  after,
  and,
  before,
  between,
  containedBy,
  contains,
  endsWith,
  eq,
  every,
  fragment,
  gt,
  gte,
  has,
  hasAnyKey,
  hasKey,
  ilike,
  inList,
  integer,
  int4range,
  isEmpty,
  jsonb,
  like,
  lt,
  lte,
  many,
  matches,
  none,
  not,
  notIn,
  boolean,
  or,
  overlaps,
  path,
  schema,
  startsWith,
  table,
  text,
  tsvector,
} from "../src/dialects/pg/index.js";

/** One seeded row, as the database holds it. */
export type Seed = {
  readonly id: number;
  readonly n: number;
  readonly label: string;
  readonly tags: readonly string[];
  readonly doc: Readonly<Record<string, unknown>>;
  readonly r: readonly [number, number] | null;
  readonly words: readonly string[];
};

/** One operator or operand, and the rows it must return. */
export type Variant = {
  readonly title: string;
  readonly where: Readonly<Record<string, unknown>>;
  readonly pred: (row: Seed) => boolean;
};

/** Variants of one operator shape. */
export type Family = {
  readonly family: string;
  /** Operator names this family compiles, as the helper files name them. */
  readonly covers: readonly string[];
  readonly variants: readonly Variant[];
};

const things = table(
  "things",
  {
    id: integer().primaryKey(),
    n: integer(),
    label: text(),
    tags: text().array(),
    doc: jsonb(),
    r: int4range(),
    body: tsvector(),
    flag: boolean(),
  },
  { relations: { notes: many("notes", "thingId") } },
);

const notes = table("notes", {
  id: integer().primaryKey(),
  thingId: integer().references("things", { onDelete: "cascade" }),
  text: text(),
});

export const app = schema({ casing: "snake", tables: [things, notes] });

const LABELS = ["alpha", "beta", "gamma", "alphabet", "ALPHA", "beta gamma", "50%_off", "delta"];
const TAGS = [["a"], ["a", "b"], ["b", "c"], [], ["c"], ["a", "b", "c"], ["d"], ["a"]];
const RANGES: readonly (readonly [number, number] | null)[] = [
  null,
  [1, 5],
  [5, 9],
  [2, 9],
  [10, 20],
  [1, 3],
  [3, 5],
  [20, 30],
];
const WORDS = [
  ["deploy", "ship"],
  ["deploy"],
  ["ship", "soon"],
  ["other"],
  ["deploy", "soon"],
  [],
  ["ship"],
  ["other", "soon"],
];

/** Eight rows. `n` is the id. */
export const SEEDS: readonly Seed[] = LABELS.map((label, index) => {
  const key = index + 1;
  return {
    id: key,
    n: key,
    label,
    tags: TAGS[index] ?? [],
    doc: {
      k: key % 4,
      s: ["x", "y", "z"][key % 3],
      b: key % 2 === 0,
      ...(key % 2 === 1 ? { odd: true } : {}),
    },
    r: RANGES[index] ?? null,
    words: WORDS[index] ?? [],
  };
});

/** The note texts per thing id. Things 4 to 8 have none. */
const NOTE_TEXTS: Readonly<Record<number, readonly string[]>> = {
  1: ["a", "a"],
  2: ["a", "b"],
  3: ["b"],
};

/** The insert value of a seed. */
export function insertOf(seed: Seed): Record<string, unknown> {
  return {
    id: seed.id,
    n: seed.n,
    label: seed.label,
    tags: [...seed.tags],
    doc: seed.doc,
    r: seed.r === null ? { empty: true } : [seed.r[0], seed.r[1]],
    body: seed.words.map((word, at) => `'${word}':${String(at + 1)}`).join(" "),
    flag: false,
  };
}

/** Rows of `notes`. */
export function noteRows(): readonly Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const [thing, texts] of Object.entries(NOTE_TEXTS)) {
    for (const text of texts) out.push({ id: out.length + 1, thingId: Number(thing), text });
  }
  return out;
}

const on = (field: string, value: unknown): Readonly<Record<string, unknown>> => ({
  [field]: value,
});

type Span = readonly [number, number];

const bounds = (row: Seed): Span | null => row.r;
const meets = (a: Span, b: Span): boolean => a[0] < b[1] && b[0] < a[1];
const elemIn = (value: number): ((row: Seed) => boolean) => {
  return (row) => bounds(row) !== null && bounds(row)![0] <= value && value < bounds(row)![1];
};

function subset(small: Readonly<Record<string, unknown>>, big: Readonly<Record<string, unknown>>) {
  return Object.entries(small).every(([key, value]) => big[key] === value);
}

const seeded = (row: Seed): readonly string[] => row.words;
const texts = (row: Seed): readonly string[] => NOTE_TEXTS[row.id] ?? [];

/** Every family the DB-backed test and the collision test run. */
export const FAMILIES: readonly Family[] = [
  {
    family: "compare",
    covers: ["eq", "gt", "gte", "lt", "lte", "between", "not"],
    variants: [
      { title: "eq(3)", where: on("n", eq(3)), pred: (r) => r.n === 3 },
      { title: "plain 4", where: on("n", 4), pred: (r) => r.n === 4 },
      { title: "gt(5)", where: on("n", gt(5)), pred: (r) => r.n > 5 },
      { title: "gte(7)", where: on("n", gte(7)), pred: (r) => r.n >= 7 },
      { title: "lt(3)", where: on("n", lt(3)), pred: (r) => r.n < 3 },
      { title: "lte(3)", where: on("n", lte(3)), pred: (r) => r.n <= 3 },
      { title: "between(2, 4)", where: on("n", between(2, 4)), pred: (r) => r.n >= 2 && r.n <= 4 },
      { title: "not(eq(3))", where: on("n", not(eq(3))), pred: (r) => r.n !== 3 },
    ],
  },
  {
    family: "text-pattern",
    covers: ["startsWith", "endsWith", "contains", "like", "ilike"],
    variants: [
      {
        title: 'startsWith("alph")',
        where: on("label", startsWith("alph")),
        pred: (r) => r.label.startsWith("alph"),
      },
      {
        title: 'endsWith("a")',
        where: on("label", endsWith("a")),
        pred: (r) => r.label.endsWith("a"),
      },
      {
        title: 'contains("eta")',
        where: on("label", contains("eta")),
        pred: (r) => r.label.includes("eta"),
      },
      {
        title: 'like("%mm%")',
        where: on("label", like("%mm%")),
        pred: (r) => r.label.includes("mm"),
      },
      {
        title: 'ilike("alpha")',
        where: on("label", ilike("alpha")),
        pred: (r) => r.label.toLowerCase() === "alpha",
      },
      {
        title: 'startsWith("50%")',
        where: on("label", startsWith("50%")),
        pred: (r) => r.label.startsWith("50%"),
      },
    ],
  },
  {
    family: "in-list",
    covers: ["inList", "notIn"],
    variants: [
      {
        title: "inList([1, 2])",
        where: on("n", inList([1, 2])),
        pred: (r) => r.n === 1 || r.n === 2,
      },
      { title: "notIn([1, 2])", where: on("n", notIn([1, 2])), pred: (r) => r.n > 2 },
      { title: "inList([])", where: on("n", inList([])), pred: () => false },
      { title: "notIn([])", where: on("n", notIn([])), pred: () => true },
      { title: "inList([1, 2, 3])", where: on("n", inList([1, 2, 3])), pred: (r) => r.n <= 3 },
      { title: "not(inList([]))", where: on("n", not(inList([]))), pred: () => true },
      { title: "not(inList([1]))", where: on("n", not(inList([1]))), pred: (r) => r.n !== 1 },
    ],
  },
  {
    family: "array",
    covers: ["contains", "containedBy", "overlaps"],
    variants: [
      {
        title: 'contains(["a"])',
        where: on("tags", contains(["a"])),
        pred: (r) => r.tags.includes("a"),
      },
      {
        title: 'contains(["a", "b"])',
        where: on("tags", contains(["a", "b"])),
        pred: (r) => r.tags.includes("a") && r.tags.includes("b"),
      },
      {
        title: 'containedBy(["a", "b"])',
        where: on("tags", containedBy(["a", "b"])),
        pred: (r) => r.tags.every((t) => t === "a" || t === "b"),
      },
      {
        title: 'overlaps(["c", "d"])',
        where: on("tags", overlaps(["c", "d"])),
        pred: (r) => r.tags.some((t) => t === "c" || t === "d"),
      },
      {
        title: 'eq(["a"])',
        where: on("tags", eq(["a"])),
        pred: (r) => r.tags.length === 1 && r.tags[0] === "a",
      },
    ],
  },
  {
    family: "jsonb-path",
    covers: ["path", "eq", "gt", "gte", "lt", "lte"],
    variants: [
      {
        title: 'path(["k"], eq(2))',
        where: on("doc", path(["k"], eq(2))),
        pred: (r) => r.doc.k === 2,
      },
      {
        title: 'path(["k"], gt(1))',
        where: on("doc", path(["k"], gt(1))),
        pred: (r) => (r.doc.k as number) > 1,
      },
      {
        title: 'path(["k"], gte(3))',
        where: on("doc", path(["k"], gte(3))),
        pred: (r) => (r.doc.k as number) >= 3,
      },
      {
        title: 'path(["k"], lt(1))',
        where: on("doc", path(["k"], lt(1))),
        pred: (r) => (r.doc.k as number) < 1,
      },
      {
        title: 'path(["k"], lte(1))',
        where: on("doc", path(["k"], lte(1))),
        pred: (r) => (r.doc.k as number) <= 1,
      },
      {
        title: 'path(["s"], eq("y"))',
        where: on("doc", path(["s"], eq("y"))),
        pred: (r) => r.doc.s === "y",
      },
      {
        title: 'path(["s"], gt("x"))',
        where: on("doc", path(["s"], gt("x"))),
        pred: (r) => (r.doc.s as string) > "x",
      },
      {
        title: 'path(["b"], eq(true))',
        where: on("doc", path(["b"], eq(true))),
        pred: (r) => r.doc.b === true,
      },
      {
        title: 'path(["b"], eq(false))',
        where: on("doc", path(["b"], eq(false))),
        pred: (r) => r.doc.b === false,
      },
    ],
  },
  {
    family: "jsonb-contain",
    covers: ["contains", "containedBy"],
    variants: [
      {
        title: "contains({ b: true })",
        where: on("doc", contains({ b: true })),
        pred: (r) => subset({ b: true }, r.doc),
      },
      {
        title: 'contains({ s: "x" })',
        where: on("doc", contains({ s: "x" })),
        pred: (r) => subset({ s: "x" }, r.doc),
      },
      {
        title: 'containedBy({ k: 1, s: "x", b: false, odd: true })',
        where: on("doc", containedBy({ k: 1, s: "x", b: false, odd: true })),
        pred: (r) => subset(r.doc, { k: 1, s: "x", b: false, odd: true }),
      },
    ],
  },
  {
    family: "jsonb-key",
    covers: ["hasKey", "hasAnyKey"],
    variants: [
      { title: 'hasKey("odd")', where: on("doc", hasKey("odd")), pred: (r) => "odd" in r.doc },
      { title: 'hasKey("none")', where: on("doc", hasKey("none")), pred: () => false },
      {
        title: 'hasAnyKey(["odd", "b"])',
        where: on("doc", hasAnyKey(["odd", "b"])),
        pred: () => true,
      },
      {
        title: 'hasAnyKey(["odd", "none"])',
        where: on("doc", hasAnyKey(["odd", "none"])),
        pred: (r) => "odd" in r.doc,
      },
    ],
  },
  {
    family: "range",
    covers: ["contains", "containedBy", "overlaps", "adjacent", "before", "after", "isEmpty"],
    variants: [
      { title: "isEmpty()", where: on("r", isEmpty()), pred: (r) => r.r === null },
      { title: "isEmpty(false)", where: on("r", isEmpty(false)), pred: (r) => r.r !== null },
      { title: "contains(3) as an element", where: on("r", contains(3)), pred: elemIn(3) },
      {
        title: "contains([2, 4]) as a range",
        where: on("r", contains([2, 4])),
        pred: (r) => r.r !== null && r.r[0] <= 2 && 4 <= r.r[1],
      },
      {
        title: "overlaps([4, 6])",
        where: on("r", overlaps([4, 6])),
        pred: (r) => r.r !== null && meets(r.r, [4, 6]),
      },
      {
        title: "containedBy([1, 9])",
        where: on("r", containedBy([1, 9])),
        pred: (r) => r.r === null || (1 <= r.r[0] && r.r[1] <= 9),
      },
      {
        title: "adjacent([5, 10])",
        where: on("r", adjacent([5, 10])),
        pred: (r) => r.r !== null && (r.r[1] === 5 || r.r[0] === 10),
      },
      {
        title: "before([5, 10])",
        where: on("r", before([5, 10])),
        pred: (r) => r.r !== null && r.r[1] <= 5,
      },
      {
        title: "after([5, 10])",
        where: on("r", after([5, 10])),
        pred: (r) => r.r !== null && r.r[0] >= 10,
      },
      {
        title: "plain { overlaps: [4, 6] }",
        where: on("r", { overlaps: [4, 6] }),
        pred: (r) => r.r !== null && meets(r.r, [4, 6]),
      },
      {
        title: "plain { isEmpty: false }",
        where: on("r", { isEmpty: false }),
        pred: (r) => r.r !== null,
      },
    ],
  },
  {
    family: "tsvector",
    covers: ["matches"],
    variants: [
      {
        title: 'matches("deploy")',
        where: on("body", matches("deploy")),
        pred: (r) => seeded(r).includes("deploy"),
      },
      {
        title: 'matches("ship")',
        where: on("body", matches("ship")),
        pred: (r) => seeded(r).includes("ship"),
      },
      {
        title: 'matches("deploy ship", all-words)',
        where: on("body", matches("deploy ship", { match: "all-words" })),
        pred: (r) => seeded(r).includes("deploy") && seeded(r).includes("ship"),
      },
      {
        title: 'matches("deploy | ship", advanced)',
        where: on("body", matches("deploy | ship", { match: "advanced" })),
        pred: (r) => seeded(r).includes("deploy") || seeded(r).includes("ship"),
      },
      {
        title: 'matches("ship soon", phrase)',
        where: on("body", matches("ship soon", { match: "phrase" })),
        pred: (r) => r.id === 3,
      },
      {
        title: 'matches("deploy", simple)',
        where: on("body", matches("deploy", { language: "simple" })),
        pred: (r) => seeded(r).includes("deploy"),
      },
    ],
  },
  {
    family: "composite",
    covers: ["or", "and"],
    variants: [
      {
        title: "or n>6, n<2",
        where: or([{ n: gt(6) }, { n: lt(2) }]) as never,
        pred: (r) => r.n > 6 || r.n < 2,
      },
      {
        title: "or n>6, n<2, n=4",
        where: or([{ n: gt(6) }, { n: lt(2) }, { n: eq(4) }]) as never,
        pred: (r) => r.n > 6 || r.n < 2 || r.n === 4,
      },
      {
        title: 'or n>6, label "beta"',
        where: or([{ n: gt(6) }, { label: "beta" }]) as never,
        pred: (r) => r.n > 6 || r.label === "beta",
      },
      {
        title: "two fields",
        where: { n: gt(2), label: startsWith("a") },
        pred: (r) => r.n > 2 && r.label.startsWith("a"),
      },
      {
        title: "and n>2, n<5",
        where: and([{ n: gt(2) }, { n: lt(5) }]) as never,
        pred: (r) => r.n > 2 && r.n < 5,
      },
    ],
  },
  {
    family: "relation",
    covers: ["has", "none", "every"],
    variants: [
      {
        title: 'has({ text: "a" })',
        where: on("notes", has({ text: "a" })),
        pred: (r) => texts(r).includes("a"),
      },
      {
        title: 'none({ text: "a" })',
        where: on("notes", none({ text: "a" })),
        pred: (r) => !texts(r).includes("a"),
      },
      {
        title: 'every({ text: "a" })',
        where: on("notes", every({ text: "a" })),
        pred: (r) => texts(r).every((t) => t === "a"),
      },
      {
        title: 'has({ text: "b" })',
        where: on("notes", has({ text: "b" })),
        pred: (r) => texts(r).includes("b"),
      },
    ],
  },
  {
    family: "fragment",
    covers: ["fragment"],
    variants: [
      {
        title: "fragment column > 5",
        where: on("n", fragment`${fragment.column} > ${5}`),
        pred: (r) => r.n > 5,
      },
      {
        title: "fragment column < 3",
        where: on("n", fragment`${fragment.column} < ${3}`),
        pred: (r) => r.n < 3,
      },
      {
        title: "fragment column = 4",
        where: on("n", fragment`${fragment.column} = ${4}`),
        pred: (r) => r.n === 4,
      },
    ],
  },
];

/** Files under `ops/` that are not operators, or that never reach a `where`. */
export const EXEMPT: Readonly<Record<string, string>> = {
  "arr-ns": "namespace for the write operators",
  "json-ns": "namespace for the write operators",
  "arr-append": "write operand of update, SQL is never cached",
  "arr-remove": "write operand of update, SQL is never cached",
  "json-set": "write operand of update, SQL is never cached",
  inc: "write operand of update, SQL is never cached",
  bucket: "grouping helper, covered by the aggregate tests",
  window: "window helper, covered by the window tests",
  lane: "raw statement lane, no plan cache",
  "search-query": "operand parser shared by matches and relevance",
  relevance: "orderBy operand, compiled by the collision test",
  headline: "select value, compiled by the search-distance test",
  eq: "covered by compare",
};

/** The operator helper names under `src/dialects/pg/ops/`. */
export function operatorFiles(): readonly string[] {
  const dir = join(import.meta.dir, "..", "src/dialects/pg/ops");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => name.slice(0, -3))
    .sort();
}

/** Ids that satisfy `pred`. */
export function expectedIds(variant: Variant): readonly number[] {
  return SEEDS.filter(variant.pred).map((row) => row.id);
}
