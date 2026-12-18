// SSRF guard: refuse to ask Firecrawl to fetch anything that is not a public web address.
// Checks the URL itself (scheme, credentials, hostname, IP literal) and then every IP the
// hostname resolves to, so a public-looking name that points at a private address is blocked too.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export class SsrfError extends Error {
  constructor(message) {
    super(message);
    this.name = "SsrfError";
    this.code = "SSRF_BLOCKED";
  }
}

const BLOCKED_HOST_SUFFIXES = [
  ".local", ".localhost", ".internal", ".intranet", ".lan", ".home", ".corp",
  ".private", ".localdomain", ".arpa",
];
const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

/** Parse a dotted IPv4 string into a 32-bit unsigned integer, or null. */
function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inCidr4(n, base, bits) {
  const b = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((b & mask) >>> 0);
}

// [network, prefix, label]
const BLOCKED_V4 = [
  ["0.0.0.0", 8, "unspecified / this-network"],
  ["10.0.0.0", 8, "private (RFC1918)"],
  ["100.64.0.0", 10, "carrier-grade NAT / shared address space (e.g. overlay VPNs)"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local / cloud metadata"],
  ["172.16.0.0", 12, "private (RFC1918)"],
  ["192.0.0.0", 24, "IETF protocol assignments"],
  ["192.0.2.0", 24, "documentation (TEST-NET-1)"],
  ["192.168.0.0", 16, "private (RFC1918)"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation (TEST-NET-2)"],
  ["203.0.113.0", 24, "documentation (TEST-NET-3)"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved / broadcast"],
];

function expandIPv6(ip) {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    s = s.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill("0"), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function v4FromGroups(hi, lo) {
  return (((hi << 16) >>> 0) + lo) >>> 0;
}

/** Return a human-readable reason if the IP is not publicly routable, else null. */
export function blockedIpReason(ip) {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    for (const [base, bits, label] of BLOCKED_V4) if (inCidr4(n, base, bits)) return label;
    return null;
  }
  if (kind === 6) {
    const g = expandIPv6(ip);
    if (!g) return "unparseable IPv6 address";
    if (g.every((x) => x === 0)) return "unspecified IPv6";
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "IPv6 loopback";
    // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96)
    const first5Zero = g.slice(0, 5).every((x) => x === 0);
    if (first5Zero && (g[5] === 0xffff || g[5] === 0)) {
      return blockedIpReason(intToV4(v4FromGroups(g[6], g[7]))) ?? null;
    }
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return blockedIpReason(intToV4(v4FromGroups(g[6], g[7]))) ?? null;
    }
    // 6to4 (2002::/16) embeds an IPv4 address in the next 32 bits
    if (g[0] === 0x2002) {
      const r = blockedIpReason(intToV4(v4FromGroups(g[1], g[2])));
      if (r) return "6to4 embedded " + r;
    }
    if ((g[0] & 0xfe00) === 0xfc00) return "IPv6 unique local (fc00::/7)";
    if ((g[0] & 0xffc0) === 0xfe80) return "IPv6 link-local (fe80::/10)";
    if ((g[0] & 0xffc0) === 0xfec0) return "IPv6 site-local (deprecated)";
    if ((g[0] & 0xff00) === 0xff00) return "IPv6 multicast";
    if (g[0] === 0x2001 && g[1] === 0x0db8) return "IPv6 documentation (2001:db8::/32)";
    return null;
  }
  return "not an IP address";
}

function intToV4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/**
 * Validate that a URL is a public http(s) address.
 * @param {string} input
 * @param {{ lookup?: (host: string) => Promise<Array<{address: string}>> }} [opts]
 * @returns {Promise<URL>} the parsed URL when allowed
 * @throws {SsrfError}
 */
export async function assertPublicUrl(input, opts = {}) {
  if (typeof input !== "string" || input.trim() === "") throw new SsrfError("URL is empty");
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SsrfError("Not a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError("Only http:// and https:// URLs are allowed (got " + url.protocol + ")");
  }
  if (url.username || url.password) throw new SsrfError("URLs with embedded credentials are not allowed");

  let host = url.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) throw new SsrfError("URL has no hostname");

  if (BLOCKED_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new SsrfError("Blocked internal hostname: " + host);
  }

  const literal = isIP(host);
  if (literal) {
    const reason = blockedIpReason(host);
    if (reason) throw new SsrfError("Blocked non-public address " + host + " (" + reason + ")");
    return url;
  }

  // Bare hostnames without a dot (e.g. intranet machine names) are never public.
  if (!host.includes(".")) throw new SsrfError("Blocked single-label hostname: " + host);

  // Numeric-looking hosts that are not valid dotted quads (decimal/hex/octal encodings) are rejected.
  if (/^[0-9.]+$/.test(host) || /^0x[0-9a-f.]+$/.test(host)) {
    throw new SsrfError("Blocked non-standard numeric host: " + host);
  }

  const lookup = opts.lookup ?? ((h) => dnsLookup(h, { all: true, verbatim: true }));
  let addrs;
  try {
    addrs = await lookup(host);
  } catch {
    throw new SsrfError("DNS lookup failed for " + host);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) throw new SsrfError("DNS lookup returned no addresses for " + host);
  for (const a of addrs) {
    const address = typeof a === "string" ? a : a.address;
    const reason = blockedIpReason(address);
    if (reason) throw new SsrfError("Blocked " + host + ": resolves to non-public address (" + reason + ")");
  }
  return url;
}
