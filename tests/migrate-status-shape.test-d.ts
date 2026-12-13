/**
 * `status()` reports what `apply` would refuse and does not throw it.
 */

import { expectTypeOf } from "expect-type";

import { status, type StatusResult } from "../src/tooling/migrate/index.js";

expectTypeOf<ReturnType<typeof status>>().resolves.toEqualTypeOf<readonly StatusResult[]>();

expectTypeOf<StatusResult["applyRefusal"]>().toEqualTypeOf<
  { readonly code: string; readonly message: string } | undefined
>();

const refused = {
  target: "prod",
  state: {} as StatusResult["state"],
  pending: ["0002_drop:0"],
  applyRefusal: { code: "OKM1850", message: "contract is blocked on protected target prod" },
  text: "",
} satisfies StatusResult;

const open = {
  target: "dev",
  state: {} as StatusResult["state"],
  pending: [],
  text: "",
} satisfies StatusResult;

void refused;
void open;
