import { markdownNotFoundResponse } from "@/lib/not-found-markdown";

export const revalidate = false;

/**
 * Markdown 404. The proxy rewrites an unknown path here, plus that path, when
 * the client gets markdown. The path is route segments because a query string
 * on a proxy rewrite does not reach this handler. Suggestions are the closest
 * handbook paths.
 *
 * @param _request - Unused. The path is the route params.
 * @param context - Catch-all segments
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  return markdownNotFoundResponse(path === undefined || path.length === 0 ? "" : `/${path.join("/")}`);
}
