/**
 * Example modules the worker may import.
 *
 * This stub is what typecheck sees. The site build replaces the file with a
 * switch of dynamic imports, one per marked fence. An id that was not
 * compiled throws. The worker never evaluates a string.
 *
 * @param id - Fence id from the page
 */
export async function loadExample(id: string): Promise<Record<string, unknown>> {
  throw new Error(`This example is not on the page (${id}).`);
}
