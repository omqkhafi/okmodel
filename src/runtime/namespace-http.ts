/**
 * The refusal Neon over HTTP gives a catalog in a non-public namespace.
 *
 * Loaded only when that case happens, so no driver carries the text.
 */

import { OkmError } from "../contracts/error.js";
import { quoteSchema } from "./namespace.js";

/**
 * Refusal for a driver that cannot keep a session search path.
 *
 * Neon over HTTP sends each statement as its own request, so no setting
 * outlives it. A catalog in a non-public namespace cannot be reached that way.
 *
 * @param namespace - Recorded catalog schema, not `public`
 * @returns The refusal
 */
export function httpNamespaceRefusal(namespace: string): OkmError {
  const quoted = quoteSchema(namespace);
  return new OkmError(
    "OKM1804",
    `The catalog namespace is ${quoted}, and Neon over HTTP cannot keep a search path: every statement is its own request.`,
    {
      fix: {
        summary: `Connect with transport: Neon.ws from "okmodel/pg/neon", or use a driver that keeps a session.`,
      },
    },
  );
}
