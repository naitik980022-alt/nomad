// Nomad CDP protocol tests — run with `npm test` (node --test).
// Covers the expanded surface: multiple targets, network events, child
// frames, real navigation history, cookie set/delete, layout metrics,
// accessibility tree, and WebSocket frames larger than 64 KiB.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCdpServer } from '../src/index.js';

let fx, base;
before(async () => {
  fx = http.createServer((req, res) => {
    const html = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
    if (req.url === '/') html('<html><head><title>Home</title></head><body><h1>Home</h1><iframe src="/child"></iframe></body></html>');
    else if (req.url === '/child') html('<html><head><title>Child</title></head><body>child frame</body></html>');
    else if (req.url === '/a') html('<html><head><title>A</title></head><body><a href="/b">to b</a><button>Go</button><input id="i"></body></html>');
    else if (req.url === '/b') html('<html><head><title>B</title></head><body><p>bee</p></body></html>');
    else if (req.url === '/big') html(`<html><head><title>Big</title></head><body><main>${'x'.repeat(80000)}</main></body></html>`);
    else if (req.url === '/echo') html(`<html><head><title>Echo</title></head><body><main>hdr:${req.headers['x-nomad-test'] || 'none'}</main></body></html>`);
    else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => fx.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fx.address().port}`;
});
after(async () => { await new Promise((r) => fx.close(r)); });

async function withServer(fn) {
  const cdp = createCdpServer({ port: 0, host: '127.0.0.1', browserOptions: { allowPrivateHosts: true } });
  const info = await cdp.listen(0, '127.0.0.1');
  try { await fn(cdp, info); } finally { await cdp.close(); }
}

test('multiple targets: create distinct pages, sessions route, close removes', async () => {
  await withServer(async (cdp) => {
    const ctx1 = { events: [] };
    const c1 = await cdp.handleCdp({ id: 1, method: 'Target.createTarget', params: { url: base + '/a' } }, ctx1);
    const c2 = await cdp.handleCdp({ id: 2, method: 'Target.createTarget', params: { url: base + '/b' } }, { events: [] });
    assert.ok(c1.result.targetId);
    assert.ok(c2.result.targetId);
    assert.notEqual(c1.result.targetId, c2.result.targetId);
    const t1 = c1.result.targetId; const t2 = c2.result.targetId;

    const targets = await cdp.handleCdp({ id: 3, method: 'Target.getTargets', params: {} }, { events: [] });
    assert.equal(targets.result.targetInfos.length, 2);
    assert.deepEqual(new Set(targets.result.targetInfos.map((t) => t.targetId)), new Set([t1, t2]));

    const att = await cdp.handleCdp({ id: 4, method: 'Target.attachToTarget', params: { targetId: t2, flatten: true } }, { events: [] });
    const sid = att.result.sessionId;
    const ev = await cdp.handleCdp({ id: 5, method: 'Runtime.evaluate', sessionId: sid, params: { expression: 'document.title', returnByValue: true } }, { events: [] });
    assert.equal(ev.result.result.value, 'B', 'session must route to its own target page');

    const closed = await cdp.handleCdp({ id: 6, method: 'Target.closeTarget', params: { targetId: t1 } }, { events: [] });
    assert.equal(closed.result.success, true);
    const after = await cdp.handleCdp({ id: 7, method: 'Target.getTargets', params: {} }, { events: [] });
    assert.equal(after.result.targetInfos.length, 1);
    assert.equal(after.result.targetInfos[0].targetId, t2);
  });
});

test('network events are emitted when Network.enable was called on the session', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Target.createTarget', params: {} }, { events: [] });
    const att = await cdp.handleCdp({ id: 2, method: 'Target.attachToTarget', params: { targetId: 'nomad-page-1', flatten: true } }, { events: [] });
    const sid = att.result.sessionId;
    await cdp.handleCdp({ id: 3, method: 'Network.enable', sessionId: sid, params: {} }, { events: [] });
    const ctx = { events: [] };
    await cdp.handleCdp({ id: 4, method: 'Page.navigate', sessionId: sid, params: { url: base + '/a' } }, ctx);
    const methods = ctx.events.filter((e) => e.sessionId === sid).map((e) => e.method);
    assert.ok(methods.includes('Network.requestWillBeSent'), methods.join(','));
    assert.ok(methods.includes('Network.responseReceived'));
    assert.ok(methods.includes('Network.loadingFinished'));
    const resp = ctx.events.find((e) => e.method === 'Network.responseReceived');
    assert.equal(resp.params.response.status, 200);
    assert.match(resp.params.requestId, /^nomad-req-/);
  });
});

test('getFrameTree reports iframe child frames with resolved URLs', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Page.navigate', params: { url: base + '/' } }, { events: [] });
    const tree = await cdp.handleCdp({ id: 2, method: 'Page.getFrameTree', params: {} }, { events: [] });
    assert.equal(tree.result.frameTree.childFrames.length, 1);
    assert.ok(tree.result.frameTree.childFrames[0].frame.url.endsWith('/child'));
  });
});

test('navigation history is real: entries accumulate and navigateToHistory works', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Page.navigate', params: { url: base + '/a' } }, { events: [] });
    await cdp.handleCdp({ id: 2, method: 'Page.navigate', params: { url: base + '/b' } }, { events: [] });
    const hist = await cdp.handleCdp({ id: 3, method: 'Page.getNavigationHistory', params: {} }, { events: [] });
    assert.equal(hist.result.entries.length, 2);
    assert.equal(hist.result.currentIndex, 1);
    assert.equal(hist.result.entries[1].title, 'B');
    await cdp.handleCdp({ id: 4, method: 'Page.navigateToHistory', params: { entryIndex: 0 } }, { events: [] });
    const title = await cdp.handleCdp({ id: 5, method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } }, { events: [] });
    assert.equal(title.result.result.value, 'A');
  });
});

test('cookies: Storage.setCookies / getCookies / deleteCookies round-trip', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Storage.setCookies', params: { cookies: [{ name: 'sid', value: '99', domain: 'example.com', path: '/' }] } }, { events: [] });
    let res = await cdp.handleCdp({ id: 2, method: 'Storage.getCookies', params: {} }, { events: [] });
    assert.ok(res.result.cookies.some((c) => c.name === 'sid' && c.value === '99'));
    await cdp.handleCdp({ id: 3, method: 'Storage.deleteCookies', params: { name: 'sid' } }, { events: [] });
    res = await cdp.handleCdp({ id: 4, method: 'Network.getAllCookies', params: {} }, { events: [] });
    assert.equal(res.result.cookies.some((c) => c.name === 'sid'), false);
  });
});

test('layout metrics, accessibility tree, screenshot refusal', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Page.navigate', params: { url: base + '/a' } }, { events: [] });
    const lm = await cdp.handleCdp({ id: 2, method: 'Page.getLayoutMetrics', params: {} }, { events: [] });
    assert.equal(lm.result.layoutViewport.width, 1280);
    const ax = await cdp.handleCdp({ id: 3, method: 'Accessibility.getFullAXTree', params: {} }, { events: [] });
    const roles = ax.result.nodes.map((n) => n.role?.value);
    assert.ok(roles.includes('WebArea'));
    assert.ok(roles.includes('link'), `roles: ${roles}`);
    assert.ok(roles.includes('button'));
    const shot = await cdp.handleCdp({ id: 4, method: 'Page.captureScreenshot', params: {} }, { events: [] });
    assert.ok(shot.error && /no pixel engine/.test(shot.error.message));
  });
});

test('unknown CDP methods return protocol errors, not fake success', async () => {
  await withServer(async (cdp) => {
    const res = await cdp.handleCdp({ id: 1, method: 'Nope.doesNotExist', params: {} }, { events: [] });
    assert.equal(res.error.code, -32601);
    assert.match(res.error.message, /Nope\.doesNotExist/);
    // Fetch interception is not implemented: it must say so, not silently ack.
    const fetchRes = await cdp.handleCdp({ id: 2, method: 'Fetch.enable', params: {} }, { events: [] });
    assert.equal(fetchRes.error.code, -32601);
    // Harmless startup probes real clients send are acked explicitly.
    const probe = await cdp.handleCdp({ id: 3, method: 'Performance.enable', params: {} }, { events: [] });
    assert.deepEqual(probe.result, {});
  });
});

test('Page.addScriptToEvaluateOnNewDocument actually runs on navigation (and removal works)', async () => {
  await withServer(async (cdp) => {
    const add = await cdp.handleCdp({ id: 1, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: "document.title = 'injected';" } }, { events: [] });
    const identifier = add.result.identifier;
    assert.ok(identifier);
    await cdp.handleCdp({ id: 2, method: 'Page.navigate', params: { url: base + '/b' } }, { events: [] });
    let ev = await cdp.handleCdp({ id: 3, method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } }, { events: [] });
    assert.equal(ev.result.result.value, 'injected');
    await cdp.handleCdp({ id: 4, method: 'Page.removeScriptToEvaluateOnNewDocument', params: { identifier } }, { events: [] });
    await cdp.handleCdp({ id: 5, method: 'Page.navigate', params: { url: base + '/b' } }, { events: [] });
    ev = await cdp.handleCdp({ id: 6, method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } }, { events: [] });
    assert.equal(ev.result.result.value, 'B');
  });
});

test('Network.setExtraHTTPHeaders are actually sent', async () => {
  await withServer(async (cdp) => {
    await cdp.handleCdp({ id: 1, method: 'Network.setExtraHTTPHeaders', params: { headers: { 'x-nomad-test': 'hello42' } } }, { events: [] });
    await cdp.handleCdp({ id: 2, method: 'Page.navigate', params: { url: base + '/echo' } }, { events: [] });
    const ev = await cdp.handleCdp({ id: 3, method: 'Runtime.evaluate', params: { expression: 'document.body.textContent', returnByValue: true } }, { events: [] });
    assert.match(ev.result.result.value, /hdr:hello42/);
  });
});

test('WebSocket frames larger than 64 KiB round-trip (127-length encoding)', async () => {
  await withServer(async (cdp, info) => {
    const version = await (await fetch(`${info.url}/json/version`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const pending = new Map();
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const call = (id, method, params = {}) => new Promise((resolve) => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
    try {
      const expected = 'x'.repeat(70000);
      const msg = await call(1, 'Runtime.evaluate', { expression: `'${expected}'`, returnByValue: true });
      assert.equal(msg.result.result.value.length, 70000);
    } finally { ws.close(); }
  });
});
