// Nomad JS sandbox — page scripts run in a Node vm context with a DOM-backed
// window. It is deliberately small: enough for the scripts agents actually
// meet (DOM writes, redirects, beacons, storage), without pretending to be
// a full V8 browser. Errors in page scripts are collected, never fatal.

import vm from 'node:vm';
import { DEFAULT_USER_AGENT, fetchURL, isTracker } from './net.js';
import { serializeNode } from './dom.js';

class XMLSerializerShim {
  serializeToString(node) {
    if (!node) return '';
    return serializeNode(node);
  }
}
class ObserverShim {
  constructor() {}
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

class StorageShim {
  constructor(store) { this._store = store; }
  getItem(k) { const v = this._store.get(String(k)); return v === undefined ? null : v; }
  setItem(k, v) { this._store.set(String(k), String(v)); }
  removeItem(k) { this._store.delete(String(k)); }
  clear() { this._store.clear(); }
  key(i) { return [...this._store.keys()][i] ?? null; }
  get length() { return this._store.size; }
}

class EventShim {
  constructor(type, init = {}) { this.type = String(type); Object.assign(this, init); this.target = null; }
  preventDefault() {}
  stopPropagation() {}
}

export function createSandboxContext(page, { userAgent = DEFAULT_USER_AGENT } = {}) {
  const doc = page._document;
  const url = new URL(page._url || 'about:blank');

  const documentShim = doc;
  // document.cookie backed by the browser jar
  Object.defineProperty(documentShim, 'cookie', {
    configurable: true,
    get() {
      return page._browser._jar.all().map((c) => `${c.name}=${c.value}`).join('; ');
    },
    set(v) {
      const pair = String(v).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) page._browser._jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim(), url.hostname);
    },
  });
  Object.defineProperty(documentShim, 'referrer', { configurable: true, get: () => '' });
  Object.defineProperty(documentShim, 'readyState', { configurable: true, get: () => 'complete' });

  const localStore = page._browser._localStorage;
  const sessionStore = page._browser._sessionStorage;

  const sandbox = {
    console,
    setTimeout: (...a) => { const t = setTimeout(...a); if (t.unref) t.unref(); return t; },
    clearTimeout,
    setInterval: (...a) => { const t = setInterval(...a); if (t.unref) t.unref(); return t; },
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
    queueMicrotask,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    Headers, Request, Response,
    Event: EventShim, CustomEvent: EventShim, MouseEvent: EventShim, KeyboardEvent: EventShim,
    XMLSerializer: XMLSerializerShim,
    MutationObserver: ObserverShim, IntersectionObserver: ObserverShim, ResizeObserver: ObserverShim,
    scrollTo() {}, scrollBy() {}, scroll() {},
    getSelection() { return { toString: () => '', rangeCount: 0, removeAllRanges() {}, addRange() {} }; },
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    navigator: {
      userAgent,
      platform: 'Linux x86_64',
      language: 'en-US',
      languages: ['en-US', 'en'],
      webdriver: false,
      onLine: true,
    },
    location: {
      href: page._url,
      origin: url.origin === 'null' ? '' : url.origin,
      protocol: url.protocol,
      host: url.host,
      hostname: url.hostname,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      assign(u) { page._pendingNavigation = String(u); },
      replace(u) { page._pendingNavigation = String(u); },
      reload() {},
      toString() { return page._url; },
    },
    history: { pushState() {}, replaceState() {}, back() {}, forward() {}, go() {}, length: 1 },
    localStorage: new StorageShim(localStore),
    sessionStorage: new StorageShim(sessionStore),
    alert() {}, confirm() { return true; }, prompt() { return null; },
    open() { return null; },
    getComputedStyle() { return new Proxy({}, { get: () => '' }); },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; },
    fetch: async (input, init = {}) => {
      const u = typeof input === 'string' ? new URL(input, page._url).href : input.url;
      if (page._browser._blockTrackers && isTracker(u)) throw new TypeError(`Blocked tracker request: ${u}`);
      const res = await fetchURL(u, {
        userAgent,
        jar: page._browser._jar,
        blockTrackers: page._browser._blockTrackers,
        timeoutMs: page._browser._timeoutMs,
      });
      return new Response(res.body, { status: res.status || 200, headers: res.headers });
    },
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = documentShim;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = () => true;

  const context = vm.createContext(sandbox, { name: 'nomad' });
  return context;
}

/** Run inline scripts; optionally fetch+run external scripts (trackers skipped). */
export async function runPageScripts(page, { external = true } = {}) {
  const scripts = page._document.querySelectorAll('script');
  const errors = [];
  for (const script of scripts) {
    const src = script.getAttribute('src');
    const type = (script.getAttribute('type') || '').trim();
    if (type && !['text/javascript', 'application/javascript', 'module', 'text/ecmascript'].includes(type)) continue;
    try {
      if (src) {
        if (!external) continue;
        const abs = new URL(src, page._url).href;
        if (page._browser._blockTrackers && isTracker(abs)) continue;
        const res = await fetchURL(abs, {
          userAgent: page._browser._userAgent,
          jar: page._browser._jar,
          blockTrackers: page._browser._blockTrackers,
          timeoutMs: page._browser._timeoutMs,
        });
        if (res.status >= 200 && res.status < 300 && res.body) {
          vm.runInContext(res.body, page._context, { filename: abs, timeout: 2000 });
        }
      } else {
        const code = script.textContent;
        if (code && code.trim()) vm.runInContext(code, page._context, { filename: `${page._url}#inline-script`, timeout: 2000 });
      }
    } catch (err) {
      errors.push({ src: src || '(inline)', message: String(err?.message || err) });
    }
  }
  return errors;
}

export function evaluateInContext(context, expression) {
  if (typeof expression === 'function') {
    return vm.runInContext(`(${expression.toString()})()`, context, { timeout: 5000 });
  }
  return vm.runInContext(String(expression), context, { timeout: 5000 });
}
