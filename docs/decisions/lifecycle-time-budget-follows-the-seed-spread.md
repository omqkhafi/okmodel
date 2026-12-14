# lifecycle-time-budget-follows-the-seed-spread — Lifecycle time budget follows the seed spread

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

"Before release" runs the lifecycle test with `OKM_LIFECYCLE_RANDOM=1`. Case time follows the draw: a case with a `generated` column and `role-creator` takes about 100 s (three CLI calls of about 13.5 s each), so one random draw took 311 s on CI while the fixed PR seed takes 43 to 57 s. Two numbers in `tests/lifecycle/lifecycle-pg.test.ts` fitted only the fixed seed and cut the draw off: the test timeout `max(180_000, CASES * 15_000)` (300 s for 20 cases, enforced by Bun first) and the check that fails the PR tier above 240 000 ms.

When `OKM_LIFECYCLE_RANDOM=1`, the random test has a timeout of 720 000 ms and a time check of 600 000 ms. The check message keeps "Stop and ask" and says the draw was random. The budget is a parameter of `runLifecycleSample`, so the seed test `369021065` keeps its own timeout and the 240 000 ms check even when the flag is set. The fixed-seed PR tier, the case count, the seed of PR CI, and every workflow timeout are unchanged.

Both numbers are hang guards. They are not a performance gate, in line with D354: size and time are reports, and the `slowest=[...]` list and the `[lifecycle] slow case` line show which cases cost the time. A budget that fits the spread of the draw, not one seed, keeps a slow draw from blocking a release while a hung CLI call still ends the run. Issue: none (PR only)
