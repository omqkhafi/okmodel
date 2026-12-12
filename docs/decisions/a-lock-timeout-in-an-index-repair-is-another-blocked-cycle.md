# a-lock-timeout-in-an-index-repair-is-another-blocked-cycle — A lock timeout in an index repair is another blocked cycle

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

This narrows D318 and leaves the rest of it standing. D318 says that when the drop of an INVALID index fails, the error names the index and `DROP INDEX CONCURRENTLY`. That holds only for a failure that is not a lock timeout. The drop waits for every session that still reads the table, so a lock timeout (SQLSTATE `55P03`) in it means a holder is still there, not that the repair is broken. `cleanupStep` lets that error through. `lockWaiter.run` counts it as another blocked cycle, retries the repair, and spends it from the same `--lock-wait` as the build. When the wait is spent the failure is OKM1952 with the holders named, with the attempts and the time that really passed. Its last line says that an INVALID index remains and that the next `okm migrate apply` drops and rebuilds it, not "Nothing was changed." A drop that fails for any other reason, such as a missing privilege or a different owner, still stops the step and names `DROP INDEX CONCURRENTLY`. D336 stands: the wait has one knob, `--lock-wait`, and there is no config key for it. The lock outcome (`attempts`, `waitedMs`, `blockedBy`) is kept on a probed step's error, so `--json` carries it. No new error code. No gate move.
