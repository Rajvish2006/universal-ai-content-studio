import dns from 'node:dns/promises';
import net from 'node:net';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal', '.home.arpa'];

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses standard dotted-quad IPv4 AND alternative integer/hex/octal notations
 * (e.g. "2130706433", "0x7f000001", "0177.0.0.1", "127.1") into 4 octets.
 */
export function parseNormalizedIpv4(rawHost: string): [number, number, number, number] | null {
  const host = stripIpv6Brackets(rawHost).replace(/\.$/, '');
  if (!host) return null;

  // Reject anything containing non-IPv4-notation characters
  if (!/^[0-9a-fx.]+$/i.test(host)) return null;

  const parsePart = (part: string): number | null => {
    if (!part) return null;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      const val = Number.parseInt(part, 16);
      return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    if (/^0[0-7]+$/.test(part)) {
      const val = Number.parseInt(part, 8);
      return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    if (/^\d+$/.test(part)) {
      const val = Number.parseInt(part, 10);
      return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    return null;
  };

  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parsePart(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }

  let value = 0;
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    value = nums[0];
  } else if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    value = (nums[0] << 24) | nums[1];
  } else if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    value = (nums[0] << 24) | (nums[1] << 16) | nums[2];
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    value = (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3];
  }
  const unsigned = value >>> 0;
  return [
    (unsigned >>> 24) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 8) & 0xff,
    unsigned & 0xff,
  ];
}

function expandIpv6Hextets(rawHost: string): number[] | null {
  const host = stripIpv6Brackets(rawHost).split('%')[0].toLowerCase();
  if (!host.includes(':')) return null;

  // Replace trailing dotted IPv4 segment (e.g. ::ffff:127.0.0.1) with two hex words
  let working = host;
  const v4TailMatch = working.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4TailMatch) {
    const v4 = parseNormalizedIpv4(v4TailMatch[2]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${v4TailMatch[1]}${hi}:${lo}`;
  }

  const dblIdx = working.split('::');
  if (dblIdx.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  let hextets: number[];
  if (dblIdx.length === 2) {
    const left = parseGroups(dblIdx[0]);
    const right = parseGroups(dblIdx[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const full = parseGroups(working);
    if (!full || full.length !== 8) return null;
    hextets = full;
  }
  return hextets;
}

function extractIpv4FromMappedIpv6(rawHost: string): [number, number, number, number] | null {
  const hextets = expandIpv6Hextets(rawHost);
  if (!hextets) return null;
  const firstFiveZero = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0;
  // IPv4-mapped IPv6: ::ffff:a.b.c.d
  if (firstFiveZero && hextets[5] === 0xffff) {
    return [(hextets[6] >>> 8) & 0xff, hextets[6] & 0xff, (hextets[7] >>> 8) & 0xff, hextets[7] & 0xff];
  }
  // IPv4-compatible IPv6 (deprecated): ::a.b.c.d (excluding :: and ::1)
  if (firstFiveZero && hextets[5] === 0 && (hextets[6] !== 0 || hextets[7] > 1)) {
    return [(hextets[6] >>> 8) & 0xff, hextets[6] & 0xff, (hextets[7] >>> 8) & 0xff, hextets[7] & 0xff];
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    return [(hextets[6] >>> 8) & 0xff, hextets[6] & 0xff, (hextets[7] >>> 8) & 0xff, hextets[7] & 0xff];
  }
  return null;
}

export function isLoopbackIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 127;
}

export function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  return false;
}

export function isAlwaysBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a >= 224) return true; // multicast (224/4) & reserved (240/4)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 192 && b === 0 && octets[2] === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && octets[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && b === 51 && octets[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && octets[2] === 113) return true; // TEST-NET-3
  return false;
}

export function isBlockedIpAddress(
  rawIp: string,
  options: { allowLoopback?: boolean; allowPrivate?: boolean } = {},
): boolean {
  const clean = stripIpv6Brackets(rawIp).split('%')[0];
  if (!clean) return true;

  // Check IPv4-mapped / IPv4-compatible / NAT64 IPv6 first
  const mappedV4 = extractIpv4FromMappedIpv6(clean);
  if (mappedV4) {
    if (isAlwaysBlockedIpv4(mappedV4)) return true;
    if (isLoopbackIpv4(mappedV4)) return !options.allowLoopback;
    if (isPrivateIpv4(mappedV4)) return !options.allowPrivate;
    return false;
  }

  // Check IPv4 (including decimal/hex/octal notations)
  const v4 = parseNormalizedIpv4(clean);
  if (v4) {
    if (isAlwaysBlockedIpv4(v4)) return true;
    if (isLoopbackIpv4(v4)) return !options.allowLoopback;
    if (isPrivateIpv4(v4)) return !options.allowPrivate;
    return false;
  }

  // Check IPv6 via expanded hextets
  const hextets = expandIpv6Hextets(clean);
  if (hextets || net.isIPv6(clean)) {
    const h = hextets ?? [];
    if (h.length === 8) {
      // Unspecified ::
      if (h.every((v) => v === 0)) return true;
      // Loopback ::1
      if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
        return !options.allowLoopback;
      }
      // Link-local fe80::/10
      if ((h[0] & 0xffc0) === 0xfe80) return true;
      // Unique local fc00::/7
      if ((h[0] & 0xfe00) === 0xfc00) return !options.allowPrivate;
      // Multicast ff00::/8
      if ((h[0] & 0xff00) === 0xff00) return true;
      // 6to4 (2002::/16) and Teredo (2001:0000::/32)
      if (h[0] === 0x2002) return true;
      if (h[0] === 0x2001 && h[1] === 0x0000) return true;
    } else {
      return true;
    }
  }

  return false;
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost).replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const v4 = parseNormalizedIpv4(host);
  if (v4 && isLoopbackIpv4(v4)) return true;
  const mappedV4 = extractIpv4FromMappedIpv6(host);
  if (mappedV4 && isLoopbackIpv4(mappedV4)) return true;
  return false;
}

export function validateExternalUrlSync(
  rawUrl: string,
  options: {
    allowLoopback?: boolean;
    allowPrivate?: boolean;
    requireHttps?: boolean;
    label?: string;
  } = {},
): URL {
  const label = options.label || 'URL';
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL.`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Only HTTP/HTTPS ${label.toLowerCase()}s are permitted.`);
  }
  if (options.requireHttps && parsed.protocol !== 'https:') {
    throw new Error(`${label} must start with https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials.`);
  }

  const host = stripIpv6Brackets(parsed.hostname).replace(/\.$/, '').toLowerCase();
  if (!host) {
    throw new Error(`${label} is missing a valid hostname.`);
  }

  const loopback = isLoopbackHostname(host);
  if (BLOCKED_HOSTNAMES.has(host)) {
    if (!(loopback && options.allowLoopback)) {
      throw new Error(`${label} points to a blocked internal/metadata host.`);
    }
  }

  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    if (!(host.endsWith('.localhost') && options.allowLoopback)) {
      throw new Error(`${label} points to a blocked internal hostname.`);
    }
  }

  // Always check literal/alternative IP representations (including decimal/hex/octal IPv4 & IPv6-mapped)
  if (
    parseNormalizedIpv4(host) !== null ||
    extractIpv4FromMappedIpv6(host) !== null ||
    net.isIP(host) !== 0
  ) {
    if (isBlockedIpAddress(host, { allowLoopback: options.allowLoopback, allowPrivate: options.allowPrivate })) {
      throw new Error(`${label} points to a blocked private, loopback, or metadata IP address.`);
    }
  }

  return parsed;
}

export async function validateExternalUrlWithDns(
  rawUrl: string,
  options: {
    allowLoopback?: boolean;
    allowPrivate?: boolean;
    requireHttps?: boolean;
    label?: string;
    lookupFn?: DnsLookupFn;
  } = {},
): Promise<URL> {
  const parsed = validateExternalUrlSync(rawUrl, options);
  const host = stripIpv6Brackets(parsed.hostname).replace(/\.$/, '').toLowerCase();

  // If already a literal IP (or alternative IP notation), sync validation covered it.
  if (parseNormalizedIpv4(host) !== null || net.isIP(host) !== 0) {
    return parsed;
  }

  const lookupFn = options.lookupFn || defaultDnsLookup;
  const addresses = await lookupFn(host);
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`${options.label || 'URL'} hostname could not be resolved.`);
  }

  for (const entry of addresses) {
    if (
      isBlockedIpAddress(entry.address, {
        allowLoopback: options.allowLoopback,
        allowPrivate: options.allowPrivate,
      })
    ) {
      throw new Error(
        `${options.label || 'URL'} resolved to a blocked private, loopback, or metadata IP address.`,
      );
    }
  }

  return parsed;
}

export async function safeFetchExternalUrl(
  rawUrl: string,
  init: RequestInit = {},
  options: {
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
    allowLoopback?: boolean;
    allowPrivate?: boolean;
    requireHttps?: boolean;
    maxRedirects?: number;
    label?: string;
  } = {},
): Promise<Response> {
  const fetchFn = options.fetchFn || fetch;
  const maxRedirects = Math.max(0, Math.min(5, options.maxRedirects ?? 3));
  // Run DNS resolution on real network calls or whenever an explicit lookupFn is provided (tests).
  const shouldCheckDns = Boolean(options.lookupFn) || fetchFn === globalThis.fetch;

  let currentUrl = rawUrl;
  let method = init.method || 'GET';
  let body = init.body;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = shouldCheckDns
      ? await validateExternalUrlWithDns(currentUrl, options)
      : validateExternalUrlSync(currentUrl, options);

    const res = await fetchFn(validated.toString(), {
      ...init,
      method,
      body,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return res;
      }
      if (hop >= maxRedirects) {
        throw new Error(`${options.label || 'URL'} exceeded maximum allowed redirects.`);
      }
      const nextUrl = new URL(location, validated.toString()).toString();
      // Validate the redirect target immediately before following
      if (shouldCheckDns) {
        await validateExternalUrlWithDns(nextUrl, options);
      } else {
        validateExternalUrlSync(nextUrl, options);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method.toUpperCase() === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error(`${options.label || 'URL'} exceeded maximum allowed redirects.`);
}
