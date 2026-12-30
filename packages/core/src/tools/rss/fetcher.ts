import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { parseFeed } from "./parser.js";
import type { ParsedFeed } from "./types.js";

// ────────────────────────────────────────
// Feed fetching logic
// ────────────────────────────────────────
// Stateless - no store dependency. Returns parsed feed data
// for the cache layer or subscribe flow to use.

// Loopback, private, link-local and other addresses that are not public.
// IPv4 rules also cover the same address written as IPv6 (::ffff:a.b.c.d).
const PRIVATE = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
] as const) PRIVATE.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10]] as const) {
  PRIVATE.addSubnet(address, prefix, "ipv6");
}

function isPrivateAddress(address: string): boolean {
  return PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/** The host of a URL, without IPv6 brackets or trailing dots. */
function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$|\.+$/g, "");
}

function privateAddressError(url: string): Error {
  return new Error(`Feed URL "${url}" resolves to a private/reserved address and is not allowed.`);
}

/**
 * Validate a feed URL to prevent SSRF attacks.
 * Only http/https to public hostnames are allowed.
 * Exported for testing.
 */
export function validateFeedUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid feed URL: "${url}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Feed URL must use http or https (got "${parsed.protocol}").`
    );
  }

  const host = hostOf(parsed);
  const blocked = isIP(host)
    ? isPrivateAddress(host)
    : /^(.+\.)?localhost$/.test(host) || host === "metadata.google.internal";
  if (blocked) throw privateAddressError(url);
}

/** Rejects a public-looking name that points to a private address. */
async function checkResolvedAddress(url: string): Promise<void> {
  const host = hostOf(new URL(url));
  if (isIP(host)) return;
  // If the lookup fails, the fetch reports it.
  const addresses = await lookup(host, { all: true }).catch(() => []);
  if (addresses.some(({ address }) => isPrivateAddress(address))) throw privateAddressError(url);
}

const MAX_REDIRECTS = 5;

/** Fetches a URL, checking every redirect target the same way as the URL itself. */
async function fetchPublic(url: string, init: RequestInit): Promise<Response> {
  let target = url;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    validateFeedUrl(target);
    await checkResolvedAddress(target);
    const response = await fetch(target, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return response;
    await response.body?.cancel();
    // Headers are read as Latin-1, but unescaped letters in them are UTF-8.
    target = new URL(Buffer.from(location, "latin1").toString("utf8"), target).toString();
  }
  throw new Error(`Too many redirects fetching ${url}`);
}

/**
 * Fetch a single feed URL and return the parsed result.
 * Uses native fetch (Node 18+).
 */
export async function fetchFeedContent(url: string): Promise<ParsedFeed> {
  const response = await fetchPublic(url, {
    headers: {
      "User-Agent": "FoundersOS-RSS/0.2 (+https://github.com/ourthinktank/founders-os)",
      Accept: "application/rss+xml, application/atom+xml, application/json, text/xml, */*",
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText} fetching ${url}`);
  }

  // Guard against memory exhaustion from unexpectedly large feeds.
  const MAX_FEED_BYTES = 5 * 1024 * 1024; // 5 MB
  const contentLength = parseInt(response.headers.get("content-length") ?? "0", 10);
  if (!isNaN(contentLength) && contentLength > MAX_FEED_BYTES) {
    throw new Error(
      `Feed response too large (${(contentLength / 1024 / 1024).toFixed(1)} MB). Maximum allowed is 5 MB.`
    );
  }

  // Stream the body and enforce the cap even when Content-Length is absent.
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(`Unable to read response body from ${url}`);
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_FEED_BYTES) {
      await reader.cancel();
      throw new Error(
        `Feed response exceeded 5 MB size limit while streaming from ${url}`
      );
    }
    chunks.push(value);
  }
  const body = new TextDecoder().decode(
    chunks.reduce((acc, chunk) => {
      const merged = new Uint8Array(acc.length + chunk.length);
      merged.set(acc);
      merged.set(chunk, acc.length);
      return merged;
    }, new Uint8Array(0))
  );

  return parseFeed(body);
}

/**
 * Split an array into chunks of a given size.
 */
export function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
