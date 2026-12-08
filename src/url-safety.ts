/** Provider URL validation shared by config and store (I-03). */
import { lookup } from "node:dns/promises";

const SENSITIVE_QUERY = /^(api[-_]?key|key|token|access[-_]?token|secret)$/i;

/** Known cloud metadata hosts (never legitimate destinations). */
const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.tencentyun.com",
]);

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function ipv4Private(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function bareHost(hostname: string): string {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function isIpv6Literal(hostname: string): boolean {
  return hostname.startsWith("[") && hostname.endsWith("]");
}

/** Metadata ULA prefixes: AWS IMDS/EKS Pod Identity and GCP. */
function isMetadataIpv6(host: string): boolean {
  return host.startsWith("fd00:ec2:") || host.startsWith("fd20:ce:");
}

/** IPv4 link-local (169.254/16) or CGNAT (100.64/10), always metadata. */
function ipv4LinkLocalOrCgnat(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  return (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** IPv4 embedded in mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:xxxx:xxxx`). */
function mappedIpv4(host: string): string | undefined {
  const mapped = /^::ffff:(.+)$/.exec(host);
  if (mapped === null) return undefined;
  const rest = mapped[1]!.toLowerCase();
  if (rest.includes(".")) return rest;
  const groups = rest.split(":");
  if (groups.length !== 2 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  const hi = Number.parseInt(groups[0]!, 16);
  const lo = Number.parseInt(groups[1]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

function ipv6Private(hostname: string): boolean {
  if (!isIpv6Literal(hostname)) return false;
  const lower = bareHost(hostname);
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (/^::ffff:/.test(lower)) {
    const mapped = mappedIpv4(lower);
    return mapped === undefined ? true : ipv4Private(mapped);
  }
  return false;
}

function isMetadataOrLinkLocal(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const bare = bareHost(host);
  if (METADATA_HOSTS.has(host) || METADATA_HOSTS.has(bare)) return true;
  if (ipv4LinkLocalOrCgnat(bare)) return true;
  if (!isIpv6Literal(host)) return false;
  const mapped = mappedIpv4(bare);
  if (mapped !== undefined && ipv4LinkLocalOrCgnat(mapped)) return true;
  if (isMetadataIpv6(bare)) return true;
  return bare.startsWith("fe8")
    || bare.startsWith("fe9")
    || bare.startsWith("fea")
    || bare.startsWith("feb");
}

function isPrivateHost(url: URL): boolean {
  const bare = bareHost(url.hostname);
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  return ipv4Private(bare) || ipv6Private(url.hostname);
}

/** Explicit opt-in for private destinations in local development. */
export function privateUrlsAllowed(): boolean {
  return process.env.ASTRO_ALLOW_PRIVATE_URLS === "1";
}

/** Strips userinfo from a URL-ish string, including the malformed forms a parser still accepts (I-03). */
function stripUserinfo(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username !== "" || url.password !== "") {
      url.username = "";
      url.password = "";
      return url.toString();
    }
    return raw;
  } catch {
    // Not a URL: strip a userinfo-looking prefix only when a scheme colon or leading slashes anchor it,
    // so a relative path such as `foo@bar/baz` and a Windows drive path are left alone.
    return raw.replace(/^((?:[a-z][a-z0-9+.-]{1,}:(?:[\\/]{0,2})|[a-z][a-z0-9+.-]{2,}\/{2}|\/\/))[^\\/?#@]*@/i, "$1");
  }
}

/** Display form of a URL-ish string: removes userinfo and sensitive query values (I-03). */
export function redactUrlCredentials(raw: string): string {
  const withoutUserinfo = stripUserinfo(raw);
  return withoutUserinfo.replace(/([?&#])([^=&#]*)(=)([^&#]*)/g, (match, sep: string, key: string, eq: string) => {
    let decoded = key;
    try { decoded = decodeURIComponent(key); } catch { /* keep the raw key */ }
    return SENSITIVE_QUERY.test(decoded) ? `${sep}${key}${eq}[REDACTED]` : match;
  });
}
export function urlProblem(raw: string): string | undefined {
  const url = parse(raw);
  if (url === undefined) return "not a valid http(s) URL";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "not a valid http(s) URL";
  if (url.username !== "" || url.password !== "") return "cannot embed a credential; use credentialRef";
  if (isMetadataOrLinkLocal(url)) {
    return "points to a metadata or link-local host; destination refused";
  }
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY.test(key)) {
      return `cannot carry a credential in the query (${key}); use credentialRef`;
    }
  }
  return undefined;
}

/**
 * Outbound URL that receives harness data (webhook, telemetry, MCP, skill
 * installation). Beyond the `urlProblem` rules, it refuses loopback and private
 * ranges to avoid SSRF/exfiltration; `allowPrivate` (dev opt-in) releases
 * loopback, RFC1918, ULA and reserved ranges, never metadata/link-local.
 */
export function outboundUrlProblem(raw: string, opts: { allowPrivate?: boolean } = {}): string | undefined {
  const base = urlProblem(raw);
  if (base !== undefined) return base;
  const url = parse(raw)!;
  const allowPrivate = opts.allowPrivate ?? privateUrlsAllowed();
  if (allowPrivate) return undefined;
  if (isPrivateHost(url)) return "points to a private or loopback host; destination refused";
  return undefined;
}

/**
 * `fetch` with `redirect: "error"` refused to follow a 3xx. Bun exposes
 * `UnexpectedRedirect` in the message; Node/undici puts `unexpected redirect`
 * in the `cause`. Used only to classify the error, never to decide the
 * destination.
 */
export function isRedirectRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    if (/redirect/i.test(current.message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Validates the literal and every resolved address (SSRF/DNS rebinding).
 * Async because it consults DNS; use before every outbound request, especially
 * after each redirect.
 */
export async function resolvedOutboundUrlProblem(
  raw: string,
  opts: { allowPrivate?: boolean } = {},
): Promise<string | undefined> {
  const literal = outboundUrlProblem(raw, opts);
  if (literal !== undefined) return literal;
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    return "could not resolve the host";
  }
  if (addresses.length === 0) return "host without an address";
  for (const { address } of addresses) {
    const blocked = outboundUrlProblem(`http://${address.includes(":") ? `[${address}]` : address}/`, opts);
    if (blocked !== undefined) return blocked;
  }
  return undefined;
}
