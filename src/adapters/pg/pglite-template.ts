/**
 * The prepared templates for `testing()` on PGlite
 * (decision:testing-reuses-a-prepared-template-and-isolates-each-call).
 *
 * A dump of a prepared data directory is about 40 MB, so one is kept only for a key that
 * repeats, and at most {@link MAX_RETAINED} are kept. The first claim of a key builds and
 * keeps nothing. The second claim builds and publishes the dump. The third and later claims
 * start from it. A key is remembered as a bare string, so a key whose dump was dropped
 * publishes again on its next claim. The dumps live in this module until the process exits.
 * `open` loads this module with a dynamic import, so the connect entry does not carry it.
 */

/** What a pool hands `testing()` after it claims a template key. */
export type TemplateTicket = {
  /** The retained dump when the template exists. The pool then starts from it, without the catalog. */
  readonly dump: Blob | undefined;
  /** Takes the dump of this pool's database. Claims waiting for this one then start from it. */
  publish(): Promise<void>;
  /** Gives the key up when the builder fails or closes before it published. A waiting claim builds. */
  abandon(): void;
};

/** The store's side of a ticket. `publish` takes the database to dump. */
export type TemplateClaim = Omit<TemplateTicket, "publish"> & {
  publish(db: {
    exec(sql: string): Promise<unknown>;
    dumpDataDir(compression: "none"): Promise<Blob>;
  }): Promise<void>;
};

/** The most dumps kept at once. The one claimed longest ago is dropped first. */
export const MAX_RETAINED = 3;

type State = {
  /** Keys claimed at least once. A string each, and never dropped. */
  readonly seen: Set<string>;
  /** Dumps kept, least recently claimed first. */
  readonly kept: Map<string, Blob>;
  /** Builders that will publish, with the dump their waiting claims receive. */
  readonly building: Map<string, Promise<Blob | undefined>>;
};

let state: State | undefined;

/**
 * Counts the dumps kept now.
 *
 * @returns At most {@link MAX_RETAINED}
 */
export function retainedTemplates(): number {
  return state?.kept.size ?? 0;
}

/** A claim that starts from `dump`, or builds and publishes nothing when `dump` is absent. */
function claimOf(dump: Blob | undefined): TemplateClaim {
  return { dump, publish: () => Promise.resolve(), abandon: () => {} };
}

/**
 * Claims `key`.
 *
 * The first claim of a key gets a claim that publishes nothing. A claim of a key already
 * seen becomes the builder and publishes. A claim that arrives while the builder works waits
 * for it. A claim of a key with a dump starts from the dump and marks the key as just used.
 *
 * @param key - Catalog hash and extension set
 * @returns A claim with the dump when the template exists, else a builder's claim
 */
export async function claimTemplate(key: string): Promise<TemplateClaim> {
  const { seen, kept, building } = (state ??= {
    seen: new Set(),
    kept: new Map(),
    building: new Map(),
  });
  for (let waiting = building.get(key); ; waiting = building.get(key)) {
    const dump = kept.get(key);
    if (dump !== undefined) {
      kept.delete(key);
      kept.set(key, dump);
      return claimOf(dump);
    }
    if (waiting === undefined) break;
    const published = await waiting;
    if (published !== undefined) return claimOf(published);
  }
  if (!seen.has(key)) {
    seen.add(key);
    return claimOf(undefined);
  }
  let settle!: (dump: Blob | undefined) => void;
  building.set(key, new Promise((resolve) => (settle = resolve)));
  let finished = false;
  const finish = (dump: Blob | undefined): void => {
    if (finished) return;
    finished = true;
    building.delete(key);
    if (dump !== undefined) {
      kept.delete(key);
      kept.set(key, dump);
      for (const oldest of kept.keys()) {
        if (kept.size <= MAX_RETAINED) break;
        kept.delete(oldest);
      }
    }
    settle(dump);
  };
  return {
    dump: undefined,
    async publish(db) {
      try {
        await db.exec("checkpoint");
        finish(await db.dumpDataDir("none"));
      } catch {
        finish(undefined);
      }
    },
    abandon: () => finish(undefined),
  };
}
