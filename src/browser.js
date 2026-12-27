// Nomad Browser — one isolated session: own cookies, own storage, own pages.
// Agents get a fresh one per task; nothing bleeds between runs.

import { CookieJar, DEFAULT_USER_AGENT } from './net.js';
import { Page } from './page.js';

export const NOMAD_VERSION = '0.1.0';

export class Browser {
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    js = true,
    externalScripts = true,
    blockTrackers = true,
    timeoutMs = 30000,
  } = {}) {
    this._userAgent = userAgent;
    this._js = js;
    this._externalScripts = externalScripts;
    this._blockTrackers = blockTrackers;
    this._timeoutMs = timeoutMs;
    this._jar = new CookieJar();
    this._localStorage = new Map();
    this._sessionStorage = new Map();
    this._pages = new Set();
    this._closed = false;
  }

  static async launch(options = {}) { return new Browser(options); }

  async newPage() {
    if (this._closed) throw new Error('Browser is closed');
    const page = new Page(this);
    this._pages.add(page);
    return page;
  }

  /** Playwright-flavoured alias used by examples and the CDP layer. */
  async newContext() { return this; }
  contexts() { return [this]; }
  pages() { return [...this._pages]; }

  /** One-shot: open, load, done. Returns the Page for you to read. */
  async fetch(url) {
    const page = await this.newPage();
    await page.goto(url);
    return page;
  }

  cookies() { return this._jar.all(); }
  async setCookie(name, value, domain = '') { this._jar.set(name, value, domain); }
  async clearCookies() { this._jar.clear(); }

  async close() {
    this._closed = true;
    for (const p of this._pages) await p.close().catch(() => {});
    this._pages.clear();
    this._jar.clear();
    this._localStorage.clear();
    this._sessionStorage.clear();
  }
  get closed() { return this._closed; }
  get userAgent() { return this._userAgent; }
}
