// Nomad script worker — a persistent, restricted child process for ONE
// page's JavaScript. Spawned by src/process-sandbox.js; never imported by
// host code paths directly.
//
// The worker owns the live DOM + vm context for its page. The parent sends
// jobs (run scripts on navigation, evaluate, act: fill/click) and receives
// a serialized snapshot after each job. Event listeners, timers and
// storage registered by page scripts therefore persist in this process
// across jobs, exactly as they would in a real page — but if page code
// escapes its vm context it compromises only this disposable process.
//
// Isolation properties (defence in depth; see SECURITY.md):
//  - Spawned with an EMPTY environment and a tmpdir cwd.
//  - On Node ≥ 22 the parent forks us with --experimental-permission
//    (fs read limited to src/, no fs write, no child_process).
//  - Network access is NOT direct: the sandbox `fetch` shim is replaced
//    with an IPC relay; the parent performs every fetch through its
//    SSRF-validated transport. This process never opens page sockets.
//  - Parent SIGKILLs us on page close / job completion timeouts.

import vm from 'node:vm';
import { parseHTML, serializeNode } from './dom.js';
import { createSandboxContext, evaluateInContext } from './sandbox.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeJar {
  constructor(cookies = []) {
    this._store = [];
    for (const c of cookies || []) {
      this._store.push({ name: c.name, value: c.value, domain: c.domain || '', path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly });
    }
    this.writes = [];
  }
  set(name, value, domain = '') {
    const n = String(name); const v = String(value); const d = String(domain || '');
    this.writes.push({ name: n, value: v, domain: d });
    const existing = this._store.find((c) => c.name === n && c.domain === d);
    if (existing) existing.value = v;
    else this._store.push({ name: n, value: v, domain: d, path: '/', secure: false, httpOnly: false });
  }
  delete(name) { this._store = this._store.filter((c) => c.name !== String(name)); }
  clear() { this._store = []; }
  get size() { return this._store.length; }
  all() { return this._store.map((c) => ({ ...c })); }
  headerFor(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { return ''; }
    return this._store.filter((c) => !c.domain || host === c.domain || host.endsWith(c.domain))
      .map((c) => `${c.name}=${c.value}`).join('; ');
  }
  setFromHeaders() { /* network is parent-mediated; nothing to ingest here */ }
}

let state = null; // { doc, context, page, jar, browser }
let fetchSeq = 0;
let pendingFetches = 0;
const fetchWaiters = new Map();

function initState(job) {
  const settings = job.settings || {};
  const doc = parseHTML(job.html || '');
  const jar = new FakeJar(job.cookies || []);
  const fakeBrowser = {
    _jar: jar,
    _localStorage: new Map(job.storage?.local || []),
    _sessionStorage: new Map(job.storage?.session || []),
    _blockTrackers: !!settings.blockTrackers,
    _timeoutMs: settings.timeoutMs ?? 30000,
    _userAgent: settings.userAgent,
    _allowPrivateHosts: !!settings.allowPrivateHosts,
    _allowFileAccess: !!settings.allowFileAccess,
    _maxResponseBytes: settings.maxResponseBytes ?? 0,
    _js: true,
    _externalScripts: true,
    _closed: false,
  };
  const fakePage = {
    _document: doc,
    _url: job.url || 'about:blank',
    _browser: fakeBrowser,
    _timers: new Set(),
    _pendingNavigation: null,
    _navAbort: undefined,
    _scriptErrors: [],
  };
  const context = createSandboxContext(fakePage, { userAgent: settings.userAgent });
  // Parent-mediated fetch: page scripts never touch the network from here.
  context.fetch = (input, _init = {}) => {
    let u;
    try { u = typeof input === 'string' ? new URL(input, fakePage._url).href : input.url; }
    catch (err) { return Promise.reject(err); }
    const id = ++fetchSeq;
    pendingFetches++;
    return new Promise((resolve, reject) => {
      fetchWaiters.set(id, { resolve, reject });
      process.send({ type: 'fetch', id, url: u });
    });
  };
  state = { doc, context, page: fakePage, jar, browser: fakeBrowser };
  return state;
}

async function settle(settleMs) {
  const start = Date.now();
  const cap = settleMs ?? 500;
  while (Date.now() - start < cap) {
    if (state.page._timers.size === 0 && pendingFetches === 0) {
      await sleep(0); // let queued microtasks register follow-up work
      if (state.page._timers.size === 0 && pendingFetches === 0) break;
    }
    await sleep(5);
  }
}

process.on('message', async (job) => {
  if (!job || typeof job !== 'object') return;
  if (job.type === 'fetch-result') {
    const w = fetchWaiters.get(job.id);
    if (!w) return;
    fetchWaiters.delete(job.id);
    pendingFetches = Math.max(0, pendingFetches - 1);
    if (job.error) w.reject(new TypeError(job.error));
    else w.resolve(new Response(job.body ?? '', { status: job.status || 200, headers: job.headers || {} }));
    return;
  }
  if (job.type !== 'job') return;

  const errors = [];
  let result;
  let resultError = null;
  let actError = null;
  try {
    if (job.mode === 'scripts' || !state) initState(job);
    const { doc, context, page } = state;
    page._url = job.url || page._url;

    if (job.mode === 'evaluate') {
      result = evaluateInContext(context, job.expression);
      if (result && typeof result.then === 'function') result = await result;
    } else if (job.mode === 'act') {
      const { kind, selector, text } = job.action || {};
      const el = doc.querySelector(selector);
      if (!el) {
        actError = `No element matches selector: ${selector}`;
      } else if (kind === 'fill') {
        el.value = String(text ?? '');
        el.dispatchEvent({ type: 'input', target: el });
        el.dispatchEvent({ type: 'change', target: el });
      } else if (kind === 'click') {
        el.click();
      } else {
        actError = `Unknown action kind: ${kind}`;
      }
    } else {
      for (const item of job.scripts || []) {
        try {
          vm.runInContext(item.code, context, { filename: item.src || page._url, timeout: 2000 });
        } catch (err) {
          errors.push({ src: item.src || '(inline)', message: String(err?.message || err) });
        }
      }
      try { doc.dispatchEvent?.({ type: 'DOMContentLoaded', target: doc }); }
      catch (err) { errors.push({ src: '(DOMContentLoaded)', message: String(err?.message || err) }); }
      try { page._fireWindowEvent?.('load', { type: 'load' }); }
      catch (err) { errors.push({ src: '(load)', message: String(err?.message || err) }); }
    }
    await settle(job.settleMs);
  } catch (err) {
    resultError = { name: err?.name || 'Error', message: String(err?.message || err) };
  }

  let serializedResult = result;
  if (result && typeof result === 'object' && (result.nodeType === 1 || result.nodeType === 3 || result.nodeType === 9)) {
    serializedResult = { __nomadNodeHtml: result.nodeType === 9 ? state.doc.outerHTML : (result.outerHTML || serializeNode(result)) };
  } else if (typeof result === 'function' || typeof result === 'bigint' || result === undefined) {
    serializedResult = { __nomadUnserializable: result === undefined ? 'undefined' : typeof result };
  } else {
    try { serializedResult = JSON.parse(JSON.stringify(result)); }
    catch { serializedResult = { __nomadUnserializable: 'circular' }; }
  }

  const doc = state.doc;
  const cookieWrites = state.jar.writes;
  state.jar.writes = [];
  try {
    process.send({
      type: 'job-done',
      jobId: job.jobId,
      mode: job.mode,
      html: doc.documentElement ? serializeNode(doc.documentElement) : doc.outerHTML,
      errors,
      result: serializedResult,
      resultError,
      actError,
      pendingNavigation: state.page._pendingNavigation,
      storage: { local: [...state.browser._localStorage.entries()], session: [...state.browser._sessionStorage.entries()] },
      cookieWrites,
    });
  } catch { /* parent gone */ }
});
