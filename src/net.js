// Nomad network layer — fetch with per-session cookies, tracker blocking, timing.
// No browser process, no rasteriser, no font shaping: bytes in, DOM out.
//
// Security posture (see SECURITY.md and docs/audit.md):
//  - Only http(s) URLs are fetched over the network. file: is DENIED by
//    default (opt in with allowFileAccess / --allow-file for explicit local
//    tooling); data: is handled locally with a size cap.
//  - Private / loopback / link-local hosts are blocked by default so an
//    agent (or a hostile page) cannot reach localhost, LAN services or
//    cloud metadata endpoints (169.254.169.254). Pass
//    `allowPrivateHosts: true` (Browser option / --allow-private CLI flag)
//    for local development servers and test fixtures.
//  - Redirects are followed manually, re-validating every hop the same way,
//    so a public URL cannot 302 into a private target.
//  - DNS is resolved once per hop and the *same* resolved addresses are
//    validated and then connected to (IP pinning with Host/SNI preserved),
//    closing the check-vs-connect DNS-rebinding TOCTOU.
//  - Response bodies are capped (maxResponseBytes, default 10 MiB) while
//    streaming, so a hostile server cannot exhaust host memory.
//  - Transport is HTTP/1.1 via node:http/https (no HTTP/2-only origins).

import { readFile, stat } from 'node:fs/promises';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { NOMAD_VERSION } from './version.js';

export const DEFAULT_USER_AGENT =
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Nomad/${NOMAD_VERSION} Chrome/126.0 Safari/537.36`;

// Substrings matched against hostnames / URLs. Trackers are pure cost for an
// agent: they render nothing, answer nothing, and slow every session down.
export const TRACKER_HOSTS = [
  'doubleclick.net', 'googletagmanager.com', 'google-analytics.com',
  'facebook.net', 'connect.facebook.net', 'analytics.twitter.com',
  'snap.licdn.com', 'bat.bing.com', 'clarity.ms', 'fullstory.com',
  'hotjar.com', 'mixpanel.com', 'segment.io', 'segment.com',
  'amplitude.com', 'mouseflow.com', 'smartlook.com', 'tiktok.com/pixel',
  'px.ads.linkedin.com', 'ads.yahoo.com', 'scorecardresearch.com',
];

export function isTracker(url) {
  let host = '';
  try { host = new URL(url).host; } catch { return false; }
  const u = String(url);
  return TRACKER_HOSTS.some((t) => host.includes(t) || u.includes(t));
}

export class BlockedUrlError extends Error {
  constructor(message, url) {
    super(message);
    this.name = 'BlockedUrlError';
    this.code = 'NOMAD_BLOCKED_URL';
    this.url = url;
  }
}

function parseIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts;
}

export function isPrivateIPv4(host) {
  const p = parseIPv4(host);
  if (!p) return false;
  const [a, b] = p;
  if (a === 0) return true;                                    // 0.0.0.0/8 "this host"
  if (a === 10) return true;                                   // 10.0.0.0/8 private
  if (a === 127) return true;                                  // loopback
  if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true;                     // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true;                     // link-local (incl. cloud metadata)
  if (a === 100 && b >= 64 && b <= 127) return true;           // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && p[2] === 0) return true;         // 192.0.0.0/24 IETF special
  if (a === 198 && (b === 18 || b === 19)) return true;        // benchmarking
  if (a >= 224) return true;                                   // multicast + reserved
  return false;
}

export function isPrivateIPv6(host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  const zone = h.indexOf('%');
  if (zone !== -1) h = h.slice(0, zone);
  if (!h.includes(':')) return false;
  if (h === '::' || h === '::1') return true;                  // unspecified / loopback
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (mapped) return isPrivateIPv4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
    return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = h.split(':')[0];
  if (first === '') {
    return true; // ::/96-ish unspecified-space forms are not routable targets
  }
  const firstVal = parseInt(first, 16);
  if (Number.isNaN(firstVal)) return false;
  if (firstVal >= 0xfe80 && firstVal <= 0xfebf) return true;   // fe80::/10 link-local
  if (firstVal >= 0xfc00 && firstVal <= 0xfdff) return true;   // fc00::/7 unique-local
  if (firstVal === 0x2001 && h.startsWith('2001:db8:')) return true; // documentation
  if (firstVal >= 0xff00) return true;                         // multicast
  return false;
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp'];

export function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^\[/, '').replace(/\]$/, '');
  if (!h) return true;
  if (h === 'localhost') return true;
  if (net.isIP(h) === 4) return isPrivateIPv4(h);
  if (net.isIP(h) === 6) return isPrivateIPv6(h);
  if (BLOCKED_HOST_SUFFIXES.some((s) => h.endsWith(s))) return true;
  return false;
}

/**
 * Validate a URL for fetching. Throws BlockedUrlError for anything that
 * must not be fetched.
 */
export function assertSafeUrl(rawUrl, { allowPrivateHosts = false } = {}) {
  let u;
  try { u = new URL(String(rawUrl)); }
  catch { throw new BlockedUrlError(`Invalid URL: ${rawUrl}`, String(rawUrl)); }

  if (u.protocol === 'data:' || u.protocol === 'file:') return u;

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BlockedUrlError(`Unsupported URL scheme "${u.protocol}": only http(s) URLs are fetched over the network`, String(rawUrl));
  }
  if (!u.hostname) throw new BlockedUrlError(`URL has no host: ${rawUrl}`, String(rawUrl));
  if (u.username || u.password) {
    throw new BlockedUrlError('URLs with embedded credentials are not allowed', String(rawUrl));
  }
  if (!allowPrivateHosts && isPrivateHostname(u.hostname)) {
    throw new BlockedUrlError(
      `Blocked private/localhost host "${u.hostname}". `
      + 'Pass allowPrivateHosts: true (or --allow-private) if this is a deliberate local-dev target.',
      String(rawUrl),
    );
  }
  return u;
}

/** Resolve a hostname and reject if ANY answer is private. */
export async function assertHostResolvesPublic(hostname, { allowPrivateHosts = false } = {}) {
  if (allowPrivateHosts) return;
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h || net.isIP(h)) return;
  let records;
  try {
    records = await dns.lookup(h, { all: true, verbatim: true });
  } catch {
    return; // DNS failure surfaces as a normal connect error below
  }
  for (const r of records || []) {
    const addr = r.address;
    const bad = r.family === 6 ? isPrivateIPv6(addr) : isPrivateIPv4(addr);
    if (bad) {
      throw new BlockedUrlError(
        `Blocked host "${h}": it resolves to a private/loopback address (${addr})`,
        h,
      );
    }
  }
}

async function assertSafeHttpUrl(rawUrl, opts) {
  // Used for every network hop incl. redirect targets: unlike a direct
  // fetchURL() call, redirect targets may only be http(s) — a public URL
  // must not be able to 302 into file:, data: or any other scheme.
  const u = assertSafeUrl(rawUrl, opts);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BlockedUrlError(`Blocked redirect to non-http(s) scheme "${u.protocol}"`, String(rawUrl));
  }
  await assertHostResolvesPublic(u.hostname, opts);
  return u;
}

function combineSignals(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const ctrl = new AbortController();
  for (const s of list) {
    if (s.aborted) { ctrl.abort(s.reason); break; }
    s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true });
  }
  return ctrl.signal;
}

const MAX_COOKIES = 300;
const MAX_COOKIE_VALUE_BYTES = 4096;

function cookieKey(domain, path, name) { return `${domain}|${path}|${name}`; }
function domainMatches(host, domain) {
  if (!domain) return true;
  const d = String(domain).toLowerCase();
  return host === d || host.endsWith('.' + d);
}
function pathMatches(requestPath, cookiePath) {
  if (!cookiePath || cookiePath === '/') return true;
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

export class CookieJar {
  // Keyed by domain|path|name (RFC 6265 storage model): same-name cookies
  // from different sites no longer overwrite or leak into each other.
  constructor() { this._cookies = new Map(); }
  set(name, value, domain = '', path = '/', { secure = false, httpOnly = false } = {}) {
    const n = String(name);
    const v = String(value);
    if (!n || Buffer.byteLength(v) > MAX_COOKIE_VALUE_BYTES) return;
    const dom = String(domain || '').toLowerCase().replace(/^\./, '');
    const key = cookieKey(dom, path || '/', n);
    this._cookies.delete(key); // re-insert to refresh eviction order
    this._cookies.set(key, {
      name: n, value: v, domain: dom,
      path: path || '/', secure: !!secure, httpOnly: !!httpOnly,
    });
    while (this._cookies.size > MAX_COOKIES) {
      this._cookies.delete(this._cookies.keys().next().value); // evict oldest
    }
  }
  delete(name) {
    const n = String(name);
    for (const [key, c] of this._cookies) if (c.name === n) this._cookies.delete(key);
  }
  clear() { this._cookies.clear(); }
  get size() { return this._cookies.size; }
  all() { return [...this._cookies.values()].map((c) => ({ ...c })); }
  headerFor(url) {
    let u;
    try { u = new URL(url); } catch { return ''; }
    const host = u.hostname.toLowerCase();
    const pairs = [];
    for (const c of this._cookies.values()) {
      if (!domainMatches(host, c.domain)) continue;
      if (!pathMatches(u.pathname || '/', c.path)) continue;
      if (c.secure && u.protocol !== 'https:') continue;
      pairs.push(`${c.name}=${c.value}`);
    }
    return pairs.join('; ');
  }
  setFromHeaders(headers, url) {
    let setCookies = [];
    if (typeof headers.getSetCookie === 'function') setCookies = headers.getSetCookie();
    else if (headers.get && headers.get('set-cookie')) setCookies = [headers.get('set-cookie')];
    let host = '';
    let protocol = '';
    try { const u = new URL(url); host = u.hostname.toLowerCase(); protocol = u.protocol; } catch { /* ignore */ }
    for (const raw of setCookies) {
      const [pair, ...rest] = String(raw).split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = host;
      let path = '/';
      let secure = false;
      let httpOnly = false;
      let domainAttr = null;
      for (const attr of rest) {
        const i = attr.indexOf('=');
        const k = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const v = i === -1 ? '' : attr.slice(i + 1).trim();
        if (k === 'domain' && v) domainAttr = v.replace(/^\./, '').toLowerCase();
        else if (k === 'path' && v.startsWith('/')) path = v;
        else if (k === 'secure') secure = true;
        else if (k === 'httponly') httpOnly = true;
      }
      // RFC 6265 §5.3: a server may only set Domain for itself or a parent
      // domain of the responding host — anything else is cookie injection.
      if (domainAttr) {
        if (!domainMatches(host, domainAttr)) continue;
        domain = domainAttr;
      }
      if (secure && protocol !== 'https:' && protocol !== 'http:') continue;
      this.set(name, value, domain, path, { secure, httpOnly });
    }
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

function toHeaders(rawHeaders) {
  const h = new Headers();
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (Array.isArray(v)) for (const item of v) h.append(k, String(item));
    else if (v !== undefined) h.append(k, String(v));
  }
  return h;
}

function tooLargeError(limit) {
  const err = new Error(`Response body exceeds maxResponseBytes (${limit} bytes)`);
  err.code = 'NOMAD_RESPONSE_TOO_LARGE';
  return err;
}

function requestPinned(addr, u, headers, { signal, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const isHttps = u.protocol === 'https:';
    const options = {
      protocol: u.protocol,
      hostname: addr.address,
      family: addr.family || undefined,
      port: u.port ? Number(u.port) : (isHttps ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'GET',
      headers: { ...headers, host: u.host },
      signal,
    };
    if (isHttps) {
      const hn = u.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(hn) === 0) options.servername = hn; // SNI + cert verification against the real name
    }
    const lib = isHttps ? https : http;
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    const req = lib.request(options, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (maxResponseBytes > 0 && total > maxResponseBytes) {
          fail(tooLargeError(maxResponseBytes));
          req.destroy(); // plain destroy: passing err here becomes an uncaught stream error
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode,
          headers: toHeaders(res.headers),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

/**
 * Resolve once, validate every resolved address, then connect to the
 * validated IPs (Host header / TLS SNI still carry the original hostname).
 * The addresses that were checked are the addresses that are connected to:
 * no second resolution exists for a rebinding attacker to poison.
 */
async function fetchPinned(current, { headers, signal, allowPrivateHosts, maxResponseBytes }) {
  const u = new URL(current);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    try { addresses = await dns.lookup(host, { all: true, verbatim: true }); }
    catch { addresses = []; }
    if (!addresses.length) addresses = [{ address: host, family: undefined }];
  }
  if (!allowPrivateHosts) {
    for (const a of addresses) {
      if (!net.isIP(a.address)) continue;
      const bad = a.family === 6 || String(a.address).includes(':')
        ? isPrivateIPv6(a.address)
        : isPrivateIPv4(a.address);
      if (bad) {
        throw new BlockedUrlError(
          `Blocked host "${host}": it resolves to a private/loopback address (${a.address})`,
          current,
        );
      }
    }
  }
  let lastErr = null;
  for (const addr of addresses) {
    try {
      return await requestPinned(addr, u, headers, { signal, maxResponseBytes });
    } catch (err) {
      if (signal?.aborted || err?.code === 'NOMAD_RESPONSE_TOO_LARGE') throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to connect to ${host}`);
}

/**
 * Fetch a URL as text. Handles http(s) (with validated redirects), file://
 * (denied unless allowFileAccess) and data: URLs.
 * Returns { status, url, headers, body, ms, blocked, redirects }.
 *
 * Options:
 *  - allowPrivateHosts (default false): permit loopback/private targets —
 *    intended for local development and test fixtures only.
 *  - allowFileAccess (default false): permit explicit file:// reads.
 *  - maxResponseBytes (default 10 MiB; 0 = unlimited): response cap.
 *  - maxRedirects (default 10)
 *  - signal: caller AbortSignal; combined with the timeout.
 */
export async function fetchURL(url, {
  userAgent = DEFAULT_USER_AGENT,
  timeoutMs = 30000,
  jar = null,
  blockTrackers = false,
  allowPrivateHosts = false,
  allowFileAccess = false,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  extraHeaders = null,
  maxRedirects = 10,
  signal = undefined,
} = {}) {
  const target = String(url);
  const started = performance.now();

  if (blockTrackers && isTracker(target)) {
    return { status: 0, url: target, headers: new Headers(), body: '', ms: performance.now() - started, blocked: true, redirects: 0 };
  }

  assertSafeUrl(target, { allowPrivateHosts });

  if (target.startsWith('data:')) {
    const comma = target.indexOf(',');
    if (comma === -1) throw new TypeError(`Invalid data: URL (missing ','): ${target.slice(0, 80)}…`);
    const meta = target.slice(5, comma);
    const data = target.slice(comma + 1);
    const body = meta.includes('base64') ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
    if (maxResponseBytes > 0 && Buffer.byteLength(body) > maxResponseBytes) {
      throw tooLargeError(maxResponseBytes);
    }
    return { status: 200, url: target, headers: new Headers(), body, ms: performance.now() - started, blocked: false, redirects: 0 };
  }

  if (target.startsWith('file://')) {
    if (!allowFileAccess) {
      throw new BlockedUrlError(
        'file:// access is disabled by default. Pass allowFileAccess: true (library) or --allow-file (CLI) only for explicit local files you intend to read.',
        target,
      );
    }
    const u = new URL(target);
    if (u.hostname && u.hostname !== 'localhost') {
      throw new BlockedUrlError(`file:// URLs with a non-local host are not allowed: ${target}`, target);
    }
    const path = decodeURIComponent(u.pathname);
    if (maxResponseBytes > 0) {
      const st = await stat(path);
      if (st.size > maxResponseBytes) throw tooLargeError(maxResponseBytes);
    }
    const body = await readFile(path, 'utf8');
    return { status: 200, url: target, headers: new Headers(), body, ms: performance.now() - started, blocked: false, redirects: 0 };
  }

  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const fetchSignal = combineSignals([timeoutSignal, signal]);

  let current = target;
  let prevHostname = null;
  for (let hop = 0; ; hop++) {
    if (blockTrackers && isTracker(current)) {
      return { status: 0, url: current, headers: new Headers(), body: '', ms: performance.now() - started, blocked: true, redirects: hop };
    }
    // allowPrivateHosts covers the explicitly requested host. A redirect may
    // stay on a private host only if it is the SAME host as the previous
    // hop (e.g. a local dev server redirecting / -> /login); hopping to a
    // different private host (e.g. cloud metadata) is always blocked.
    const sameAsPrev = prevHostname === null || new URL(current).hostname === prevHostname;
    await assertSafeHttpUrl(current, { allowPrivateHosts: allowPrivateHosts && sameAsPrev });

    const headers = {
      'user-agent': userAgent,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'identity',
    };
    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (typeof v === 'string' && v && k.toLowerCase() !== 'cookie' && k.toLowerCase() !== 'host') headers[k.toLowerCase()] = v;
      }
    }
    const cookie = jar ? jar.headerFor(current) : '';
    if (cookie) headers.cookie = cookie;

    const response = await fetchPinned(current, {
      headers,
      signal: fetchSignal,
      allowPrivateHosts: allowPrivateHosts && sameAsPrev,
      maxResponseBytes,
    });
    if (jar) jar.setFromHeaders(response.headers, current);

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        return { status: response.status, url: current, headers: response.headers, body: '', ms: performance.now() - started, blocked: false, redirects: hop };
      }
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) fetching ${target}`);
      }
      let next;
      try { next = new URL(location, current).href; }
      catch { throw new BlockedUrlError(`Invalid redirect Location "${location}" from ${current}`, current); }
      if (blockTrackers && isTracker(next)) {
        return { status: 0, url: next, headers: new Headers(), body: '', ms: performance.now() - started, blocked: true, redirects: hop + 1 };
      }
      prevHostname = new URL(current).hostname;
      current = next; // re-validated at the top of the next iteration
      continue;
    }

    return {
      status: response.status,
      url: current,
      headers: response.headers,
      body: response.body,
      ms: performance.now() - started,
      blocked: false,
      redirects: hop,
    };
  }
}
