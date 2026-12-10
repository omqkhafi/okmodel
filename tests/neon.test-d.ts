import type { NeonTransport } from "../src/runtime/pg/neon.js";
import { Neon } from "../src/runtime/pg/neon.js";
import { expectTypeOf } from "expect-type";

expectTypeOf<NeonTransport>().toEqualTypeOf<typeof Neon.http | typeof Neon.ws>();
