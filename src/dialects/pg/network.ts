/**
 * Network address columns. Values are canonical text.
 */

import { type ColumnBuilder, type PlainFlags, required } from "./column.js";
import { rejected, unreadable } from "./misuse.js";

/**
 * IPv4 or IPv6 host, with an optional prefix.
 *
 * @returns An inet column
 */
export function inet(): ColumnBuilder<string, PlainFlags> {
  return network("inet", false);
}

/**
 * IPv4 or IPv6 network. A prefix is required.
 *
 * @returns A cidr column
 */
export function cidr(): ColumnBuilder<string, PlainFlags> {
  return network("cidr", true);
}

/**
 * 48-bit MAC address, lowercase.
 *
 * @returns A macaddr column
 */
export function macaddr(): ColumnBuilder<string, PlainFlags> {
  return mac(6, "macaddr");
}

/**
 * 64-bit MAC address, lowercase.
 *
 * @returns A macaddr8 column
 */
export function macaddr8(): ColumnBuilder<string, PlainFlags> {
  return mac(8, "macaddr8");
}

function network(
  baseType: "inet" | "cidr",
  prefixRequired: boolean,
): ColumnBuilder<string, PlainFlags> {
  return required({
    baseType,
    encode: (value) => encodeNetwork(value, baseType, prefixRequired),
    decode: (wire) => decodeNetwork(wire, baseType, prefixRequired),
    sqlForm: "quote",
  });
}

function mac(groups: 6 | 8, baseType: string): ColumnBuilder<string, PlainFlags> {
  return required({
    baseType,
    encode: (value) => encodeMac(value, groups, baseType),
    decode: (wire) => decodeMac(wire, groups, baseType),
    sqlForm: "quote",
  });
}

/** What is wrong with a network text, or its canonical form. One reading serves both directions. */
type NetworkRead =
  | { readonly text: string }
  | { readonly problem: "needsPrefix" | "address" }
  | { readonly problem: "prefix"; readonly prefix: string };

/** Longest IPv6 host in hex groups, and in groups with a dotted IPv4 tail. */
const IPV6_HEX_LENGTH = 39;
const IPV6_MIXED_LENGTH = 45;

function readNetwork(value: string, prefixRequired: boolean): NetworkRead {
  const text = value.toLowerCase();
  const slash = text.lastIndexOf("/");
  const host = slash === -1 ? text : text.slice(0, slash);
  const prefix = slash === -1 ? undefined : text.slice(slash + 1);
  if (prefixRequired && prefix === undefined) {
    return { problem: "needsPrefix" };
  }
  if (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > 128)) {
    return { problem: "prefix", prefix };
  }
  if (host.includes(":")) {
    return ipv6Ok(host) ? { text } : { problem: "address" };
  }
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some((octet) => !octetOk(octet))) {
    return { problem: "address" };
  }
  if (prefix !== undefined && Number(prefix) > 32) {
    return { problem: "prefix", prefix };
  }
  return { text };
}

function encodeNetwork(value: string, role: string, prefixRequired: boolean): string {
  const read = readNetwork(value, prefixRequired);
  if ("text" in read) {
    return read.text;
  }
  if (read.problem === "needsPrefix") {
    rejected(`${role} ${value} needs a prefix length.`);
  }
  if (read.problem === "prefix") {
    rejected(`${role} prefix ${read.prefix} is not a length.`);
  }
  rejected(`${role} ${value} is not an address.`);
}

function decodeNetwork(wire: string, role: string, prefixRequired: boolean): string {
  const read = readNetwork(wire, prefixRequired);
  if ("text" in read) {
    return read.text;
  }
  unreadable(
    role,
    prefixRequired
      ? "must be an IPv4 or IPv6 address and a prefix length, for example 192.0.2.0/24"
      : "must be an IPv4 or IPv6 address with an optional prefix length, for example 192.0.2.1",
  );
}

/**
 * An IPv6 host in hex groups, or in hex groups that end in a dotted IPv4 address
 * (`::ffff:10.1.2.3`), which is how a dual-stack socket reports a client.
 */
function ipv6Ok(host: string): boolean {
  if (!/^[0-9a-f:.]+$/.test(host)) {
    return false;
  }
  if (!host.includes(".")) {
    return host.length <= IPV6_HEX_LENGTH;
  }
  const tail = host.slice(host.lastIndexOf(":") + 1);
  const octets = tail.split(".");
  if (
    host.length > IPV6_MIXED_LENGTH ||
    octets.length !== 4 ||
    !octets.every((octet) => octetOk(octet))
  ) {
    return false;
  }
  // The dotted tail stands for the last two groups.
  return groupsOk(`${host.slice(0, host.length - tail.length)}0:0`);
}

/** Hex groups of one to four digits: eight of them, or fewer with one `::`. */
function groupsOk(host: string): boolean {
  const sides = host.split("::");
  if (sides.length > 2) {
    return false;
  }
  const counts = sides.map((side) => (side === "" ? [] : side.split(":")));
  if (!counts.every((groups) => groups.every((group) => /^[0-9a-f]{1,4}$/.test(group)))) {
    return false;
  }
  const total = counts.reduce((sum, groups) => sum + groups.length, 0);
  return sides.length === 2 ? total <= 7 : total === 8;
}

function octetOk(octet: string): boolean {
  if (!/^\d{1,3}$/.test(octet)) {
    return false;
  }
  const value = Number(octet);
  return value <= 255 && octet === String(value);
}

function macOk(text: string, groups: number): boolean {
  const parts = text.split(":");
  return parts.length === groups && parts.every((part) => /^[0-9a-f]{2}$/.test(part));
}

function encodeMac(value: string, groups: number, role: string): string {
  const text = value.toLowerCase();
  if (!macOk(text, groups)) {
    rejected(`${role} ${value} is not a MAC address.`);
  }
  return text;
}

function decodeMac(wire: string, groups: number, role: string): string {
  const text = wire.toLowerCase();
  if (!macOk(text, groups)) {
    unreadable(
      role,
      `must be ${String(groups)} pairs of hex digits, for example ${macExample(groups)}`,
    );
  }
  return text;
}

function macExample(groups: number): string {
  return groups === 6 ? "08:00:2b:01:02:03" : "08:00:2b:01:02:03:04:05";
}
