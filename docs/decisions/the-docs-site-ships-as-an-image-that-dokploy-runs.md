# the-docs-site-ships-as-an-image-that-dokploy-runs — The docs site ships as an image that Dokploy runs

- **Status:** accepted
- **Area:** docs, ci
- **Supersedes:** none

---

The docs site moves from Vercel to our own server. GitHub Actions builds `site/Dockerfile`, pushes it to GHCR as `:<version>` and `:latest`, and asks Dokploy to run `:latest`. The server only pulls and runs, so a site build never competes with what the server serves. The site still changes only after a stable release, and a manual run with a `v*` tag redeploys it or goes back. A tag older than the recipe gets the recipe on `main`.

The image runs the Next.js standalone server with `bun --smol`. Without `--smol` Bun sizes its heap from the machine, not from the limit of the container.

There is no CDN rule, no second registry, and no build on the server. No crawler is blocked or slowed: `robots.txt`, the Markdown twins, and `changelog.md` stay as they are. `site/vercel.json` stays, so that Vercel does not build `main` when the pause of the project ends.
