// Nomad network layer — fetch with per-session cookies, tracker blocking, timing.
// No browser process, no rasteriser, no font shaping: bytes in, DOM out.

import { readFile } from 'node:fs/promises';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Nomad/0.1.0 Chrome/126.0 Safari/537.36';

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

export class CookieJar {
  constructor() { this._cookies = new Map(); } // name -> {value, domain, path}
  set(name, value, domain = '') {
    this._cookies.set(String(name), { value: String(value), domain, path: '/' });
  }
  delete(name) { this._cookies.delete(String(name)); }
  clear() { this._cookies.clear(); }
  get size() { return this._cookies.size; }
  all() { return [...this._cookies.entries()].map(([name, c]) => ({ name, value: c.value, domain: c.domain, path: c.path })); }
  headerFor(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* about:blank etc */ }
    const pairs = [];
    for (const [name, c] of this._cookies) {
      if (!c.domain || host.endsWith(c.domain) || host === c.domain) pairs.push(`${name}=${c.value}`);
    }
    return pairs.join('; ');
  }
  setFromHeaders(headers, url) {
    let setCookies = [];
    if (typeof headers.getSetCookie === 'function') setCookies = headers.getSetCookie();
    else if (headers.get && headers.get('set-cookie')) setCookies = [headers.get('set-cookie')];
    let host = '';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    for (const raw of setCookies) {
      const [pair, ...rest] = String(raw).split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = host;
      for (const attr of rest) {
        const [k, v] = attr.split('=').map((s) => s.trim());
        if (k && k.toLowerCase() === 'domain' && v) domain = v.replace(/^\./, '');
      }
      this.set(name, value, domain);
    }
  }
}

/**
 * Fetch a URL as text. Handles http(s), file:// and data: URLs.
 * Returns { status, url, headers, body, ms, blocked }.
 */
export async function fetchURL(url, {
  userAgent = DEFAULT_USER_AGENT,
  timeoutMs = 30000,
  jar = null,
  blockTrackers = false,
} = {}) {
  const target = String(url);
  const started = performance.now();

  if (blockTrackers && isTracker(target)) {
    return { status: 0, url: target, headers: new Headers(), body: '', ms: performance.now() - started, blocked: true };
  }

  if (target.startsWith('data:')) {
    const comma = target.indexOf(',');
    const meta = target.slice(5, comma);
    const data = target.slice(comma + 1);
    const body = meta.includes('base64') ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
    return { status: 200, url: target, headers: new Headers(), body, ms: performance.now() - started, blocked: false };
  }

  if (target.startsWith('file://')) {
    const path = decodeURIComponent(new URL(target).pathname);
    const body = await readFile(path, 'utf8');
    return { status: 200, url: target, headers: new Headers(), body, ms: performance.now() - started, blocked: false };
  }

  const headers = {
    'user-agent': userAgent,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };
  const cookie = jar ? jar.headerFor(target) : '';
  if (cookie) headers.cookie = cookie;

  const response = await fetch(target, {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (jar) jar.setFromHeaders(response.headers, response.url || target);
  const body = await response.text();
  return {
    status: response.status,
    url: response.url || target,
    headers: response.headers,
    body,
    ms: performance.now() - started,
    blocked: false,
  };
}
