import { expectTypeOf } from "expect-type";

import { OkmError, type ForbiddenReason, type HttpError } from "../src/contracts/index.js";

declare const error: unknown;

if (error instanceof OkmError) {
  expectTypeOf(error).toEqualTypeOf<OkmError>();
}

if (OkmError.is(error, "unique")) {
  expectTypeOf(error.kind).toEqualTypeOf<"unique">();
}

if (OkmError.is(error, "unique", "users")) {
  expectTypeOf(error.table).toEqualTypeOf<"users">();
  expectTypeOf(error.columns).toEqualTypeOf<readonly string[]>();
}

declare const caught: OkmError;

const matched = caught.match({
  input: (item) => {
    expectTypeOf(item.category).toEqualTypeOf<"input">();
    return item.fields();
  },
  conflict: (item) => {
    expectTypeOf(item.category).toEqualTypeOf<"conflict">();
    return item.fields();
  },
  _: (item) => item.toHttp(),
});

expectTypeOf(matched).toEqualTypeOf<
  Readonly<Record<string, string>> | HttpError<422 | 409 | 404 | 403 | 503 | 500>
>();

// The status is the union of the default codes, so a framework that wants a status union takes it.
declare function respond(status: 422 | 409 | 404 | 403 | 503 | 500 | 400, body: unknown): void;
declare const raised: OkmError;
const plain = raised.toHttp();
expectTypeOf(plain.status).toEqualTypeOf<422 | 409 | 404 | 403 | 503 | 500>();
respond(plain.status, plain.body);
expectTypeOf(plain).toExtend<HttpError>();

// An override passed in adds its codes to the union.
const replaced = raised.toHttp({ input: 400, conflict: 409 });
expectTypeOf(replaced.status).toEqualTypeOf<422 | 409 | 404 | 403 | 503 | 500 | 400>();
respond(replaced.status, replaced.body);

// A status object typed `number` stays `number`: nothing narrower is known.
declare const loose: { readonly input?: number };
expectTypeOf(raised.toHttp(loose).status).toEqualTypeOf<number>();

declare const refusal: OkmError;

// A forbidden reason is one of six words. The base `fieldReason` stays a string.
expectTypeOf<ForbiddenReason>().toEqualTypeOf<
  "privilege" | "policy" | "returning" | "hatch" | "context" | "key"
>();
expectTypeOf(refusal.fieldReason).toEqualTypeOf<string>();
