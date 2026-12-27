// Nomad Page — a loaded document agents can read and drive: goto, click,
// fill, evaluate, and structured output (text / markdown / links / html).
// No pixels: by design. If an agent can't read it as text, it pays for it.

import { parseHTML, serializeNode } from './dom.js';
import { fetchURL, isTracker } from './net.js';
import { createSandboxContext, runPageScripts, evaluateInContext } from './sandbox.js';
import { htmlToMarkdown, htmlToText, extractLinks, extractAssets } from './markdown.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Page {
  constructor(browser) {
    this._browser = browser;
    this._document = parseHTML('');
    this._url = 'about:blank';
    this._status = 0;
    this._context = null;
    this._pendingNavigation = null;
    this._scriptErrors = [];
    this._timing = { fetchMs: 0, parseMs: 0, scriptsMs: 0, totalMs: 0 };
    this._closed = false;
  }

  async goto(url, { waitUntil = 'load' } = {}) {
    if (this._closed) throw new Error('Page is closed');
    const target = String(url);
    const t0 = performance.now();

    if (this._browser._blockTrackers && isTracker(target)) {
      this._document = parseHTML(`<html><head><title>Blocked by Nomad</title></head><body><p>Tracker blocked: ${target}</p></body></html>`);
      this._url = target;
      this._status = 0;
      this._timing = { fetchMs: 0, parseMs: 0, scriptsMs: 0, totalMs: performance.now() - t0, blocked: true };
      return this;
    }

    const res = await fetchURL(target, {
      userAgent: this._browser._userAgent,
      timeoutMs: this._browser._timeoutMs,
      jar: this._browser._jar,
      blockTrackers: this._browser._blockTrackers,
    });
    const fetchMs = res.ms;
    const tParse = performance.now();
    this._document = parseHTML(res.body);
    this._url = res.url;
    this._status = res.status;
    const parseMs = performance.now() - tParse;

    this._scriptErrors = [];
    let scriptsMs = 0;
    if (this._browser._js) {
      const tScripts = performance.now();
      this._context = createSandboxContext(this, { userAgent: this._browser._userAgent });
      this._scriptErrors = await runPageScripts(this, { external: this._browser._externalScripts });
      scriptsMs = performance.now() - tScripts;
      if (this._pendingNavigation) {
        const next = this._pendingNavigation;
        this._pendingNavigation = null;
        try {
          const abs = new URL(next, this._url).href;
          if (abs !== this._url) return this.goto(abs, { waitUntil });
        } catch { /* keep current page */ }
      }
    }
    this._timing = { fetchMs, parseMs, scriptsMs, totalMs: performance.now() - t0, blocked: false, status: res.status };
    return this;
  }

  url() { return this._url; }
  title() { return this._document.title || ''; }
  content() {
    const el = this._document.documentElement;
    return el ? serializeNode(el) : this._document.childNodes.map(serializeNode).join('');
  }
  text() { return htmlToText(this._document); }
  markdown() { return htmlToMarkdown(this._document, this._url); }
  links() { return extractLinks(this._document, this._url); }
  assets() { return extractAssets(this._document, this._url); }
  status() { return this._status; }
  timing() { return { ...this._timing }; }
  scriptErrors() { return [...this._scriptErrors]; }

  $(selector) { return this._document.querySelector(selector); }
  $$(selector) { return this._document.querySelectorAll(selector); }
  $eval(selector, fn) {
    const el = this.$(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    return fn(el);
  }
  $$eval(selector, fn) { return fn(this.$$(selector)); }

  async evaluate(expression) {
    if (!this._browser._js) throw new Error('JavaScript is disabled on this browser (js: false)');
    if (!this._context) this._context = createSandboxContext(this, { userAgent: this._browser._userAgent });
    const result = evaluateInContext(this._context, expression);
    return result && typeof result.then === 'function' ? await result : result;
  }

  async click(selector) {
    const el = this.$(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    el.click();
    const href = el.tag === 'a' ? el.getAttribute('href') : el.closest?.('a')?.getAttribute('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      const abs = new URL(href, this._url).href;
      if (!isTracker(abs) || !this._browser._blockTrackers) await this.goto(abs);
    } else if (this._pendingNavigation) {
      const next = this._pendingNavigation;
      this._pendingNavigation = null;
      await this.goto(new URL(next, this._url).href);
    }
    return true;
  }

  async fill(selector, text) {
    const el = this.$(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    el.value = String(text);
    el.dispatchEvent({ type: 'input', target: el });
    el.dispatchEvent({ type: 'change', target: el });
    return true;
  }
  async type(selector, text) { return this.fill(selector, text); }

  async waitForSelector(selector, { timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const el = this.$(selector);
      if (el) return el;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for selector: ${selector}`);
      await sleep(25);
    }
  }

  async waitForFunction(fn, { timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let ok = false;
      try { ok = await this.evaluate(fn); } catch { ok = false; }
      if (ok) return true;
      if (Date.now() > deadline) throw new Error('Timed out waiting for function');
      await sleep(25);
    }
  }

  async wait(ms) { await sleep(Number(ms) || 0); }

  screenshot() {
    throw new Error(
      'Nomad does not rasterise pages: there is no pixel engine to pay for. ' +
      'Use page.content(), page.text(), page.markdown() or page.links() instead.',
    );
  }

  cookies() { return this._browser.cookies(); }

  async close() {
    this._closed = true;
    this._browser._pages.delete(this);
  }
}
