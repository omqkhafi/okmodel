/**
 * `ssl` accepts an Ssl member or the closed object, and refuses the shapes the type can see.
 */

import { schema, t, table } from "../src/dialects/pg/index.js";
import { Ssl, connect } from "../src/runtime/pg/pg.js";

const notes = table("notes", { id: t.integer().primaryKey() });
const app = schema({ tables: [notes] });
const url = "postgres://okm:okm@127.0.0.1:5432/okm";
const pem = "-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----";

connect(url, { schema: app, ssl: Ssl.require });
connect(url, { schema: app, ssl: Ssl.verifyFull });
connect(url, {
  schema: app,
  ssl: { mode: Ssl.verifyFull, ca: pem, cert: pem, key: pem },
});
connect(url, { schema: app, listen: url });
connect(url, { schema: app, listen: { url, ssl: Ssl.disable } });

// @ts-expect-error a string is not an Ssl member
void connect(url, { schema: app, ssl: "require" });
// @ts-expect-error true is not an Ssl member
void connect(url, { schema: app, ssl: true });
// @ts-expect-error ca does not belong with require
void connect(url, { schema: app, ssl: { mode: Ssl.require, ca: pem } });
// @ts-expect-error cert and key are a pair
void connect(url, { schema: app, ssl: { mode: Ssl.require, cert: pem } });
// @ts-expect-error passphrase belongs with key
void connect(url, { schema: app, ssl: { mode: Ssl.require, passphrase: "secret" } });
// @ts-expect-error listenUrl was renamed to listen
void connect(url, { schema: app, listenUrl: url });
