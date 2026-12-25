import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "kubernetes",
  "kubernetes.default",
  "kubernetes.default.svc",
]);

export class EndpointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointValidationError";
  }
}

export function allowInsecureEndpoints() {
  return (
    process.env.NODE_ENV === "development" ||
    process.env.AETHER_ALLOW_HTTP_ENDPOINTS === "1"
  );
}

function ipv4ToInt(ip: string) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function inCidr(ip: string, base: string, bits: number) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

function mappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (isIP(tail) === 4) return tail;
  }
  return null;
}

export function isBlockedIp(ip: string): boolean {
  const mapped = mappedIpv4(ip);
  if (mapped) return isBlockedIp(mapped);

  const version = isIP(ip);
  if (version === 4) {
    if (ip === "0.0.0.0" || ip === "255.255.255.255") return true;
    if (inCidr(ip, "127.0.0.0", 8)) return true;
    if (inCidr(ip, "10.0.0.0", 8)) return true;
    if (inCidr(ip, "172.16.0.0", 12)) return true;
    if (inCidr(ip, "192.168.0.0", 16)) return true;
    if (inCidr(ip, "169.254.0.0", 16)) return true;
    if (inCidr(ip, "100.64.0.0", 10)) return true;
    if (inCidr(ip, "192.0.0.0", 24)) return true;
    if (inCidr(ip, "198.18.0.0", 15)) return true;
    return false;
  }

  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fe80:")) return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (normalized.startsWith("ff")) return true;
    return false;
  }

  return true;
}

function hostnameBlocked(hostname: string) {
  const host = hostname.replace(/\.$/, "").toLowerCase();
  if (BLOCKED_HOSTS.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.endsWith(".internal") || host.endsWith(".lan")) return true;
  return false;
}

async function resolveAddresses(hostname: string): Promise<string[]> {
  if (isIP(hostname)) return [hostname];
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((record) => record.address);
  } catch {
    throw new EndpointValidationError("endpointUrl hostname could not be resolved");
  }
}

export async function assertSafeEndpointUrl(raw: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EndpointValidationError("endpointUrl must be a valid URL");
  }

  if (parsed.username || parsed.password) {
    throw new EndpointValidationError("endpointUrl must not include credentials");
  }

  const protocol = parsed.protocol;
  if (protocol !== "https:" && protocol !== "http:") {
    throw new EndpointValidationError("endpointUrl must be http(s)");
  }
  if (protocol !== "https:" && !allowInsecureEndpoints()) {
    throw new EndpointValidationError("endpointUrl must use HTTPS");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new EndpointValidationError("endpointUrl hostname is required");
  }
  if (hostnameBlocked(hostname)) {
    throw new EndpointValidationError("endpointUrl hostname is not allowed");
  }
  if (isIP(hostname) && isBlockedIp(hostname)) {
    throw new EndpointValidationError("endpointUrl resolves to a blocked address");
  }

  const addresses = await resolveAddresses(hostname);
  if (addresses.length === 0) {
    throw new EndpointValidationError("endpointUrl hostname could not be resolved");
  }
  for (const address of addresses) {
    if (isBlockedIp(address)) {
      throw new EndpointValidationError("endpointUrl resolves to a blocked address");
    }
  }

  return parsed;
}
