/**
 * Markdown twin of the homepage. The same path the HTML offers, not the README install block.
 */

import { HERO_GROUPS, heroSpecs } from "./hero";
import { HERO_HEADLINE_LINES, HERO_SUBHEAD, heroAgentPrompt } from "./hero-copy";
import { absoluteDocsUrl, markdownPathForHref } from "./markdown-url";
import { readRootPackage } from "./package-meta";
import { markdownResponse } from "./markdown-response";
import { SITE_NAME, SITE_ORIGIN } from "./site-identity";

/**
 * The stage as a list: each group, then each scenario's problem and the
 * handbook section that shows the same program.
 */
function stageMarkdown(): string {
  const specs = heroSpecs();
  return HERO_GROUPS.map((group) => {
    const items = group.ids.map((id) => {
      const spec = specs.find((item) => item.id === id)!;
      return `- ${spec.label}: ${spec.problem} [Handbook](${absoluteDocsUrl(markdownPathForHref(spec.href))})`;
    });
    return `### ${group.label}\n\n${items.join("\n")}`;
  }).join("\n\n");
}

/**
 * Markdown body for `/` when Accept prefers markdown.
 */
export function homepageMarkdownBody(): string {
  const install = `bun add ${readRootPackage().name}`;
  return `# ${SITE_NAME}

${HERO_HEADLINE_LINES.join(" ")}

${HERO_SUBHEAD}

\`\`\`sh
${install}
\`\`\`

## Set up with your agent

Paste this into a coding agent.

\`\`\`text
${heroAgentPrompt(install, SITE_ORIGIN)}
\`\`\`

## What okmodel does for each change

${stageMarkdown()}

## Start

- [Introduction](${absoluteDocsUrl(markdownPathForHref("/docs/start"))})
- [Installation](${absoluteDocsUrl(markdownPathForHref("/docs/start/installation"))})
- [First schema](${absoluteDocsUrl(markdownPathForHref("/docs/start/first-schema"))})
- [Project structure](${absoluteDocsUrl(markdownPathForHref("/docs/start/project-structure"))})
- [Documentation](${absoluteDocsUrl(markdownPathForHref("/docs"))})
- [llms.txt](${SITE_ORIGIN}/llms.txt)
- [Changelog](${SITE_ORIGIN}/changelog)
`;
}

/**
 * 200 markdown response for the homepage twin.
 */
export function homepageMarkdownResponse(): Response {
  return markdownResponse(homepageMarkdownBody());
}
