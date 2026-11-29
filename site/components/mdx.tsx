import { Anatomy, AnatomyLine, AnatomyPart } from "@/components/anatomy";
import { Callout } from "@/components/callout";
import { featureHeading } from "@/components/feature-heading";
import { FloorPhrase, SupportPhrase, Tagline } from "@/components/support-phrase";
import { RunCodeBlock } from "@/components/run-slot";
import { TerminalSnippet } from "@/components/terminal-snippet";
import { installDriverForFence, translatePackageScript } from "@/lib/package-managers";
import { CodeBlock, Pre } from "@fumadocs/base-ui/components/codeblock";
import { Step, Steps } from "@fumadocs/base-ui/components/steps";
import { Tab, Tabs } from "@fumadocs/base-ui/components/tabs";
import defaultMdxComponents from "@fumadocs/base-ui/mdx";
import type { MDXComponents } from "mdx/types";
import { isValidElement, type ComponentProps, type ReactNode } from "react";

const H1 = featureHeading("h1");
const H2 = featureHeading("h2");
const H3 = featureHeading("h3");
const H4 = featureHeading("h4");
const H5 = featureHeading("h5");
const H6 = featureHeading("h6");

/**
 * MDX component map. `bun add` and `bunx` fences render as a terminal.
 * Every other fence keeps the Fumadocs code block. `Steps` numbers a walkthrough. `Tabs` switches variants.
 * `Callout` is a dashed note: info, warning, error, or success.
 * `Anatomy` labels the call that opens a Define page.
 *
 * @param components - Extra overrides from the page renderer
 */
export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    h1: H1,
    h2: H2,
    h3: H3,
    h4: H4,
    h5: H5,
    h6: H6,
    pre: DocsPre,
    Step,
    Steps,
    Tab,
    Tabs,
    Callout,
    SupportPhrase,
    FloorPhrase,
    Tagline,
    Anatomy,
    AnatomyLine,
    AnatomyPart,
    ...components,
  };
}

/** Compiled fence props, including the id the Run build wrote. */
type FenceProps = ComponentProps<"pre"> & {
  readonly title?: string;
  readonly "data-run"?: string;
};

/**
 * Fence renderer. Package commands become the terminal; the rest stay highlighted.
 * `data-run` is dropped here so the code block does not show the example id.
 * A fence that opted in gets the Run button in its title bar. The button module
 * loads in the browser only when that fence is on the page.
 *
 * @param props - Compiled `pre` props
 */
export function DocsPre({ children, title, "data-run": runAttr, ...props }: FenceProps) {
  const source = fenceText(children);
  const commands = translatePackageScript(source);
  const driver = installDriverForFence(source, title);
  if (commands && driver) return <TerminalSnippet commands={commands} driver={driver} />;
  if (commands) return <TerminalSnippet commands={commands} />;
  const runId = typeof runAttr === "string" && runAttr.length > 0 ? runAttr : undefined;
  if (runId !== undefined) {
    return (
      <RunCodeBlock {...props} title={title} runId={runId}>
        <Pre>{children}</Pre>
      </RunCodeBlock>
    );
  }
  return (
    <CodeBlock {...props} title={title}>
      <Pre>{children}</Pre>
    </CodeBlock>
  );
}

/**
 * Plain text of a highlighted fence. Shiki wraps each line in `span.line`.
 *
 * @param node - `pre` children
 */
function fenceText(node: ReactNode): string {
  const lines = lineTexts(node);
  if (lines.length > 0) return lines.join("\n");
  return textOf(node).trim();
}

/**
 * Text of each `span.line`, in order.
 *
 * @param node - React node
 */
function lineTexts(node: ReactNode): string[] {
  if (Array.isArray(node)) return node.flatMap(lineTexts);
  if (!isValidElement(node)) return [];
  const props = node.props as { className?: unknown; children?: ReactNode };
  const className = typeof props.className === "string" ? props.className : "";
  if (className.split(/\s+/).includes("line")) return [textOf(props.children)];
  return lineTexts(props.children);
}

/**
 * Concatenated text under a node.
 *
 * @param node - React node
 */
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!isValidElement(node)) return "";
  const props = node.props as { children?: ReactNode };
  return textOf(props.children);
}
