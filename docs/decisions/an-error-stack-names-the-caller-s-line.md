# an-error-stack-names-the-caller-s-line — An error stack names the caller's line

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A failed read showed OKM frames and at most one user frame on Node, and no user frame on Bun, so the developer could not see which line of their code failed. Only `error.stack` changes; no API does.

**V8 (Node, Deno, workerd).** `queryHandle` recaptures the stack at the rejection: after two awaited ticks, `Error.captureStackTrace(error, recapture)` lists the `async` functions of the caller's `await` chain. It runs on the error path only. A call that succeeds pays one derived promise.

**Bun (JavaScriptCore).** No shape of thenable, `async then`, `extends Promise`, or `captureStackTrace` at rejection yields a user frame. Only `new Error()` at creation does. A call keeps one only when `connect({ warnings })` is set, where the read already built `new Error().stack`. That code now keeps the `Error` and formats it when a warning fires or the call fails, and the call-site splice shares that capture. Without `warnings`, `queryHandle` makes no `Error`. A write or batch keeps one under `warnings` on Bun only.

**Subscriptions.** `watch` and `listen` take one `Error` per subscription on every runtime, and an error handed to `onError` or `run()` takes its frames.

**Both.** OKM's own frames (the `src/` or `dist/` directory of the loaded module) and `async Promise.all (index n)` lines are dropped on the error path, and only for an `OkmError`. When no caller frame remains (Bun without `warnings`), the stack is left as it was.

**Not changed.** The public declarations: the warning slot keeps `stack?: string` and receives an `Error` through a cast. Streams, `sync`, `aggregate`, and archive handles keep no creation capture on Bun.
