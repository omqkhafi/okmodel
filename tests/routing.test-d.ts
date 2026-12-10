/**
 * `using` exists on a topology client only.
 *
 * A string or pool client has no such member. A derived client has no `close`
 * and no `using`.
 */

import { expectTypeOf } from "expect-type";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/pglite.js";
import {
  Consistency,
  type ReplicaCandidate,
  type TopologyRouting,
} from "../src/runtime/topology.js";
import { topology } from "../src/runtime/pg/topology.js";

const notes = table("notes", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });

type Has<T, K extends string> = K extends keyof T ? true : false;

void (async () => {
  const plain = await connect("memory://plain", { schema: app });
  expectTypeOf<Has<typeof plain, "using">>().toEqualTypeOf<false>();
  void plain.notes.find({ limit: 1, route: "primary" });
  void plain.notes.find({ limit: 1, route: "replica" });

  const routed = await connect(
    topology({ primary: "memory://primary", replicas: ["memory://east"] }),
    { schema: app },
  );
  expectTypeOf<Has<typeof routed, "using">>().toEqualTypeOf<true>();
  const scoped = routed.using("replica");
  expectTypeOf<Has<typeof scoped, "close">>().toEqualTypeOf<false>();
  expectTypeOf<Has<typeof scoped, "using">>().toEqualTypeOf<false>();
  expectTypeOf<Has<typeof scoped, "notes">>().toEqualTypeOf<true>();

  await connect(
    topology({
      primary: "memory://primary",
      replicas: [{ url: "memory://east", weight: 2, name: "east" }],
      routing: {
        select(candidates, ctx) {
          expectTypeOf(candidates).toEqualTypeOf<readonly ReplicaCandidate[]>();
          expectTypeOf(ctx).toEqualTypeOf<{ readonly op: "read" }>();
          const candidate = candidates[0];
          if (candidate === undefined) return "east";
          expectTypeOf(candidate.name).toEqualTypeOf<string>();
          expectTypeOf(candidate.weight).toEqualTypeOf<number>();
          expectTypeOf(candidate.inflight).toEqualTypeOf<number>();
          expectTypeOf(candidate.latencyMs).toEqualTypeOf<number | null>();
          expectTypeOf(candidate.lag).toEqualTypeOf<number | null>();
          return candidate;
        },
      },
    }),
    {
      schema: app,
    },
  );
});

type SelectChoice = NonNullable<TopologyRouting["select"]>;
type ConsistencyChoice = NonNullable<TopologyRouting["consistency"]>;
type MaxLag = NonNullable<TopologyRouting["maxLag"]>;

// @ts-expect-error an unknown strategy name is not a select option
const badName: SelectChoice = "first";
void badName;

// @ts-expect-error select is a member of Select or a function
const badType: SelectChoice = 1;
void badType;

expectTypeOf<MaxLag>().toEqualTypeOf<string>();

const session: ConsistencyChoice = Consistency.session;
const eventual: ConsistencyChoice = Consistency.eventual;
const lag: MaxLag = "5s";
void session;
void eventual;
void lag;

// @ts-expect-error consistency is session or eventual
const badConsistency: Consistency = "linear";
void badConsistency;

// @ts-expect-error maxLag is a string, so a bare number is not a unit
const badLag: MaxLag = 5;
void badLag;
