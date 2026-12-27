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
//  - Unknown methods get a tolerant empty ack so probing clients proceed.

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
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBIgUInt64BE(BigInt(len), 2); }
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
  const browser = new Browser(browserOptions);
  let page = null;
  let sessionCounter = 0;
  let lastSessionId = PAGE_SESSION;
  const runtimeEnabledSessions = new Set();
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
    return {
      type: 'object',
      subtype: Array.isArray(value) ? 'array' : undefined,
      className: value?.constructor?.name || (value?.tagName ? value.tagName : 'Object'),
      description: value?.tagName ? `${value.tagName} (${(value.outerHTML || '').slice(0, 80)})` : String(value).slice(0, 120),
      objectId: registerHandle(value),
    };
  }
  const freshSession = () => { lastSessionId = `nomad-session-${++sessionCounter}`; return lastSessionId; };
  const nodeIds = { map: new Map(), counter: 0 };

  async function ensurePage(url) {
    if (!page) page = await browser.newPage();
    if (url) await page.goto(url);
    return page;
  }

  function targetInfo() {
    return {
      targetId: TARGET_ID, type: 'page',
      title: page ? page.title() : '',
      url: page ? page.url() : 'about:blank',
      attached: true, browserContextId: CONTEXT_ID,
    };
  }

  let loaderCounter = 0;
  const freshLoaderId = () => `nomad-loader-${++loaderCounter}`;
  function frameInfo(loaderId) {
    return { id: FRAME_ID, loaderId: loaderId || freshLoaderId(), url: page ? page.url() : 'about:blank', mimeType: 'text/html', securityOrigin: '', securityVars: '' };
  }

  // Events a real client needs before goto()/evaluate() can resolve.
  // One loaderId per navigation, shared by the reply and every event —
  // clients compare them to detect that a navigation actually happened.
  function contextCreated(id, name, isDefault) {
    return { context: { id, origin: '', name: name || '', uniqueId: `nomad-ctx-${id}`, auxData: { frameId: FRAME_ID, isDefault: !!isDefault } } };
  }

  function navEvents(sessionId, loaderId = freshLoaderId()) {
    const ts = Date.now() / 1000;
    const evs = [
      { method: 'Page.frameNavigated', params: { frame: frameInfo(loaderId) } },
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
          return reply({ windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: 'normal' } });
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
          return reply({ targetInfos: [targetInfo()] });
        case 'Target.createTarget': {
          const p = await ensurePage(params.url && params.url !== 'about:blank' ? params.url : undefined);
          const sid = freshSession();
          // Only target lifecycle here. Execution contexts must wait until the
          // client enables Runtime (after it has the frame tree) — emitting
          // them now crashes real clients that look up the frame first.
          emit(
            { method: 'Target.targetCreated', params: { targetInfo: targetInfo() } },
            { method: 'Target.attachedToTarget', params: { sessionId: sid, targetInfo: targetInfo(), waitingForDebugger: true } },
          );
          void p;
          return reply({ targetId: TARGET_ID });
        }
        case 'Target.closeTarget':
          return reply({ success: true });
        case 'Target.activateTarget':
          return reply({ success: true });
        case 'Target.attachToTarget': {
          await ensurePage();
          const sid = freshSession();
          return reply({ sessionId: sid });
        }
        case 'Target.getTargetInfo':
          return reply({ targetInfo: targetInfo() });
        case 'Target.detachFromTarget':
          return reply({});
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
        case 'Page.enable':
        case 'Page.setLifecycleEventsEnabled':
        case 'DOM.enable':
        case 'Network.enable':
        case 'Network.setCacheDisabled':
        case 'Network.setBypassServiceWorker':
        case 'Log.enable':
        case 'Inspector.enable':
        case 'Security.enable':
        case 'Security.setIgnoreCertificateErrors':
        case 'Emulation.setDeviceMetricsOverride':
        case 'Emulation.setUserAgentOverride':
        case 'Emulation.setTouchEmulationEnabled':
        case 'Page.setBypassCSP':
        case 'Page.setWebLifecycleState':
        case 'Page.bringToFront':
        case 'Fetch.enable':
        case 'Fetch.disable':
        case 'Runtime.addBinding':
        case 'Runtime.removeBinding':
        case 'Storage.getStorageKey':
          return reply({});
        case 'Page.createIsolatedWorld': {
          const sid = msg.sessionId || PAGE_SESSION;
          if (params.worldName) utilityWorldBySession.set(sid, params.worldName);
          emit({ method: 'Runtime.executionContextCreated', sessionId: msg.sessionId, params: contextCreated(++execContextCounter, params.worldName || '', false) });
          return reply({});
        }
        case 'Page.addScriptToEvaluateOnNewDocument':
          return reply({ identifier: 'nomad-script-1' });
        case 'Page.removeScriptToEvaluateOnNewDocument':
          return reply({});
        case 'Page.getNavigationHistory': {
          const p = await ensurePage();
          return reply({ currentIndex: 0, entries: [{ id: FRAME_ID, url: p.url(), title: p.title(), transitionType: 'typed' }] });
        }
        case 'Page.navigate': {
          const p = await ensurePage(params.url);
          const loaderId = freshLoaderId();
          emit(...navEvents(msg.sessionId || lastSessionId, loaderId));
          return reply({ frameId: FRAME_ID, loaderId, ...(p.status() >= 400 ? { errorText: `HTTP ${p.status()}` } : {}) });
        }
        case 'Page.getFrameTree': {
          await ensurePage();
          return reply({ frameTree: { frame: frameInfo(), childFrames: [] } });
        }
        case 'Page.getResourceTree': {
          await ensurePage();
          return reply({ frameTree: { frame: frameInfo(), childFrames: [] } });
        }
        case 'Page.captureScreenshot':
          return fail('Nomad has no pixel engine: screenshots are not rasterised. Use DOM.getOuterHTML / Runtime.evaluate instead.');
        case 'Page.reload': {
          if (page) await page.goto(page.url());
          emit(...navEvents(msg.sessionId || lastSessionId));
          return reply({});
        }
        case 'Runtime.evaluate': {
          const p = await ensurePage();
          try {
            const value = await p.evaluate(params.expression);
            return reply({ result: serializeRemote(value, params.returnByValue) });
          } catch (err) {
            return reply(exceptionResult(err));
          }
        }
        case 'Runtime.callFunctionOn': {
          const p = await ensurePage();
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
          await ensurePage();
          nodeIds.map.clear(); nodeIds.counter = 0;
          const depth = params.depth === undefined ? -1 : params.depth;
          const tree = cdpNode(page._document, nodeIds, depth);
          return reply({ root: tree });
        }
        case 'DOM.querySelector': {
          const rootNode = nodeIds.map.get(params.nodeId) || page?._document;
          const found = rootNode?.querySelector ? rootNode.querySelector(params.selector) : null;
          if (!found) return reply({ nodeId: 0 });
          for (const [k, v] of nodeIds.map) if (v === found) return reply({ nodeId: k });
          nodeIds.counter++;
          nodeIds.map.set(nodeIds.counter, found);
          return reply({ nodeId: nodeIds.counter });
        }
        case 'DOM.resolveNode': {
          const node = nodeIds.map.get(params.nodeId);
          return reply({ object: { type: 'object', subtype: 'node', className: node ? node.tagName || '#document' : 'Object', description: node ? (node.outerHTML || node.nodeName || '').slice(0, 120) : '', objectId: node ? registerHandle(node) : undefined } });
        }
        case 'DOM.getOuterHTML': {
          const node = nodeIds.map.get(params.nodeId);
          const html = node ? (node.outerHTML || '') : '';
          return reply({ outerHTML: html || (page ? page.content() : '') });
        }
        case 'DOM.getAttributes': {
          const node = nodeIds.map.get(params.nodeId);
          const attrs = [];
          if (node?.attributes) for (const [k, v] of Object.entries(node.attributes)) attrs.push(k, v);
          return reply({ attributes: attrs });
        }
        case 'DOM.describeNode': {
          const node = nodeIds.map.get(params.nodeId);
          return reply({ node: node ? cdpNode(node, { map: new Map(), counter: 0 }, 0) : { nodeId: 0, nodeType: 1, nodeName: '#document', localName: '', nodeValue: '', childNodeCount: 0, attributes: [], children: [] } });
        }
        case 'Storage.getCookies':
        case 'Network.getCookies':
          return reply({ cookies: browser.cookies().map((c) => ({ name: c.name, value: c.value, domain: c.domain || '', path: c.path || '/', expires: -1, size: (c.name + c.value).length, httpOnly: false, secure: false, session: true })) });
        case 'Storage.clearCookies':
        case 'Network.clearBrowserCookies':
          await browser.clearCookies();
          return reply({});
        case 'Input.dispatchMouseEvent':
        case 'Input.dispatchKeyEvent':
          return reply({});
        case 'Input.insertText': {
          if (page && params.text) await page.evaluate(`document.activeElement && (document.activeElement.value = document.activeElement.value + ${JSON.stringify(params.text)})`);
          return reply({});
        }
        default:
          // Tolerant by design: unknown CDP methods ack empty so clients that
          // probe can proceed. Documented subset lives in the docs.
          return reply({});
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
        const p = page;
        return json(res, 200, [{
          description: '',
          devtoolsFrontendUrl: '',
          id: TARGET_ID,
          title: p ? p.title() : '',
          type: 'page',
          url: p ? p.url() : 'about:blank',
          webSocketDebuggerUrl: `ws://${u.host}/devtools/page/${TARGET_ID}`,
        }]);
      }
      if (path === '/json/new') {
        const url = u.searchParams.get('url') || 'about:blank';
        const p = await ensurePage(url === 'about:blank' ? undefined : url);
        return json(res, 200, { id: TARGET_ID, type: 'page', title: p.title(), url: p.url() });
      }
      if (path.startsWith('/json/close')) return json(res, 200, {});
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
          if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp]', msg.method, JSON.stringify(msg.params || {}).slice(0, 300));
          const out = await handleCdp(msg, ctx);
          if (process.env.NOMAD_CDP_DEBUG) console.error('[cdp] ->', JSON.stringify(out).slice(0, 300));
          if (msg.sessionId) out.sessionId = msg.sessionId;
          // Events first, reply second — matches Chrome's ordering and what
          // clients like Playwright depend on (e.g. attachedToTarget must be
          // processed before the createTarget reply resolves).
          for (const ev of ctx.events) {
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
    get page() { return page; },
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
