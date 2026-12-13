/**
 * `open()` takes `idleTimeout` and does not take `idleTimeoutMs` or an unknown key.
 */

import { open as openBun } from "../src/runtime/pg/bun.js";
import { open as openNeon } from "../src/runtime/pg/neon.js";
import { open as openPg } from "../src/runtime/pg/pg.js";
import { open as openPostgres } from "../src/runtime/pg/postgresjs.js";

const url = "postgres://localhost/db";

openPostgres({ url, idleTimeout: "30s" });
openPg({ url, idleTimeout: 1_000 });
openBun({ url, idleTimeout: "1s" });
void openNeon({ url, idleTimeout: "30s" });

// @ts-expect-error idleTimeoutMs was removed from open()
openPostgres({ url, idleTimeoutMs: 1 });
// @ts-expect-error open() does not take an unknown key
openPostgres({ url, bogusKey: true });
// @ts-expect-error idleTimeoutMs was removed from open()
openPg({ url, idleTimeoutMs: 1 });
// @ts-expect-error open() does not take an unknown key
openPg({ url, bogusKey: true });
// @ts-expect-error idleTimeoutMs was removed from open()
openBun({ url, idleTimeoutMs: 1 });
// @ts-expect-error open() does not take an unknown key
openBun({ url, bogusKey: true });
// @ts-expect-error idleTimeoutMs was removed from open()
void openNeon({ url, idleTimeoutMs: 1 });
// @ts-expect-error open() does not take an unknown key
void openNeon({ url, bogusKey: true });
