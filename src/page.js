// Nomad Page — a loaded document agents can read and drive: goto, click,
// fill, evaluate, and structured output (text / markdown / links / html).
// No pixels: by design. If an agent can't read it as text, it pays for it.

import { parseHTML, serializeNode } from './dom.js';
import { fetchURL, isTracker } from './net.js';
import { createSandboxContext, runPageScripts, evaluateInContext } from './sandbox.js';
import { ScriptProcessSession } from './process-sandbox.js';
import { htmlToMarkdown, htmlToText, extractLinks, extractAssets, extractMetadata } from './markdown.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function abortError(message = 'Navigation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'NOMAD_ABORTED';
  return err;
}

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
    this._fetchedAt = null;
    this._closed = false;
    this._timers = new Set(); // sandbox timers, cleared on close
    this._navGeneration = 0;
    this._navDepth = 0;
    this._navAbort = null;
    this._slotHeld = false;
    this._processSession = null;
  }

  _scriptSession() {
    if (!this._processSession) this._processSession = new ScriptProcessSession(this);
    return this._processSession;
  }

  _assertOpen() {
    if (this._closed) throw new Error('Page is closed');
    if (this._browser._closed) throw new Error('Browser is closed');
  }

  // Collect runnable scripts exactly as the vm path does (same type/tracker
  // filtering), fetching external bodies in the parent through the
  // validated transport so the child process never touches the network.
  async _collectScripts() {
    const scripts = [];
    const errors = [];
    // CDP Page.addScriptToEvaluateOnNewDocument scripts run before page scripts.
    for (const s of this._browser._newDocumentScripts || []) {
      scripts.push({ src: s.identifier || '(new-document)', code: s.source });
    }
    for (const script of this._document.querySelectorAll('script')) {
      const src = script.getAttribute('src');
      const type = (script.getAttribute('type') || '').trim();
      if (type && !['text/javascript', 'application/javascript', 'module', 'text/ecmascript'].includes(type)) continue;
      try {
        if (src) {
          if (!this._browser._externalScripts) continue;
          const abs = new URL(src, this._url).href;
          if (this._browser._blockTrackers && isTracker(abs)) continue;
          const res = await fetchURL(abs, {
            userAgent: this._browser._userAgent,
            jar: this._browser._jar,
            blockTrackers: this._browser._blockTrackers,
            timeoutMs: this._browser._timeoutMs,
            allowPrivateHosts: this._browser._allowPrivateHosts,
            allowFileAccess: this._browser._allowFileAccess,
            maxResponseBytes: this._browser._maxResponseBytes,
        extraHeaders: this._browser._extraHeaders,
            signal: this._navAbort?.signal,
          });
          if (res.status >= 200 && res.status < 300 && res.body) scripts.push({ src: abs, code: res.body });
        } else {
          const code = script.textContent;
          if (code && code.trim()) scripts.push({ src: `${this._url}#inline-script`, code });
        }
      } catch (err) {
        errors.push({ src: src || '(inline)', message: String(err?.message || err) });
      }
    }
    return { scripts, errors };
  }

  _applyScriptSnapshot(result) {
    if (result.html) {
      const prevDoc = this._document;
      this._document = parseHTML(result.html);
      // Preserve agent-registered listeners across the snapshot reparse:
      // if both trees have identical element structure, copy _listeners
      // pairwise by document order. (Page-script listeners live in the
      // child process and are unaffected.)
      try {
        const collect = (root) => {
          const out = [];
          const walk = (n) => { if (n.nodeType === 1) out.push(n); for (const c of n.childNodes || []) walk(c); };
          walk(root);
          return out;
        };
        const oldEls = collect(prevDoc);
        const newEls = collect(this._document);
        if (oldEls.length === newEls.length && oldEls.every((el, i) => el.tag === newEls[i].tag)) {
          oldEls.forEach((el, i) => {
            if (el._listeners && Object.keys(el._listeners).length) {
              newEls[i]._listeners = { ...newEls[i]._listeners, ...el._listeners };
            }
          });
        }
      } catch { /* listeners are best-effort across snapshots */ }
    }
    if (result.storage) {
      this._browser._localStorage.clear();
      for (const [k, v] of result.storage.local || []) this._browser._localStorage.set(k, v);
      this._browser._sessionStorage.clear();
      for (const [k, v] of result.storage.session || []) this._browser._sessionStorage.set(k, v);
    }
    for (const c of result.cookieWrites || []) this._browser._jar.set(c.name, c.value, c.domain || '');
    this._pendingNavigation = result.pendingNavigation || null;
    this._context = null; // vm context (if any) belonged to the pre-snapshot document
  }

  _findByOuterHTML(html) {
    if (!html) return null;
    const walk = (node) => {
      if (node.nodeType === 1 && (node.outerHTML || '') === html) return node;
      for (const c of node.childNodes || []) { const hit = walk(c); if (hit) return hit; }
      return null;
    };
    return walk(this._document);
  }

  async _runScriptsProcess() {
    const { scripts, errors } = await this._collectScripts();
    if (!scripts.length) { this._scriptErrors = errors; return; }
    const result = await this._scriptSession().run({ mode: 'scripts', scripts, settleMs: this._browser._scriptSettleMs });
    this._applyScriptSnapshot(result);
    this._scriptErrors = [...errors, ...(result.errors || [])];
  }

  async goto(url, { waitUntil = 'load' } = {}) {
    this._assertOpen();
    const target = String(url);
    const t0 = performance.now();

    // Serialize slot ownership per page: a superseding goto (or the
    // location.assign follow-up below) reuses the slot instead of deadlocking.
    // Claim ownership synchronously so two gotos started in the same tick
    // cannot both acquire.
    if (!this._slotHeld) {
      this._slotHeld = true;
      try { await this._browser._acquireNavSlot(); }
      catch (err) { this._slotHeld = false; throw err; }
    }
    this._navDepth++;
    const gen = ++this._navGeneration;
    // A new goto supersedes any in-flight one on this page.
    try { this._navAbort?.abort(); } catch { /* ignore */ }
    const controller = new AbortController();
    this._navAbort = controller;
    const superseded = () => gen !== this._navGeneration || this._closed || controller.signal.aborted;

    try {
      if (this._browser._blockTrackers && isTracker(target)) {
        this._document = parseHTML(`<html><head><title>Blocked by Nomad</title></head><body><p>Tracker blocked: ${target}</p></body></html>`);
        this._url = target;
        this._status = 0;
        this._fetchedAt = new Date().toISOString();
        this._timing = { fetchMs: 0, parseMs: 0, scriptsMs: 0, totalMs: performance.now() - t0, blocked: true };
        return this;
      }

      const res = await fetchURL(target, {
        userAgent: this._browser._userAgent,
        timeoutMs: this._browser._timeoutMs,
        jar: this._browser._jar,
        blockTrackers: this._browser._blockTrackers,
        allowPrivateHosts: this._browser._allowPrivateHosts,
        allowFileAccess: this._browser._allowFileAccess,
        maxResponseBytes: this._browser._maxResponseBytes,
        extraHeaders: this._browser._extraHeaders,
        signal: controller.signal,
      });
      if (superseded()) throw abortError();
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
        if (this._browser._scriptIsolation === 'process') {
          await this._runScriptsProcess();
        } else {
          this._context = createSandboxContext(this, { userAgent: this._browser._userAgent });
          for (const s of this._browser._newDocumentScripts || []) {
            try { evaluateInContext(this._context, s.source); }
            catch (err) { this._scriptErrors.push({ src: s.identifier || '(new-document)', message: String(err?.message || err) }); }
          }
          const runErrors = await runPageScripts(this, { external: this._browser._externalScripts });
          this._scriptErrors = [...this._scriptErrors, ...runErrors];
        }
        scriptsMs = performance.now() - tScripts;
        if (superseded()) throw abortError();
        if (this._pendingNavigation) {
          const next = this._pendingNavigation;
          this._pendingNavigation = null;
          try {
            const abs = new URL(next, this._url).href;
            if (abs !== this._url) return await this.goto(abs, { waitUntil });
          } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            /* keep current page for unparseable script navigations */
          }
        }
      }
      if (superseded()) throw abortError();
      this._fetchedAt = new Date().toISOString();
      this._timing = { fetchMs, parseMs, scriptsMs, totalMs: performance.now() - t0, blocked: false, status: res.status, redirects: res.redirects ?? 0 };
      return this;
    } catch (err) {
      if (this._closed) throw abortError('Page is closed');
      if (superseded()) throw abortError();
      throw err;
    } finally {
      this._navDepth--;
      if (this._navAbort === controller) this._navAbort = null;
      if (this._navDepth <= 0 && this._slotHeld) {
        this._slotHeld = false;
        this._browser._releaseNavSlot();
      }
    }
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
  metadata() {
    return {
      ...extractMetadata(this._document, this._url),
      provenance: {
        url: this._url,
        finalUrl: this._url,
        status: this._status,
        fetchedAt: this._fetchedAt,
        redirects: this._timing.redirects ?? 0,
      },
    };
  }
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
    this._assertOpen();
    if (!this._browser._js) throw new Error('JavaScript is disabled on this browser (js: false)');
    let value;
    if (this._browser._scriptIsolation === 'process') {
      const exprSrc = typeof expression === 'function' ? `(${expression.toString()})()` : String(expression);
      const result = await this._scriptSession().run({ mode: 'evaluate', expression: exprSrc, settleMs: this._browser._scriptSettleMs });
      this._applyScriptSnapshot(result);
      if (result.resultError) {
        const err = new Error(result.resultError.message);
        err.name = result.resultError.name || 'Error';
        throw err;
      }
      value = result.result;
      if (value && typeof value === 'object' && typeof value.__nomadNodeHtml === 'string') {
        value = this._findByOuterHTML(value.__nomadNodeHtml);
      } else if (value && typeof value === 'object' && '__nomadUnserializable' in value) {
        value = undefined;
      }
    } else {
      if (!this._context) this._context = createSandboxContext(this, { userAgent: this._browser._userAgent });
      const result = evaluateInContext(this._context, expression);
      value = result && typeof result.then === 'function' ? await result : result;
    }
    // Scripts that click anchors / call location.assign during evaluate get
    // their navigation, as in a real browser. Failures don't fail evaluate.
    if (this._pendingNavigation && !this._closed) {
      const next = this._pendingNavigation;
      this._pendingNavigation = null;
      try {
        const abs = new URL(next, this._url).href;
        if (abs !== this._url) await this.goto(abs);
      } catch { /* navigation errors surface on the next explicit goto */ }
    }
    return value;
  }

  async click(selector) {
    this._assertOpen();
    if (this._browser._scriptIsolation === 'process') {
      // Dispatch in the child (where page listeners live), then consume any
      // resulting navigation on the parent snapshot.
      const result = await this._scriptSession().run({ mode: 'act', action: { kind: 'click', selector }, settleMs: this._browser._scriptSettleMs });
      this._applyScriptSnapshot(result);
      if (result.actError) throw new Error(result.actError);
      // Bridge: listeners the *agent* registered on snapshot elements live
      // only on the parent copy; page-script listeners already fired in
      // the child. Dispatching here fires the agent's listeners exactly once.
      try { const pel = this.$(selector); if (pel) pel.dispatchEvent({ type: 'click', target: pel }); } catch { /* ignore */ }
      if (this._pendingNavigation) {
        const next = this._pendingNavigation;
        this._pendingNavigation = null;
        await this.goto(new URL(next, this._url).href);
      }
      return true;
    }
    const el = this.$(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    el.click();
    const href = el.tag === 'a' ? el.getAttribute('href') : el.closest?.('a')?.getAttribute('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      const abs = new URL(href, this._url).href;
      this._pendingNavigation = null; // el.click() may have recorded the same navigation
      if (!isTracker(abs) || !this._browser._blockTrackers) await this.goto(abs);
    } else if (this._pendingNavigation) {
      const next = this._pendingNavigation;
      this._pendingNavigation = null;
      await this.goto(new URL(next, this._url).href);
    }
    return true;
  }

  async fill(selector, text) {
    this._assertOpen();
    if (this._browser._scriptIsolation === 'process') {
      const result = await this._scriptSession().run({ mode: 'act', action: { kind: 'fill', selector, text: String(text) }, settleMs: this._browser._scriptSettleMs });
      this._applyScriptSnapshot(result);
      if (result.actError) throw new Error(result.actError);
      const el = this.$(selector);
      if (!el) throw new Error(`No element matches selector: ${selector}`);
      // Fire agent-registered listeners on the snapshot copy (see click()).
      el.dispatchEvent({ type: 'input', target: el });
      el.dispatchEvent({ type: 'change', target: el });
      return true;
    }
    const el = this.$(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    el.value = String(text);
    el.dispatchEvent({ type: 'input', target: el });
    el.dispatchEvent({ type: 'change', target: el });
    return true;
  }
  async type(selector, text) { return this.fill(selector, text); }

  async waitForSelector(selector, { timeoutMs = 5000 } = {}) {
    this._assertOpen();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this._assertOpen();
      const el = this.$(selector);
      if (el) return el;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for selector: ${selector}`);
      await sleep(25);
    }
  }

  async waitForFunction(fn, { timeoutMs = 5000 } = {}) {
    this._assertOpen();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this._assertOpen();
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
    if (this._closed) return; // idempotent
    this._closed = true;
    this._navGeneration++;
    try { this._navAbort?.abort(); } catch { /* ignore */ }
    for (const t of this._timers) { try { clearTimeout(t); clearInterval(t); } catch { /* ignore */ } }
    this._timers.clear();
    if (this._processSession) { try { this._processSession.close(); } catch { /* ignore */ } this._processSession = null; }
    this._context = null;
    this._browser._pages.delete(this);
  }
}
