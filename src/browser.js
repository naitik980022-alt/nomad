// Nomad Browser — one isolated session: own cookies, own storage, own pages.
// Agents get a fresh one per task; nothing bleeds between runs.

import { CookieJar, DEFAULT_USER_AGENT, DEFAULT_MAX_RESPONSE_BYTES } from './net.js';
import { Page } from './page.js';

export { NOMAD_VERSION } from './version.js';

export class Browser {
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    js = true,
    externalScripts = true,
    blockTrackers = true,
    timeoutMs = 30000,
    // Security: private/loopback hosts are blocked by default (SSRF guard).
    // Opt in only for deliberate local-dev targets / test fixtures.
    allowPrivateHosts = false,
    // Security: file:// reads are denied by default (local-file disclosure
    // guard). Opt in only when the caller explicitly intends local files.
    allowFileAccess = false,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    // Page-script isolation: 'process' (default) runs scripts in a
    // restricted child process; 'vm' is the legacy in-process mode, kept
    // for CDP object identity and as an explicit opt-out. See SECURITY.md.
    scriptIsolation = 'process',
    scriptSettleMs = 500,
    // Resource limits (0 = unlimited). Defaults bound runaway agents.
    maxPages = 32,
    maxConcurrentNavigations = 8,
  } = {}) {
    this._userAgent = userAgent;
    this._js = js;
    this._externalScripts = externalScripts;
    this._blockTrackers = blockTrackers;
    this._timeoutMs = timeoutMs;
    this._allowPrivateHosts = allowPrivateHosts;
    this._allowFileAccess = allowFileAccess;
    this._maxResponseBytes = maxResponseBytes;
    if (!['process', 'vm'].includes(scriptIsolation)) {
      throw new Error(`scriptIsolation must be 'process' or 'vm', got: ${scriptIsolation}`);
    }
    this._scriptIsolation = scriptIsolation;
    this._scriptSettleMs = scriptSettleMs;
    this._maxPages = maxPages;
    this._maxConcurrentNavigations = maxConcurrentNavigations;
    this._newDocumentScripts = []; // {identifier, source} from CDP Page.addScriptToEvaluateOnNewDocument
    this._extraHeaders = {}; // from CDP Network.setExtraHTTPHeaders
    this._jar = new CookieJar();
    this._localStorage = new Map();
    this._sessionStorage = new Map();
    this._pages = new Set();
    this._closed = false;
    this._activeNavigations = 0;
    this._navWaiters = []; // [{resolve, reject}]
  }

  static async launch(options = {}) { return new Browser(options); }

  async newPage() {
    if (this._closed) throw new Error('Browser is closed');
    if (this._maxPages > 0 && this._pages.size >= this._maxPages) {
      throw new Error(`Max pages reached (${this._maxPages}); close a page before opening another, or raise maxPages`);
    }
    const page = new Page(this);
    this._pages.add(page);
    return page;
  }

  /** Playwright-flavoured alias used by examples and the CDP layer. */
  async newContext() {
    if (this._closed) throw new Error('Browser is closed');
    return this;
  }
  contexts() { return [this]; }
  pages() { return [...this._pages]; }

  /** One-shot: open, load, done. Returns the Page for you to read. */
  async fetch(url) {
    const page = await this.newPage();
    try {
      await page.goto(url);
      return page;
    } catch (err) {
      await page.close().catch(() => {});
      throw err;
    }
  }

  cookies() { return this._jar.all(); }
  async setCookie(name, value, domain = '') { this._jar.set(name, value, domain); }
  async clearCookies() { this._jar.clear(); }
  async deleteCookie(name) { this._jar.delete(name); }

  // --- navigation concurrency gate -------------------------------------------
  // Bounded FIFO: at most maxConcurrentNavigations gotos in flight; excess
  // waiters queue and are rejected if the browser closes underneath them.
  async _acquireNavSlot() {
    if (this._closed) throw new Error('Browser is closed');
    if (!this._maxConcurrentNavigations || this._activeNavigations < this._maxConcurrentNavigations) {
      this._activeNavigations++;
      return;
    }
    await new Promise((resolve, reject) => this._navWaiters.push({ resolve, reject }));
    // Slot was handed over by _releaseNavSlot (count unchanged on transfer).
    if (this._closed) throw new Error('Browser is closed');
  }

  _releaseNavSlot() {
    const w = this._navWaiters.shift();
    if (w) { w.resolve(); return; } // hand this slot to the next waiter
    this._activeNavigations = Math.max(0, this._activeNavigations - 1);
  }

  async close() {
    if (this._closed) return; // idempotent
    this._closed = true;
    const waiters = this._navWaiters.splice(0);
    for (const w of waiters) w.reject(new Error('Browser is closed'));
    const pages = [...this._pages];
    for (const p of pages) await p.close().catch(() => {});
    this._pages.clear();
    this._jar.clear();
    this._localStorage.clear();
    this._sessionStorage.clear();
  }
  get closed() { return this._closed; }
  get userAgent() { return this._userAgent; }
}
