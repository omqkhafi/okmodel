/** The OKM1712 `login-writable` fix is SQL the answering server parses: PostgreSQL 15 has no `INHERIT` grant option. */

import { expect, test } from "bun:test";

import { ReadOnlyRoleError, readOnlyState } from "../src/runtime/session/read-only-check.js";

/** The startup row of a console whose login can write, on a server of `version`. */
function refusal(version: string): ReadOnlyRoleError {
  const row = ["false", "false", "false", "false", "false", "false", "", "docs (insert)"];
  try {
    readOnlyState(undefined, {}).assert([...row, "false", "false", version], "primary");
  } catch (error) {
    if (error instanceof ReadOnlyRoleError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const LEAD =
  "Revoke the write privileges named from the login and PUBLIC. Grant a writing role to the login with no inheritance: ";

test("OKM1712 on PostgreSQL 15 says alter role noinherit, and a grant with no option", () => {
  expect(refusal("150010").fix?.summary).toBe(
    `${LEAD}alter role <login> noinherit, then grant <role> to <login>.`,
  );
});

test("OKM1712 on PostgreSQL 16 and later says grant with inherit false", () => {
  for (const version of ["160000", "180001"]) {
    expect(refusal(version).fix?.summary).toBe(
      `${LEAD}grant <role> to <login> with inherit false.`,
    );
  }
});
