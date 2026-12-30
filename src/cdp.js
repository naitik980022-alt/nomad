// Nomad CDP server — the Chrome DevTools Protocol surface agents already know.
// One endpoint, two faces: the classic /json/* discovery routes Playwright &
// Puppeteer probe, a WebSocket CDP channel for Page/Runtime/DOM subsets,
// plus a tiny HTTP API (/api/*) for everything else. No servers to babysit:
// `nomad serve` and you're driving in milliseconds.
//
// Interop notes (learned from real clients):
//  - Playwright probes /json/version/ (trailing slash) — normalised.
//  - Puppeteer/Playwright use flat sessions: replies echo sessionId, and
//    attach/target/lifecycle events must be emitted for goto() to resolve.
//  - Unknown methods get a proper -32601 error; harmless startup probes
//    (Audits/Performance/WebMCP enables etc.) are acked explicitly.

import http from 'node:http';
import crypto from 'node:crypto';
import { Browser, NOMAD_VERSION } from './browser.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TARGET_ID = 'nomad-page-1';
const FRAME_ID = 'nomad-frame-1';
const CONTEXT_ID = 'nomad-context-1';
const PAGE_SESSION = 'nomad-session-1';

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function encodeFrame(payload, opcode = 1) {
  const data = Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, data]);
}

class FrameParser {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
    this.fragments = [];
  }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = (this.buf[0] & 0x80) !== 0;
      const opcode = this.buf[0] & 0x0f;
      const masked = (this.buf[1] & 0x80) !== 0;
      let len = this.buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); offset = 10; }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;
      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buf = this.buf.subarray(offset + maskLen + len);
      if (opcode === 8) { this.onMessage({ close: true }); return; }
      if (opcode === 9) { this.onMessage({ pong: payload }); continue; }
      if (opcode === 2 || opcode === 1 || opcode === 0) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.onMessage({ text: full });
        }
      }
    }
  }
}

function cdpNode(node, ids, depth) {
  ids.counter = (ids.counter || 0) + 1;
  const nodeId = ids.counter;
  const out = {
    nodeId,
    backendNodeId: ids.registerBackend ? ids.registerBackend(node) : 0,
    nodeType: node.nodeType === 3 ? 3 : 1,
    nodeName: node.nodeType === 3 ? '#text' : (node.tag || '#document').toUpperCase(),
    localName: node.nodeType === 3 ? '' : (node.tag || '').toLowerCase(),
    nodeValue: node.nodeType === 3 ? node._text : '',
    childNodeCount: (node.childNodes || []).length,
    attributes: [],
    children: [],
  };
  ids.map.set(nodeId, node);
  if (node.attributes) for (const [k, v] of Object.entries(node.attributes)) out.attributes.push(k, v);
  const unlimited = depth === undefined || depth === null || depth < 0;
  if (unlimited || depth > 0) {
    const next = unlimited ? undefined : depth - 1;
    for (const c of node.childNodes || []) out.children.push(cdpNode(c, ids, next));
  }
  if (node.tag === '#document' || node.nodeType === 9) out.nodeName = '#document';
  return out;
}

export function createCdpServer({ port = 9222, host = '127.0.0.1', browserOptions = {} } = {}) {
  const startedAt = performance.now();
  let bootMsFinal = 0;
  // CDP needs in-process object identity (remote handles, callFunctionOn
  // `this`, live DOM nodes), so the CDP server defaults to vm isolation.
  // Pass browserOptions.scriptIsolation: 'process' to trade that for the
  // stronger boundary (evaluate results limited to serializable values).
  const browser = new Browser({ scriptIsolation: 'vm', ...browserOptions });
  // Multi-target model: each CDP target owns its own Page (previously one
  // global page shared by every target/session). The first target keeps the
  // historical id for compatibility with existing clients/tests.
  const targets = new Map(); // targetId -> { id, page }
  const sessions = new Map(); // sessionId -> targetId
  const histories = new Map(); // targetId -> [{id,url,title,transitionType}]
  let targetSeq = 1;
  let sessionCounter = 0;
  let lastSessionId = PAGE_SESSION;
  const runtimeEnabledSessions = new Set();
  const networkEnabledSessions = new Set();
  let requestSeq = 0;
  let lastBoxNode = null; // last node from DOM.getBoxModel/getContentQuads (click targeting)
  let emulationViewport = { width: 1280, height: 800 };
  let execContextCounter = 1; // id 1 = initial main-world context
  const utilityWorldBySession = new Map(); // sessionId -> worldName (Playwright utility world)

  // Remote-object handles, CDP style: evaluate() of an object hands back an
  // objectId; callFunctionOn()/getProperties() resolve it back to the live
  // value in the page sandbox. This is what Playwright's evaluate() needs.
  const objectHandles = new Map();
  let handleCounter = 0;
  function registerHandle(value) {
    const id = `nomad-obj-${++handleCounter}`;
    objectHandles.set(id, value);
    return id;
  }
  // Chrome-shaped exceptionDetails: clients key off exception.type/subtype
  // (a bare {description} makes Puppeteer rethrow `undefined`).
  function exceptionResult(err) {
    const name = err?.name || 'Error';
    const message = String(err?.message || err);
    return {
      result: { type: 'object', subtype: 'error', className: name, description: `${name}: ${message}` },
      exceptionDetails: {
        text: `${name}: ${message}`,
        exception: { type: 'object', subtype: 'error', className: name, description: `${name}: ${message}` },
      },
    };
  }

  function serializeRemote(value, returnByValue) {
    if (value === undefined) return { type: 'undefined' };
    if (value === null) return { type: 'object', subtype: 'null', value: null };
    const t = typeof value;
    if (t === 'string' || t === 'number' || t === 'boolean') return { type: t, value };
    if (t === 'bigint') return { type: 'bigint', unserializableValue: `${value}n` };
    if (returnByValue) {
      try {
        const cloned = JSON.parse(JSON.stringify(value));
        return { type: 'object', value: cloned };
      } catch { /* fall through to handle */ }
    }
    // DOM nodes must declare subtype 'node' — Puppeteer/Playwright only
    // upgrade a remote object to an ElementHandle when they see it.
    if (value && typeof value === 'object' && (value.nodeType === 1 || value.nodeType === 3 || value.nodeType === 9)) {
      return {
        type: 'object',
        subtype: 'node',
        className: value.nodeType === 9 ? 'HTMLDocument' : (value.tagName || value.nodeName || 'Node'),
        description: value.nodeType === 9 ? 'HTMLDocument' : (value.outerHTML || value.nodeName || '').slice(0, 120),
        objectId: registerHandle(value),
      };
    }
    return {
      type: 'object',
      subtype: Array.isArray(value) ? 'array' : undefined,
      className: value?.constructor?.name || (value?.tagName ? value.tagName : 'Object'),
      description: value?.tagName ? `${value.tagName} (${(value.outerHTML || '').slice(0, 80)})` : String(value).slice(0, 120),
      objectId: registerHandle(value),
    };
  }
  const freshSession = (targetId) => {
    lastSessionId = `nomad-session-${++sessionCounter}`;
    if (targetId) sessions.set(lastSessionId, targetId);
    return lastSessionId;
  };
  // Backend node ids: Puppeteer/Playwright adopt DOM nodes across worlds
  // via describeNode -> backendNodeId -> resolveNode(backendNodeId).
  const backendById = new Map();
  const backendByNode = new Map();
  let backendSeq = 0;
  function registerBackend(node) {
    if (!node || typeof node !== 'object') return 0;
    let id = backendByNode.get(node);
    if (!id) { id = ++backendSeq; backendByNode.set(node, id); backendById.set(id, node); }
    return id;
  }
  const nodeIds = { map: new Map(), counter: 0, registerBackend };

  function defaultTarget() {
    return targets.get(TARGET_ID) || targets.values().next().value || null;
  }
  function targetIdForMsg(msg) {
    if (msg?.sessionId && sessions.has(msg.sessionId)) return sessions.get(msg.sessionId);
    return null;
  }
  async function createTargetPage(url) {
    const id = targetSeq === 1 ? TARGET_ID : `nomad-page-${targetSeq}`;
    targetSeq++;
    const p = await browser.newPage();
    const t = { id, page: p };
    targets.set(id, t);
    histories.set(id, []);
    if (url && url !== 'about:blank') await p.goto(url);
    return t;
  }
  async function ensurePage(url, targetId) {
    let t = (targetId && targets.get(targetId)) || defaultTarget();
    if (!t) t = await createTargetPage(undefined);
    if (url) await t.page.goto(url);
    return t.page;
  }
  async function ensurePageForMsg(msg, url) {
    return ensurePage(url, targetIdForMsg(msg) || undefined);
  }
  function pageForMsg(msg) {
    const tid = targetIdForMsg(msg);
    const t = tid ? targets.get(tid) : defaultTarget();
    return t ? t.page : null;
  }
  function targetIdForPage(p) {
    for (const t of targets.values()) if (t.page === p) return t.id;
    return TARGET_ID;
  }
  function recordHistory(targetId, p, transitionType = 'typed') {
    if (!targetId || !p) return;
    if (!histories.has(targetId)) histories.set(targetId, []);
    const entries = histories.get(targetId);
    entries.push({ id: FRAME_ID, url: p.url(), title: p.title(), transitionType });
  }

  function targetInfo(targetId) {
    const t = (targetId && targets.get(targetId)) || defaultTarget();
    if (!t) {
      return { targetId: targetId || TARGET_ID, type: 'page', title: '', url: 'about:blank', attached: true, browserContextId: CONTEXT_ID };
    }
    return {
      targetId: t.id, type: 'page',
      title: t.page.title(),
      url: t.page.url(),
      attached: true, browserContextId: CONTEXT_ID,
    };
  }

  let loaderCounter = 0;
  const freshLoaderId = () => `nomad-loader-${++loaderCounter}`;
  function frameInfo(loaderId, pageRef) {
    const p = pageRef || defaultTarget()?.page;
    return { id: FRAME_ID, loaderId: loaderId || freshLoaderId(), url: p ? p.url() : 'about:blank', mimeType: 'text/html', securityOrigin: '', securityVars: '' };
  }
  function childFrameTrees(pageRef) {
    const p = pageRef || defaultTarget()?.page;
    if (!p) return [];
    let iframes = [];
    try { iframes = p._document.querySelectorAll('iframe'); } catch { return []; }
    return iframes.map((f, i) => {
      const raw = f.getAttribute('src') || 'about:blank';
      let url = raw;
      try { url = new URL(raw, p.url()).href; } catch { /* keep raw */ }
      return { frame: { id: `${FRAME_ID}-child-${i + 1}`, loaderId: freshLoaderId(), url, mimeType: 'text/html', securityOrigin: '', securityVars: '' }, childFrames: [] };
    });
  }

  // Events a real client needs before goto()/evaluate() can resolve.
  // One loaderId per navigation, shared by the reply and every event —
  // clients compare them to detect that a navigation actually happened.
  function contextCreated(id, name, isDefault) {
    return { context: { id, origin: '', name: name || '', uniqueId: `nomad-ctx-${id}`, auxData: { frameId: FRAME_ID, isDefault: !!isDefault } } };
  }

  function navEvents(sessionId, loaderId = freshLoaderId(), pageRef) {
    const ts = Date.now() / 1000;
    const evs = [
      { method: 'Page.frameNavigated', params: { frame: frameInfo(loaderId, pageRef) } },
      // New document ⇒ old contexts die, fresh main (+ utility) contexts appear.
      // Clients (Playwright) wait for these before evaluating in the new page.
      { method: 'Runtime.executionContextsCleared', params: {} },
      { method: 'Runtime.executionContextCreated', params: contextCreated(++execContextCounter, '', true) },
    ];
    const worldName = sessionId ? utilityWorldBySession.get(sessionId) : null;
    if (worldName) evs.push({ method: 'Runtime.executionContextCreated', params: contextCreated(++execContextCounter, worldName, false) });
    evs.push(
      { method: 'Page.frameStartedLoading', params: { frameId: FRAME_ID } },
      // Puppeteer's LifecycleWatcher keys new-document detection off the
      // 'init' lifecycle event setting the frame's loaderId — Chrome sends it.
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'init', timestamp: ts } },
      { method: 'Page.loadEventFired', params: { timestamp: ts } },
      { method: 'Page.domContentEventFired', params: { timestamp: ts } },
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'domContentLoaded', timestamp: ts } },
      // Some clients (newer Playwright) key off the 'DOMContentLoaded'
      // spelling instead — emit both, listeners dedupe by loaderId.
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'DOMContentLoaded', timestamp: ts } },
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'load', timestamp: ts } },
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'networkAlmostIdle', timestamp: ts } },
      { method: 'Page.lifecycleEvent', params: { frameId: FRAME_ID, loaderId, name: 'networkIdle', timestamp: ts } },
      { method: 'Page.frameStoppedLoading', params: { frameId: FRAME_ID } },
    );
    if (sessionId) return evs.map((e) => ({ ...e, sessionId }));
    return evs;
  }

  async function handleCdp(msg, ctx = { events: [] }) {
    const { id, method, params = {} } = msg;
    const reply = (result) => ({ id, result });
    const fail = (message) => ({ id, error: { code: -32000, message } });
    const emit = (...evs) => { for (const e of evs) ctx.events.push(e); };
    try {
      switch (method) {
        case 'Browser.getVersion':
          return reply({ product: `Nomad/${NOMAD_VERSION}`, protocolVersion: '1.3', userAgent: browser.userAgent, jsVersion: 'NomadVM' });
        case 'Browser.getWindowForTarget':
          return reply({ windowId: 1, bounds: { left: 0, top: 0, width: emulationViewport.width, height: emulationViewport.height, windowState: 'normal' } });
        case 'Browser.getBrowserContexts':
        case 'Target.getBrowserContexts':
          return reply({ browserContextIds: [CONTEXT_ID] });
        case 'Browser.createBrowserContext':
        case 'Target.createBrowserContext':
          return reply({ browserContextId: CONTEXT_ID });
        case 'Browser.disposeBrowserContext':
        case 'Target.disposeBrowserContext':
          return reply({});
        case 'Target.getTargets':
          return reply({ targetInfos: (targets.size ? [...targets.keys()] : [TARGET_ID]).map((id) => targetInfo(id)) });
        case 'Target.createTarget': {
          const t = await createTargetPage(params.url && params.url !== 'about:blank' ? params.url : undefined);
          const sid = freshSession(t.id);
          // Only target lifecycle here. Execution contexts must wait until the
          // client enables Runtime (after it has the frame tree) — emitting
          // them now crashes real clients that look up the frame first.
          emit(
            { method: 'Target.targetCreated', params: { targetInfo: targetInfo(t.id) } },
            { method: 'Target.attachedToTarget', params: { sessionId: sid, targetInfo: targetInfo(t.id), waitingForDebugger: true } },
          );
          return reply({ targetId: t.id });
        }
        case 'Target.closeTarget': {
          const tid = params.targetId || TARGET_ID;
          const t = targets.get(tid);
          if (t) {
            for (const [sid, stid] of sessions) if (stid === tid) sessions.delete(sid);
            targets.delete(tid);
            histories.delete(tid);
            await t.page.close().catch(() => {});
            emit({ method: 'Target.targetDestroyed', params: { targetId: tid } });
          }
          return reply({ success: true });
        }
        case 'Target.activateTarget':
          return reply({ success: true });
        case 'Target.attachToTarget': {
          const tid = params.targetId || TARGET_ID;
          const t = targets.get(tid) || defaultTarget() || await createTargetPage(undefined);
          const sid = freshSession(t.id);
          return reply({ sessionId: sid });
        }
        case 'Target.getTargetInfo':
          return reply({ targetInfo: targetInfo(params.targetId) });
        case 'Target.detachFromTarget': {
          const sid = params.sessionId || msg.sessionId;
          const tid = sid ? sessions.get(sid) : null;
          if (sid) sessions.delete(sid);
          if (sid) emit({ method: 'Target.detachedFromTarget', params: { sessionId: sid, targetId: tid || undefined } });
          return reply({});
        }
        case 'Target.setDiscoverTargets':
        case 'Target.setAutoAttach':
          return reply({});
        case 'Target.sendMessageToTarget':
          return reply({});
        case 'Runtime.enable': {
          const sid = msg.sessionId || PAGE_SESSION;
          if (!runtimeEnabledSessions.has(sid)) {
            runtimeEnabledSessions.add(sid);
            emit({ method: 'Runtime.executionContextCreated', sessionId: msg.sessionId, params: { context: { id: 1, origin: '', name: '', uniqueId: 'nomad-ctx-1', auxData: { frameId: FRAME_ID, isDefault: true } } } });
          }
          return reply({});
        }
        case 'Emulation.setDeviceMetricsOverride': {
          if (params.width && params.height) emulationViewport = { width: Number(params.width), height: Number(params.height) };
          return reply({});
        }
        case 'Network.enable': {
          const sid = msg.sessionId || PAGE_SESSION;
          networkEnabledSessions.add(sid);
          return reply({});
        }
        case 'Page.enable':
        case 'Page.setLifecycleEventsEnabled':
        case 'DOM.enable':
        case 'Debugger.enable':
        case 'Debugger.disable':
        case 'Runtime.runIfWaitingForDebugger':
        case 'Runtime.terminateExecution':
        case 'Network.setCacheDisabled':
        case 'Network.setBypassServiceWorker':
        case 'Log.enable':
        case 'Inspector.enable':
        case 'Security.enable':
        case 'Security.setIgnoreCertificateErrors':
        case 'Emulation.setUserAgentOverride':
        case 'Emulation.setTouchEmulationEnabled':
        // Sent by Playwright during page init; failure there aborts page
        // creation in the client, so these are acknowledged (documented
        // no-ops: no focus/media emulation fidelity in this engine).
        case 'Emulation.setFocusEmulationEnabled':
        case 'Emulation.setEmulatedMedia':
        case 'Emulation.setScrollbarsHidden':
        case 'Emulation.setCPUThrottlingRate':
        case 'Emulation.setTimezoneId':
        case 'Emulation.setLocaleOverride':
        case 'Page.setBypassCSP':
        case 'Page.setWebLifecycleState':
        case 'Page.bringToFront':
        case 'Runtime.addBinding':
        case 'Runtime.removeBinding':
        case 'Storage.getStorageKey':
        // Harmless probe/enable domains real clients send during startup.
        // Everything not listed here (or implemented above) gets a proper
        // protocol error — no fake success. (Fetch interception notably
        // errors: implementing it silently-wrong would be worse.)
        case 'Browser.setDownloadBehavior':
        case 'Browser.setWindowBounds':
        case 'Audits.enable':
        case 'Performance.enable':
        case 'WebMCP.enable':
        case 'Accessibility.enable':
        case 'CSS.enable':
        case 'DOMDebugger.enable':
        case 'Overlay.enable':
        case 'Overlay.disable':
        case 'ServiceWorker.enable':
          return reply({});
        case 'Network.setExtraHTTPHeaders': {
          const hdrs = {};
          for (const [k, v] of Object.entries(params.headers || {})) if (typeof v === 'string') hdrs[k] = v;
          browser._extraHeaders = hdrs;
          return reply({});
        }
        case 'Page.createIsolatedWorld': {
          const sid = msg.sessionId || PAGE_SESSION;
          if (params.worldName) utilityWorldBySession.set(sid, params.worldName);
          emit({ method: 'Runtime.executionContextCreated', sessionId: msg.sessionId, params: contextCreated(++execContextCounter, params.worldName || '', false) });
          return reply({});
        }
        case 'Page.addScriptToEvaluateOnNewDocument': {
          const identifier = `nomad-script-${++loaderCounter}`;
          browser._newDocumentScripts.push({ identifier, source: String(params.source || '') });
          return reply({ identifier });
        }
        case 'Page.removeScriptToEvaluateOnNewDocument': {
          browser._newDocumentScripts = browser._newDocumentScripts.filter((s) => s.identifier !== params.identifier);
          return reply({});
        }
        case 'Page.getNavigationHistory': {
          const p = await ensurePageForMsg(msg);
          const tid = targetIdForPage(p);
          const entries = [...(histories.get(tid) || [])];
          if (!entries.length) entries.push({ id: FRAME_ID, url: p.url(), title: p.title(), transitionType: 'typed' });
          return reply({ currentIndex: entries.length - 1, entries });
        }
        case 'Page.navigateToHistory': {
          const p = await ensurePageForMsg(msg);
          const tid = targetIdForPage(p);
          const entries = histories.get(tid) || [];
          const entry = entries[params.entryIndex];
          if (entry && entry.url) await p.goto(entry.url);
          const loaderId = freshLoaderId();
          emit(...navEvents(msg.sessionId || lastSessionId, loaderId, p));
          return reply({});
        }
        case 'Page.navigate': {
          const sid = msg.sessionId || lastSessionId;
          const netEnabled = networkEnabledSessions.has(msg.sessionId || PAGE_SESSION);
          const reqId = `nomad-req-${++requestSeq}`;
          const ts = Date.now() / 1000;
          const loaderId = freshLoaderId();
          if (netEnabled) {
            emit({ method: 'Network.requestWillBeSent', sessionId: msg.sessionId, params: { requestId: reqId, loaderId, documentURL: params.url, request: { url: params.url, method: 'GET', headers: {}, hasPostData: false, mixedContentType: 'none', initialPriority: 'VeryHigh', referrerPolicy: 'no-referrer-when-downgrade' }, timestamp: ts, wallTime: Date.now() / 1000, initiator: { type: 'other' }, redirectHasExtraInfo: false, type: 'Document' } });
          }
          const p = await ensurePageForMsg(msg, params.url);
          recordHistory(targetIdForPage(p), p);
          emit(...navEvents(sid, loaderId, p));
          if (netEnabled) {
            let encoded = 0;
            try { encoded = p.content().length; } catch { /* ignore */ }
            emit(
              { method: 'Network.responseReceived', sessionId: msg.sessionId, params: { requestId: reqId, loaderId, timestamp: ts, type: 'Document', response: { url: p.url(), status: p.status(), statusText: '', headers: {}, mimeType: 'text/html', connectionId: 0, encodedDataLength: encoded, fromDiskCache: false, securityState: 'neutral', protocol: 'http/1.1', securityDetails: null, timing: { requestTime: ts, proxyStart: -1, proxyEnd: -1, dnsStart: -1, dnsEnd: -1, connectStart: -1, connectEnd: -1, sslStart: -1, sslEnd: -1, workerStart: -1, workerReady: -1, workerFetchStart: -1, workerRespondWithSettled: -1, sendStart: ts, sendEnd: ts, pushStart: -1, pushEnd: -1, receiveHeadersEnd: ts } } } },
              { method: 'Network.loadingFinished', sessionId: msg.sessionId, params: { requestId: reqId, timestamp: ts, encodedDataLength: encoded } },
            );
          }
          return reply({ frameId: FRAME_ID, loaderId, ...(p.status() >= 400 ? { errorText: `HTTP ${p.status()}` } : {}) });
        }
        case 'Page.getFrameTree': {
          const p = await ensurePageForMsg(msg);
          return reply({ frameTree: { frame: frameInfo(undefined, p), childFrames: childFrameTrees(p) } });
        }
        case 'Page.getResourceTree': {
          const p = await ensurePageForMsg(msg);
          return reply({ frameTree: { frame: frameInfo(undefined, p), childFrames: childFrameTrees(p) } });
        }
        case 'Page.getLayoutMetrics': {
          await ensurePageForMsg(msg);
          const vp = { x: 0, y: 0, width: emulationViewport.width, height: emulationViewport.height, scale: 1 };
          return reply({ layoutViewport: vp, visualViewport: vp, contentSize: { x: 0, y: 0, width: emulationViewport.width, height: emulationViewport.height }, cssLayoutViewport: vp, cssVisualViewport: vp, cssContentSize: { x: 0, y: 0, width: emulationViewport.width, height: emulationViewport.height } });
        }
        case 'Page.captureScreenshot':
          return fail('Nomad has no pixel engine: screenshots are not rasterised. Use DOM.getOuterHTML / Runtime.evaluate instead.');
        case 'Page.reload': {
          const rp = pageForMsg(msg);
          if (rp) await rp.goto(rp.url());
          emit(...navEvents(msg.sessionId || lastSessionId, freshLoaderId(), rp || undefined));
          return reply({});
        }
        case 'Runtime.evaluate': {
          const p = await ensurePageForMsg(msg);
          try {
            const value = await p.evaluate(params.expression);
            return reply({ result: serializeRemote(value, params.returnByValue) });
          } catch (err) {
            return reply(exceptionResult(err));
          }
        }
        case 'Runtime.callFunctionOn': {
          const p = await ensurePageForMsg(msg);
          try {
            const thisObj = params.objectId ? objectHandles.get(params.objectId) : undefined;
            const resolveArg = (a) => {
              if (a.objectId) return objectHandles.get(a.objectId);
              if ('value' in a) return a.value;
              if (a.unserializableValue !== undefined) {
                const u = String(a.unserializableValue);
                if (u === 'undefined') return undefined;
                if (u === 'null') return null;
                if (u.endsWith('n')) { try { return BigInt(u.slice(0, -1)); } catch { return undefined; } }
                return Number(u) || undefined;
              }
              return undefined;
            };
            // Puppeteer appends a //# sourceURL comment to the declaration;
            // strip it or our (...) wrapping comments out the closing paren.
            const declaration = String(params.functionDeclaration)
              .split('\n')
              .filter((l) => !l.trimStart().startsWith('//# sourceURL'))
              .join('\n');
            const fn = await p.evaluate(`(${declaration})`);
            const args = (params.arguments || []).map(resolveArg);
            // Remember the last element a client acted on (e.g. Puppeteer's
            // bounding-box evaluate) so a following mouse press/release —
            // which carries only coordinates we cannot hit-test without a
            // layout engine — can click that element.
            for (const cand of [thisObj, ...args]) {
              if (cand && typeof cand === 'object' && cand.nodeType === 1) lastBoxNode = cand;
            }
            let value = fn.apply(thisObj, args);
            if (value && typeof value.then === 'function') value = await value;
            return reply({ result: serializeRemote(value, params.returnByValue) });
          } catch (err) {
            return reply(exceptionResult(err));
          }
        }
        case 'Runtime.getProperties': {
          const obj = params.objectId ? objectHandles.get(params.objectId) : undefined;
          const props = [];
          if (obj && (typeof obj === 'object' || typeof obj === 'function')) {
            for (const name of Object.keys(obj).slice(0, 100)) {
              try { props.push({ name, value: serializeRemote(obj[name], false), writable: true, enumerable: true, configurable: true }); } catch { /* skip */ }
            }
          }
          return reply({ result: props });
        }
        case 'DOM.getDocument': {
          const dp = await ensurePageForMsg(msg);
          nodeIds.map.clear(); nodeIds.counter = 0;
          const depth = params.depth === undefined ? -1 : params.depth;
          const tree = cdpNode(dp._document, nodeIds, depth);
          return reply({ root: tree });
        }
        case 'DOM.querySelector': {
          const rootNode = nodeIds.map.get(params.nodeId) || pageForMsg(msg)?._document || defaultTarget()?.page?._document;
          const found = rootNode?.querySelector ? rootNode.querySelector(params.selector) : null;
          if (!found) return reply({ nodeId: 0 });
          for (const [k, v] of nodeIds.map) if (v === found) return reply({ nodeId: k });
          nodeIds.counter++;
          nodeIds.map.set(nodeIds.counter, found);
          return reply({ nodeId: nodeIds.counter });
        }
        case 'DOM.resolveNode': {
          const node = (params.backendNodeId ? backendById.get(params.backendNodeId) : null) || nodeIds.map.get(params.nodeId);
          return reply({ object: { type: 'object', subtype: 'node', className: node ? (node.nodeType === 9 ? 'HTMLDocument' : node.tagName || '#document') : 'Object', description: node ? (node.outerHTML || node.nodeName || '').slice(0, 120) : '', objectId: node ? registerHandle(node) : undefined } });
        }
        case 'DOM.getOuterHTML': {
          const node = nodeIds.map.get(params.nodeId);
          const html = node ? (node.outerHTML || '') : '';
          const fbPage = pageForMsg(msg) || defaultTarget()?.page;
          return reply({ outerHTML: html || (fbPage ? fbPage.content() : '') });
        }
        case 'DOM.getAttributes': {
          const node = nodeIds.map.get(params.nodeId);
          const attrs = [];
          if (node?.attributes) for (const [k, v] of Object.entries(node.attributes)) attrs.push(k, v);
          return reply({ attributes: attrs });
        }
        case 'DOM.describeNode': {
          const node = (params.objectId ? objectHandles.get(params.objectId) : null)
            || (params.backendNodeId ? backendById.get(params.backendNodeId) : null)
            || nodeIds.map.get(params.nodeId);
          return reply({ node: node ? cdpNode(node, { map: new Map(), counter: 0, registerBackend }, 0) : { nodeId: 0, backendNodeId: 0, nodeType: 1, nodeName: '#document', localName: '', nodeValue: '', childNodeCount: 0, attributes: [], children: [] } });
        }
        case 'DOM.scrollIntoViewIfNeeded':
          return reply({});
        case 'DOM.getBoxModel': {
          const node = nodeIds.map.get(params.nodeId);
          if (node) lastBoxNode = node;
          const quad = [0, 0, 100, 0, 100, 20, 0, 20];
          return reply({ border: quad, margin: quad, padding: quad, content: quad, width: 100, height: 20, shapeOutside: null });
        }
        case 'DOM.getContentQuads': {
          const node = nodeIds.map.get(params.nodeId);
          if (node) lastBoxNode = node;
          return reply({ quads: [[0, 0, 100, 0, 100, 20, 0, 20]] });
        }
        case 'Storage.getCookies':
        case 'Network.getCookies':
        case 'Network.getAllCookies': {
          let all = browser.cookies();
          const wanted = params.urls || (params.url ? [params.url] : null);
          if (Array.isArray(wanted) && wanted.length) {
            const hosts = wanted.map((u) => { try { return new URL(u).hostname; } catch { return ''; } }).filter(Boolean);
            all = all.filter((c) => !c.domain || hosts.some((h) => h === c.domain || h.endsWith(c.domain)));
          }
          return reply({ cookies: all.map((c) => ({ name: c.name, value: c.value, domain: c.domain || '', path: c.path || '/', expires: -1, size: (c.name + c.value).length, httpOnly: false, secure: false, session: true })) });
        }
        case 'Storage.setCookies': {
          for (const c of params.cookies || []) {
            if (c && c.name !== undefined) await browser.setCookie(c.name, c.value ?? '', c.domain || '');
          }
          return reply({});
        }
        case 'Storage.deleteCookies': {
          if (params.name) await browser.deleteCookie(params.name);
          else if (Array.isArray(params.names)) for (const n of params.names) await browser.deleteCookie(n);
          return reply({});
        }
        case 'Storage.clearCookies':
        case 'Network.clearBrowserCookies':
          await browser.clearCookies();
          return reply({});
        case 'CSS.getComputedStyleForNode':
          return reply({ computedStyleProperties: [] });
        case 'Accessibility.getFullAXTree': {
          const ap = pageForMsg(msg) || defaultTarget()?.page;
          const nodes = [{ nodeId: 1, ignored: false, role: { type: 'role', value: 'WebArea' }, name: { type: 'computedString', value: ap ? ap.title() : '' }, properties: [], childIds: [] }];
          let nextId = 2;
          const roleFor = (el) => {
            if (el.tag === 'a' && el.getAttribute('href') !== null) return 'link';
            if (el.tag === 'button') return 'button';
            if (/^h[1-6]$/.test(el.tag)) return 'heading';
            if (el.tag === 'input') return (el.getAttribute('type') || 'text') === 'checkbox' ? 'checkbox' : 'textbox';
            if (el.tag === 'textarea' || el.tag === 'select') return 'textbox';
            if (el.tag === 'img') return 'image';
            return null;
          };
          try {
            const all = ap?._document.querySelectorAll('*') || [];
            for (const el of all) {
              const role = roleFor(el);
              if (!role) continue;
              const id = nextId++;
              nodes[0].childIds.push(id);
              nodes.push({ nodeId: id, ignored: false, role: { type: 'role', value: role }, name: { type: 'computedString', value: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 200) }, properties: [], childIds: [] });
            }
          } catch { /* keep root-only tree */ }
          return reply({ nodes });
        }
        case 'Input.dispatchMouseEvent': {
          // No layout engine: coordinates cannot hit-test. Real clients first
          // resolve a node box (DOM.getBoxModel/getContentQuads above), so a
          // completed press+release clicks that last-resolved node.
          if (params.type === 'mouseReleased' && (lastBoxNode || pageForMsg(msg)?._document?._lastRectElement)) {
            const p = pageForMsg(msg) || defaultTarget()?.page;
            const clickable = (n) => {
              if (!n || n.nodeType !== 1) return null;
              const a = n.tag === 'a' ? n : n.closest?.('a');
              if (a) return a;
              if (['button', 'input', 'select', 'textarea', 'label'].includes(n.tag)) return n;
              return null;
            };
            const node = clickable(lastBoxNode) || clickable(p?._document?._lastRectElement) || lastBoxNode;
            if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp click] candidate=', node?.tag, 'lastBox=', lastBoxNode?.tag, 'rectEl=', p?._document?._lastRectElement?.tag, 'pageUrl=', p?.url?.());
            lastBoxNode = null;
            if (p && node && typeof node.click === 'function') {
              try { node.click(); } catch { /* ignore */ }
              // The click records pending navigation on the node's owning
              // page (via the document anchor hook); session->target mapping
              // and the owning page can disagree mid-flight, so check both.
              const owner = p._pendingNavigation ? p
                : [...targets.values()].map((t) => t.page).find((pg) => pg._pendingNavigation);
              if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp click] after click pending=', [...targets.values()].map((t) => t.page._pendingNavigation));
              if (owner?._pendingNavigation) {
                const next = owner._pendingNavigation;
                owner._pendingNavigation = null;
                try {
                  await owner.goto(new URL(next, owner.url()).href);
                  recordHistory(targetIdForPage(owner), owner);
                  // Clients learn about navigations only via these events;
                  // a click-driven navigation must announce itself like
                  // Page.navigate does, or they keep stale context handles.
                  emit(...navEvents(msg.sessionId || lastSessionId, freshLoaderId(), owner));
                  if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp click] navigated to', owner.url());
                } catch (err) { if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp click] navigation failed:', err?.message); /* keep page */ }
              }
            }
          }
          return reply({});
        }
        case 'Input.dispatchKeyEvent': {
          const kp = pageForMsg(msg) || defaultTarget()?.page;
          if (kp && params.type === 'keyDown' && params.text) {
            await kp.evaluate(`(() => { const a = document.activeElement; if (a && 'value' in a) { a.value = (a.value || '') + ${JSON.stringify(params.text)}; a.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
          } else if (kp && params.type === 'keyDown' && params.key === 'Backspace') {
            await kp.evaluate(`(() => { const a = document.activeElement; if (a && 'value' in a) { a.value = (a.value || '').slice(0, -1); a.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
          }
          return reply({});
        }
        case 'Input.insertText': {
          const ip = pageForMsg(msg) || defaultTarget()?.page;
          if (ip && params.text) await ip.evaluate(`(() => { const a = document.activeElement; if (a && 'value' in a) { a.value = (a.value || '') + ${JSON.stringify(params.text)}; a.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
          return reply({});
        }
        default:
          // Honest protocol error for anything not implemented: clients must
          // learn a feature is missing here, not after trusting a fake ack.
          // (Harmless startup probes are acked explicitly above.)
          return { id, error: { code: -32601, message: `'${method}' wasn't found` } };
      }
    } catch (err) {
      return fail(String(err?.message || err));
    }
  }

  function json(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; if (data.length > 2_000_000) req.destroy(); });
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    // Playwright probes /json/version/ — normalise trailing slashes.
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    try {
      if (path === '/json/version') {
        return json(res, 200, {
          Browser: `Nomad/${NOMAD_VERSION}`,
          'Protocol-Version': '1.3',
          'User-Agent': browser.userAgent,
          'V8-Version': 'NomadVM',
          webSocketDebuggerUrl: `ws://${u.host}/devtools/browser/nomad-1`,
        });
      }
      if (path === '/json/list' || path === '/json') {
        const list = [...targets.values()];
        const entries = list.length ? list : [null];
        return json(res, 200, entries.map((t) => ({
          description: '',
          devtoolsFrontendUrl: '',
          id: t ? t.id : TARGET_ID,
          title: t ? t.page.title() : '',
          type: 'page',
          url: t ? t.page.url() : 'about:blank',
          webSocketDebuggerUrl: `ws://${u.host}/devtools/page/${t ? t.id : TARGET_ID}`,
        })));
      }
      if (path === '/json/new') {
        const url = u.searchParams.get('url') || 'about:blank';
        const t = await createTargetPage(url === 'about:blank' ? undefined : url);
        return json(res, 200, { id: t.id, type: 'page', title: t.page.title(), url: t.page.url(), webSocketDebuggerUrl: `ws://${u.host}/devtools/page/${t.id}` });
      }
      if (path.startsWith('/json/close')) {
        const tid = decodeURIComponent(path.slice('/json/close/'.length)) || u.searchParams.get('id') || TARGET_ID;
        const t = targets.get(tid);
        if (t) {
          for (const [sid, stid] of sessions) if (stid === tid) sessions.delete(sid);
          targets.delete(tid); histories.delete(tid);
          await t.page.close().catch(() => {});
        }
        return json(res, 200, {});
      }
      if (path === '/health') return json(res, 200, { ok: true, name: 'nomad', version: NOMAD_VERSION, bootMs: Math.round(bootMsFinal), uptimeMs: Math.round(performance.now() - startedAt) });
      if (path === '/api/navigate' && req.method === 'POST') {
        const b = await readBody(req);
        const p = await ensurePage(b.url);
        return json(res, 200, { ok: true, url: p.url(), title: p.title(), status: p.status(), timing: p.timing() });
      }
      if (path === '/api/evaluate' && req.method === 'POST') {
        const b = await readBody(req);
        const p = await ensurePage(b.url);
        const value = await p.evaluate(b.expression);
        return json(res, 200, { ok: true, value: value ?? null });
      }
      if (path === '/api/snapshot' && req.method === 'POST') {
        const b = await readBody(req);
        const p = await ensurePage(b.url);
        const format = b.format || 'markdown';
        const out = format === 'html' ? p.content() : format === 'text' ? p.text() : p.markdown();
        return json(res, 200, { ok: true, url: p.url(), title: p.title(), format, content: out, timing: p.timing() });
      }
      if (path === '/api/fetch' && req.method === 'POST') {
        const b = await readBody(req);
        const p = await browser.newPage();
        await p.goto(b.url);
        const format = b.format || 'markdown';
        let content = format === 'html' ? p.content() : format === 'text' ? p.text() : format === 'links' ? p.links() : p.markdown();
        if (b.selector) {
          const el = p.$(b.selector);
          if (!el) return json(res, 404, { ok: false, error: `No element matches: ${b.selector}` });
          content = format === 'html' ? el.outerHTML : el.textContent.trim();
        }
        const result = { ok: true, url: p.url(), title: p.title(), status: p.status(), format, content, timing: p.timing() };
        await p.close();
        return json(res, 200, result);
      }
      if (path === '/') return json(res, 200, { name: 'nomad', version: NOMAD_VERSION, tagline: 'Headless browser for AI agents. No UI. Just internet.', endpoints: ['/json/version', '/json/list', '/api/fetch', '/api/navigate', '/api/evaluate', '/api/snapshot', '/health'] });
      return json(res, 404, { ok: false, error: `Not found: ${path}` });
    } catch (err) {
      return json(res, 500, { ok: false, error: String(err?.message || err) });
    }
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );
    // Process messages sequentially: clients (Playwright especially) depend
    // on reply/event ordering matching Chrome's.
    let chain = Promise.resolve();
    const parser = new FrameParser((frame) => {
      if (frame.close) { try { socket.write(encodeFrame('', 8)); } catch { /* gone */ } socket.end(); return; }
      if (frame.pong) { try { socket.write(encodeFrame(frame.pong, 10)); } catch { /* gone */ } return; }
      if (frame.text) {
        let msg;
        try { msg = JSON.parse(frame.text); } catch { return; }
        if (msg.id === undefined) return; // notification
        chain = chain.then(async () => {
          const ctx = { events: [] };
          if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp]', msg.method, JSON.stringify(msg.params || {}).slice(0, 1600));
          const out = await handleCdp(msg, ctx);
          if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp] ->', JSON.stringify(out).slice(0, 300));
          if (msg.sessionId) out.sessionId = msg.sessionId;
          // Events first, reply second — matches Chrome's ordering and what
          // clients like Playwright depend on (e.g. attachedToTarget must be
          // processed before the createTarget reply resolves).
          for (const ev of ctx.events) {
            if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp event]', ev.method, 'session=', ev.sessionId, 'loader=', ev.params?.loaderId || ev.params?.frame?.loaderId, 'frame=', ev.params?.frame?.id || ev.params?.frameId);
            try { socket.write(encodeFrame(JSON.stringify(ev))); } catch { /* gone */ }
          }
          try { socket.write(encodeFrame(JSON.stringify(out))); } catch { /* gone */ }
        }).catch(() => {});
      }
    });
    socket.on('data', (chunk) => parser.push(chunk));
    socket.on('error', () => {});
  });

  return {
    server,
    browser,
    get page() { return defaultTarget()?.page || null; },
    handleCdp,
    listen(portArg = port, hostArg = host) {
      return new Promise((resolve) => {
        server.listen(portArg, hostArg, () => {
          const addr = server.address();
          bootMsFinal = performance.now() - startedAt;
          resolve({ port: addr.port, host: addr.address, url: `http://${addr.address}:${addr.port}`, bootMs: bootMsFinal });
        });
      });
    },
    async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await browser.close(); },
  };
}
