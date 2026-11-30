/**
 * URL of the Run worker.
 *
 * `site/scripts/docs-run-prepare.ts` writes the content-hashed value into
 * `run-worker-url.gen.ts` (gitignored) before `next build` and `next dev`.
 * This file stays committed so `dev` does not dirty the tree.
 */
export { RUN_WORKER_URL } from "./run-worker-url.gen";
