/**
 * The 0.11 spellings of connect and client features do not type-check, and the
 * values that replace them do.
 */

import { Select } from "../src/runtime/topology.js";
import { expectTypeOf } from "expect-type";

import { guarded } from "../src/contracts/calls.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { named } from "../src/runtime/pg/named.js";
import { topology } from "../src/runtime/pg/topology.js";
import { queryObserver, writeObserver } from "../src/runtime/observe.js";
import type { Connected } from "../src/runtime/types.js";

const notes = table("notes", { id: t.text().primaryKey(), body: t.text() });
const app = schema({ casing: "snake", tables: [notes] });
const url = "postgres://localhost/app";

// The values.
const plain = connect(url, { schema: app });
expectTypeOf(plain).toEqualTypeOf<Connected<typeof app>>();
void connect(url, { schema: app, prepared: named() });
void connect(url, { schema: app, prepared: named({ max: 2 }) });
// @ts-expect-error leave prepared out for the unnamed protocol
void connect(url, { schema: app, prepared: "unnamed" });
// @ts-expect-error false is not a spelling of off
void connect(url, { schema: app, prepared: false });
void connect(url, { schema: app, onWrite: writeObserver({ onEvent: () => undefined }) });
void connect(url, { schema: app, onQuery: queryObserver({ query: () => undefined }) });
void connect(topology({ primary: url, replicas: [url], routing: { select: Select.roundRobin } }), {
  schema: app,
  onRoute: () => undefined,
});
expectTypeOf(plain.use(guarded(() => undefined))).toEqualTypeOf<typeof plain>();

// The 0.11 forms.
// @ts-expect-error a primary and replicas is topology({ primary, replicas })
void connect({ primary: url, replicas: [url] }, { schema: app });
// @ts-expect-error routing lives inside topology()
void connect(url, { schema: app, routing: { probe: "1s" } });
// @ts-expect-error prepared takes named() or is left out
void connect(url, { schema: app, prepared: "named" });
// @ts-expect-error namedMax is named({ max })
void connect(url, { schema: app, namedMax: 2 });
// @ts-expect-error onRoute is a topology option
void connect(url, { schema: app, onRoute: () => undefined });
// @ts-expect-error a guard is a value passed to db.use
void plain.guarded(() => undefined);
// @ts-expect-error onWrite takes what writeObserver() returns
void connect(url, { schema: app, onWrite: () => undefined });
// @ts-expect-error onQuery takes what queryObserver() returns
void connect(url, { schema: app, onQuery: () => undefined });
// @ts-expect-error a table option is not a client feature
void plain.use({ guard: () => undefined });
