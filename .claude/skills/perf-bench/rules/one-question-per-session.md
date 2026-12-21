# One question per session, stop at 15 minutes

**Category:** Recommended
**Applies to:** every session

A session that asks one question ends with an answer or with a note. Two questions share noise, share a runner state, and produce a table nobody can read. Past 15 minutes without a clean result, stop and write what was tried.

## Bad

```ts
# "Is decode faster, is okid faster, and does validate regress?" in one run
```

## Good

```ts
# Question: does decodeUuid get slower with the change?
# Suite: uuid-codec. Stop at 15 minutes and note it in the PR body.
```

## How to measure

Write the question and the clock start at the top of the notes. At 15 minutes, put "stopped at 15 minutes: <what ran, what did not>" in the PR body under Measurements.

## Source

- PERF.md, "Three levels"
