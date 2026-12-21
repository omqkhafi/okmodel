/**
 * Tenant refusals that carry the fix the registry gives for the code.
 */

import { OkmError } from "../../contracts/error.js";

const FIX = {
  OKM1701: "Open the client with for() and pass the tenant key it names.",
  OKM1704: "Remove the tenant key from the call. The scope sets it.",
  OKM1705: "Drop the reference, or make the referencing table a tenant table.",
  OKM1706: "Put the tenant key first, or leave indexes on so the schema adds it.",
} as const;

/**
 * Throws a tenant refusal.
 *
 * @param code - OKM1701, OKM1704, OKM1705, or OKM1706
 * @param message - What failed
 */
export function refuseTenant(code: keyof typeof FIX, message: string): never {
  throw new OkmError(code, message, { fix: { summary: FIX[code] } });
}

/**
 * Throws OKM1703: an escape hatch the session or the table refuses.
 *
 * It is a `forbidden` error with reason `hatch`. `fields()` has the hatch and, when the
 * session names a kind of caller, that kind. Nothing reached the database.
 *
 * @param message - What was refused
 * @param fix - What to do instead
 * @param fields - `hatch`, and `kind` when the session has one
 * @param table - SQL or TypeScript table name, when the refusal names one
 */
export function refuseHatch(
  message: string,
  fix: string,
  fields: Readonly<Record<string, string>>,
  table?: string,
): never {
  throw new OkmError("OKM1703", message, {
    kind: "forbidden",
    fieldReason: "hatch",
    fields,
    fix: { summary: fix },
    ...(table !== undefined ? { table } : {}),
  });
}
