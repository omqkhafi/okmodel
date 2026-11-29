import { rehypeCodeDefaultOptions } from "fumadocs-core/mdx-plugins";
import { remarkFeatureMarks } from "./lib/feature-heading";
import { parseRunMeta, remarkRunIds } from "./lib/run-meta";
import { defineConfig, defineDocs } from "fumadocs-mdx/config";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { z } from "zod";

/**
 * Support fields. `scripts/docs-frontmatter.ts` requires summary, since, and
 * status on every page. They stay optional in this schema so fumadocs still
 * parses a page that the lint then rejects.
 */
const handbookPageSchema = pageSchema.extend({
  summary: z.string().optional(),
  since: z.string().optional(),
  feature: z.string().optional(),
  status: z.enum(["stable", "experimental", "deprecated"]).optional(),
});

/**
 * Docs collection. `content/docs` is the handbook: pages, frontmatter, and
 * `meta.json` sidebar order are written there by hand.
 */
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: handbookPageSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: metaSchema,
  },
});

export default defineConfig({
  mdxOptions: {
    remarkPlugins: (plugins) => [remarkFeatureMarks, remarkRunIds, ...plugins],
    rehypeCodeOptions: {
      ...rehypeCodeDefaultOptions,
      parseMetaString: parseRunMeta,
    },
  },
});
