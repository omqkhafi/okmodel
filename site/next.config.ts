import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { DISCOVERY_LINK } from "./lib/discovery-links";
import { DOCS_REDIRECTS } from "./lib/docs-redirects";
import { readRootPackage } from "./lib/package-meta";
import { npmPackageUrl } from "./lib/shared";

const withMDX = createMDX();

/** This package (`site/`). Its own lockfile is the install root. */
const siteDir = dirname(fileURLToPath(import.meta.url));
const pkg = readRootPackage();

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: siteDir,
  reactStrictMode: true,
  // Dev binds as `localhost`; browsing via `http://127.0.0.1` is a different origin.
  allowedDevOrigins: ["127.0.0.1"],
  logging: {
    incomingRequests: {
      ignore: [/\/json(?:\/|$)/],
    },
  },
  env: {
    NEXT_PUBLIC_OKMODEL_VERSION: pkg.version,
    NEXT_PUBLIC_NPM_URL: npmPackageUrl(pkg.name),
  },
  // TypeScript 7 drops the JS compiler API Next uses by default.
  experimental: {
    useTypeScriptCli: true,
  },
  typescript: {
    tsconfigPath: "tsconfig.build.json",
  },
  async headers() {
    const link = { key: "Link", value: DISCOVERY_LINK };
    // `next start` does not read `vercel.json`. The same cache rule is there
    // for Vercel. Every file under `/docs-run/` has a content hash.
    const cache = { key: "Cache-Control", value: "public, max-age=31536000, immutable" };
    return [
      { source: "/", headers: [link] },
      { source: "/:path*", headers: [link] },
      { source: "/docs-run/:path*", headers: [cache] },
    ];
  },
  async redirects() {
    return [...DOCS_REDIRECTS];
  },
  async rewrites() {
    return [{ source: "/llms-:name.txt", destination: "/api/agent-files/:name" }];
  },
  // Own lockfile: keep Turbopack rooted here so `next` resolves from site/node_modules.
  turbopack: {
    root: siteDir,
  },
};

export default withMDX(config);
