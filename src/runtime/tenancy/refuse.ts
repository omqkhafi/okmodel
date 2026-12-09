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
