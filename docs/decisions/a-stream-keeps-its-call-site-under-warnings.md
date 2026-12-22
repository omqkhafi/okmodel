# a-stream-keeps-its-call-site-under-warnings — A stream keeps its call site under warnings

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Amends `decision:an-error-stack-names-the-caller-s-line`, which left streams, `sync`, and `aggregate` with no creation capture on Bun.

`sync` and `aggregate` already have one: their handle loads a chunk, so it takes the `Error` before the import when `warnings` is set, and a failure reads its frames from it. `stream()` had none, because every batch is planned inside the generator, where the caller's frame is gone. It now takes the same `Error` where `stream()` is called, only under `warnings`. Every batch warns at that line on both runtimes, and on Bun a failed batch reads its frames from it. Without `warnings` no `Error` is made. Archive handles are unchanged.
