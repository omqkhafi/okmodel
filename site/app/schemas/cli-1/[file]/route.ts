/**
 * `/schemas/cli-1/<file>.json`: the packaged `okm.cli/1` JSON Schema documents.
 */

import { cliSchemaFiles, readCliSchema } from "@/lib/cli-schemas";

export const revalidate = false;
export const dynamicParams = false;

/**
 * One page for each packaged document.
 */
export function generateStaticParams(): { file: string }[] {
  return cliSchemaFiles().map((file) => ({ file }));
}

/**
 * The document, byte for byte as the package ships it.
 *
 * @param _request - Unused
 * @param context - Route params
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ file: string }> },
): Promise<Response> {
  const { file } = await context.params;
  const bytes = readCliSchema(file);
  if (bytes === undefined) return new Response("Not found\n", { status: 404 });
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/schema+json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
