/**
 * inet and cidr read IPv4-mapped and mixed IPv6 addresses, and a network or range decode
 * refusal never repeats the stored text.
 *
 * Node's `socket.remoteAddress` returns `::ffff:10.1.2.3` on a dual-stack server, and Postgres
 * prints that form back. No database: the codecs run on their own.
 */

import { describe, expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadTimeCodecs } from "../src/dialects/pg/time.js";

await loadTimeCodecs();

const MARK = "leak-7f3a";

/** Mixed forms: an IPv6 head with a dotted IPv4 tail. Postgres may print them in another form. */
const MIXED = [
  "::ffff:1.2.3.4",
  "::ffff:10.1.2.3",
  "::FFFF:10.1.2.3",
  "::1.2.3.4",
  "64:ff9b::192.0.2.1",
  "0:0:0:0:0:ffff:255.255.255.255",
  "1:2:3:4:5:6:1.2.3.4",
  "::ffff:0.0.0.0",
];

/** Mixed forms that are not addresses. */
const MALFORMED = [
  "::ffff:1.2.3.256",
  "::ffff:1.2.3",
  "::ffff:1.2.3.4.5",
  "::ffff:01.2.3.4",
  "::ffff:1.2.3.4:5",
  "1.2.3.4::1",
  "1.2.3.4:ffff::",
  "::1.2.3.4::",
  ":ffff:1.2.3.4",
  "1:2:3:4:5:6:7:1.2.3.4",
  "1:2:3:4:5:6:7::1.2.3.4",
  "1:2:3:4:5:1.2.3.4",
  "::ffff:1.2.3.4x",
  "::ffff:1..3.4",
  "::ffff:g.2.3.4",
  "0000:0000:0000:0000:0000:ffff:255.255.255.255:",
  "::ffff:255.255.255.255.",
];

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a refusal");
}

describe("mixed IPv6 addresses", () => {
  for (const address of MIXED) {
    test(`inet takes ${address} both ways`, () => {
      const column = t.inet();
      expect(column.encode(address)).toBe(address.toLowerCase());
      expect(column.decode(address)).toBe(address.toLowerCase());
      expect(column.encode(`${address}/96`)).toBe(`${address.toLowerCase()}/96`);
    });
    test(`cidr takes ${address}/128 both ways`, () => {
      const column = t.cidr();
      expect(column.encode(`${address}/128`)).toBe(`${address.toLowerCase()}/128`);
      expect(column.decode(`${address}/128`)).toBe(`${address.toLowerCase()}/128`);
    });
  }

  test("a mixed form of 45 characters is the longest the codec reads", () => {
    const longest = "0000:0000:0000:0000:0000:ffff:255.255.255.255";
    expect(longest).toHaveLength(45);
    expect(t.inet().encode(longest)).toBe(longest);
    expect(() => t.inet().encode(`0${longest}`)).toThrow(OkmError);
  });

  test("a prefix on a mixed form is a length up to 128", () => {
    expect(t.inet().encode("::ffff:1.2.3.4/128")).toBe("::ffff:1.2.3.4/128");
    expect(refusal(() => t.inet().encode("::ffff:1.2.3.4/129")).code).toBe("OKM1210");
  });

  test("cidr still needs a prefix on a mixed form", () => {
    const error = refusal(() => t.cidr().encode("::ffff:1.2.3.4"));
    expect(error.message).toBe("cidr ::ffff:1.2.3.4 needs a prefix length.");
  });

  for (const address of MALFORMED) {
    test(`inet and cidr refuse ${address} on write`, () => {
      for (const column of [t.inet(), t.cidr()]) {
        const error = refusal(() => column.encode(`${address}/128`));
        expect(error.code).toBe("OKM1210");
      }
      expect(refusal(() => t.inet().encode(address)).message).toBe(
        `inet ${address.toLowerCase()} is not an address.`,
      );
    });
  }
});

const hosts = table("hosts", {
  id: t.integer().primaryKey(),
  ip: t.inet(),
  net: t.cidr(),
  mac: t.macaddr(),
  mac8: t.macaddr8(),
  span: t.daterange(),
});
const app = schema({ casing: "snake", tables: [hosts] });

function decoderOf(field: string): (wire: string) => unknown {
  const decode = app.model.hosts?.columns.find((item) => item.field === field)?.decode;
  if (decode === undefined) throw new Error(`no decoder for ${field}`);
  return decode;
}

describe("a decode refusal never repeats the stored text", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["ip", `${MARK}`, "inet read from the server must be"],
    ["ip", `::ffff:1.2.3.256`, "inet read from the server must be"],
    ["net", `${MARK}/24`, "cidr read from the server must be"],
    ["net", "10.1.2.3", "cidr read from the server must be"],
    ["mac", `${MARK}`, "macaddr read from the server must be"],
    ["mac8", "aa:bb:cc:dd:ee:ff", "macaddr8 read from the server must be"],
    ["span", `["${MARK}"x,2021-01-01)`, "range read from the server must"],
  ];
  for (const [field, wire, rule] of cases) {
    test(`${field} refuses ${JSON.stringify(wire)}`, () => {
      const error = refusal(() => decoderOf(field)(wire));
      expect(error.code).toBe("OKM1210");
      expect(error.message).toStartWith(`Column hosts.${field}: ${rule}`);
      expect(error.message).toEndWith("The value is not shown.");
      expect(error.message).not.toContain(MARK);
      expect(error.message).not.toContain(wire);
      expect(error.table).toBe("hosts");
      expect(error.columns).toEqual([field]);
      expect(JSON.stringify(error.fix)).not.toContain(MARK);
      expect(error.cause).toBeUndefined();
    });
  }

  test("an encode refusal still names the value the caller passed", () => {
    expect(refusal(() => t.inet().encode("nope")).message).toBe("inet nope is not an address.");
    expect(refusal(() => t.inet().encode("1.2.3.4/x")).message).toBe(
      "inet prefix x is not a length.",
    );
    expect(refusal(() => t.macaddr().encode("zz")).message).toBe(
      "macaddr zz is not a MAC address.",
    );
  });

  test("a column builder's own decode names the type and not the column", () => {
    const error = refusal(() => t.inet().decode(`${MARK}`));
    expect(error.message).toStartWith("inet read from the server must be");
    expect(error.message).not.toContain(MARK);
    expect(error.table).toBeUndefined();
  });
});
