// Nomad JS sandbox — page scripts run in a Node vm context with a DOM-backed
// window. It is deliberately small: enough for the scripts agents actually
// meet (DOM writes, redirects, beacons, storage), without pretending to be
// a full V8 browser. Errors in page scripts are collected, never fatal.

import vm from 'node:vm';
import { DEFAULT_USER_AGENT, fetchURL, isTracker } from './net.js';
import { serializeNode, ElementNode, TextNode, DocumentNode } from './dom.js';

// DOM constructor globals: real client utilities (Playwright's injected
// script, site code) do `x instanceof Node/Element` and read constants like
// Node.ELEMENT_NODE. Map them onto Nomad's actual node classes so the
// instanceof checks are truthful for our DOM.
ElementNode.ELEMENT_NODE = 1;
ElementNode.TEXT_NODE = 3;
ElementNode.COMMENT_NODE = 8;
ElementNode.DOCUMENT_NODE = 9;
ElementNode.DOCUMENT_FRAGMENT_NODE = 11;
TextNode.TEXT_NODE = 3;
DocumentNode.DOCUMENT_NODE = 9;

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

// Functional IntersectionObserver: there is no layout/viewport clipping in
// Nomad, so every observed element intersects fully. The callback must
// actually fire — real clients (Puppeteer's click actionability) await it
// and hang forever on a no-op shim.
class IntersectionObserverShim {
  constructor(callback) {
    this._callback = callback;
    this._targets = new Set();
  }
  observe(target) {
    this._targets.add(target);
    queueMicrotask(() => {
      if (!this._targets.has(target)) return;
      const rect = typeof target?.getBoundingClientRect === 'function'
        ? target.getBoundingClientRect()
        : { x: 0, y: 0, width: 100, height: 20, top: 0, left: 0, bottom: 20, right: 100 };
      const rootBounds = { x: 0, y: 0, width: 1280, height: 800, top: 0, left: 0, bottom: 800, right: 1280 };
      try {
        this._callback([{
          target,
          intersectionRatio: 1,
          isIntersecting: true,
          boundingClientRect: rect,
          intersectionRect: rect,
          rootBounds,
          time: performance.now(),
        }], this);
      } catch { /* observer errors are page errors, never fatal */ }
    });
  }
  unobserve(target) { this._targets.delete(target); }
  disconnect() { this._targets.clear(); }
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
  documentShim._anchorNavigate = (href) => { if (!page._pendingNavigation) page._pendingNavigation = String(href); };
  Object.defineProperty(documentShim, 'referrer', { configurable: true, get: () => '' });
  Object.defineProperty(documentShim, 'readyState', { configurable: true, get: () => 'complete' });

  const localStore = page._browser._localStorage;
  const sessionStore = page._browser._sessionStorage;

  // Per-page console shim: page scripts must not be able to mutate the
  // host's console object (sandbox.console === host console was a leak).
  const pageConsole = {
    log: (...a) => console.log(...a),
    info: (...a) => console.info(...a),
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
    debug: (...a) => console.debug(...a),
    trace: (...a) => console.trace(...a),
    dir: (...a) => console.dir(...a),
    table: (...a) => console.table(...a),
  };

  // Timers are tracked on the page so Page.close() can clear everything a
  // page scheduled (previously page intervals survived page/session close).
  const sandboxSetTimeout = (cb, ms, ...args) => {
    let handle;
    const wrapped = (...cbArgs) => { page._timers.delete(handle); if (typeof cb === 'function') cb(...cbArgs); };
    handle = setTimeout(wrapped, ms, ...args);
    if (handle.unref) handle.unref();
    page._timers.add(handle);
    return handle;
  };
  const sandboxClearTimeout = (handle) => { page._timers.delete(handle); clearTimeout(handle); };
  const sandboxSetInterval = (cb, ms, ...args) => {
    const handle = setInterval(cb, ms, ...args);
    if (handle.unref) handle.unref();
    page._timers.add(handle);
    return handle;
  };
  const sandboxClearInterval = (handle) => { page._timers.delete(handle); clearInterval(handle); };

  // Window-level listeners (window 'load' etc.) — previously no-ops, so
  // real pages waiting for `load` never proceeded. Fired by runPageScripts.
  const windowListeners = new Map();
  page._fireWindowEvent = (type, evt) => {
    const event = evt || { type };
    for (const fn of [...(windowListeners.get(type) || [])]) {
      try { fn.call(sandbox, event); } catch { /* page errors are collected by callers where relevant */ }
    }
  };

  // performance was referenced by the rAF shim but never exposed — client
  // utilities (Playwright) call performance.now() and fail without it.
  const pagePerformance = {
    now: () => performance.now(),
    timeOrigin: performance.timeOrigin,
    mark() {}, measure() {}, clearMarks() {}, clearMeasures() {},
    getEntriesByType() { return []; }, getEntriesByName() { return []; }, getEntries() { return []; },
  };

  const sandbox = {
    console: pageConsole,
    performance: pagePerformance,
    requestIdleCallback: (cb) => sandboxSetTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0),
    cancelIdleCallback: sandboxClearTimeout,
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    setInterval: sandboxSetInterval,
    clearInterval: sandboxClearInterval,
    requestAnimationFrame: (cb) => sandboxSetTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: sandboxClearTimeout,
    queueMicrotask,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    Headers, Request, Response,
    Event: EventShim, CustomEvent: EventShim, MouseEvent: EventShim, KeyboardEvent: EventShim,
    Node: ElementNode, Element: ElementNode, HTMLElement: ElementNode, SVGElement: ElementNode,
    SVGSVGElement: ElementNode, MathMLElement: ElementNode,
    HTMLInputElement: ElementNode, HTMLAnchorElement: ElementNode, HTMLButtonElement: ElementNode,
    HTMLDivElement: ElementNode, HTMLSpanElement: ElementNode, HTMLParagraphElement: ElementNode,
    HTMLHeadingElement: ElementNode, HTMLFormElement: ElementNode, HTMLSelectElement: ElementNode,
    HTMLTextAreaElement: ElementNode, HTMLImageElement: ElementNode, HTMLLIElement: ElementNode,
    HTMLUListElement: ElementNode, HTMLTableElement: ElementNode, HTMLBodyElement: ElementNode,
    Text: TextNode, Comment: TextNode, Document: DocumentNode, DocumentFragment: ElementNode,
    XMLSerializer: XMLSerializerShim,
    MutationObserver: ObserverShim, IntersectionObserver: IntersectionObserverShim, ResizeObserver: ObserverShim,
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
    getComputedStyle() { return new Proxy({ getPropertyValue: () => '' }, { get: (t, p) => (p in t ? t[p] : '') }); },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; },
    fetch: async (input, init = {}) => {
      const u = typeof input === 'string' ? new URL(input, page._url).href : input.url;
      if (page._browser._blockTrackers && isTracker(u)) throw new TypeError(`Blocked tracker request: ${u}`);
      const res = await fetchURL(u, {
        userAgent,
        jar: page._browser._jar,
        blockTrackers: page._browser._blockTrackers,
        timeoutMs: page._browser._timeoutMs,
        allowPrivateHosts: page._browser._allowPrivateHosts,
        allowFileAccess: page._browser._allowFileAccess,
        maxResponseBytes: page._browser._maxResponseBytes,
        extraHeaders: page._browser._extraHeaders,
        signal: page._navAbort?.signal,
      });
      if (res.blocked) throw new TypeError(`Blocked tracker request: ${u}`);
      return new Response(res.body, { status: res.status || 200, headers: res.headers });
    },
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = documentShim;
  sandbox.addEventListener = (type, fn) => {
    const key = String(type);
    if (!windowListeners.has(key)) windowListeners.set(key, []);
    windowListeners.get(key).push(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    const key = String(type);
    if (windowListeners.has(key)) windowListeners.set(key, windowListeners.get(key).filter((f) => f !== fn));
  };
  sandbox.dispatchEvent = (evt) => {
    const type = typeof evt === 'string' ? evt : evt?.type;
    if (type) page._fireWindowEvent(type, typeof evt === 'string' ? { type } : evt);
    return true;
  };

  // WASM code generation off. String code generation (eval/Function) stays
  // ON deliberately: Playwright's in-page utility evaluates functions via
  // `new Function` inside the page context — disabling it breaks real CDP
  // clients (verified). Page scripts are arbitrary JS in this context
  // either way; isolation here means "no Node builtins/host globals", and
  // node:vm is documented as a containment aid, not a hardened security
  // boundary against hostile pages — see SECURITY.md.
  const context = vm.createContext(sandbox, {
    name: 'nomad',
    codeGeneration: { wasm: false },
  });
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
          allowPrivateHosts: page._browser._allowPrivateHosts,
        allowFileAccess: page._browser._allowFileAccess,
        maxResponseBytes: page._browser._maxResponseBytes,
        extraHeaders: page._browser._extraHeaders,
          signal: page._navAbort?.signal,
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
  // Lifecycle parity with real browsers: scripts run during parsing, then
  // DOMContentLoaded fires on document, then 'load' on window. Real pages
  // widely gate their work on these events.
  try {
    if (typeof page._document.dispatchEvent === 'function') {
      page._document.dispatchEvent({ type: 'DOMContentLoaded', target: page._document });
    }
  } catch (err) {
    errors.push({ src: '(DOMContentLoaded)', message: String(err?.message || err) });
  }
  try { page._fireWindowEvent?.('load', { type: 'load' }); }
  catch (err) { errors.push({ src: '(load)', message: String(err?.message || err) }); }
  return errors;
}

export function evaluateInContext(context, expression) {
  if (typeof expression === 'function') {
    return vm.runInContext(`(${expression.toString()})()`, context, { timeout: 5000 });
  }
  return vm.runInContext(String(expression), context, { timeout: 5000 });
}
