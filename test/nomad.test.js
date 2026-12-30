// Nomad test suite — run with `npm test` (node --test). No network needed:
// every page is served by a local fixture server on an ephemeral port.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browser, parseHTML, htmlToMarkdown, createCdpServer, createMcpHandler } from '../src/index.js';
import { bench } from '../bench/bench.js';

let server, base;
const FIXTURE = `<!doctype html><html><head><title>Fixture</title></head><body>
<header><nav><a href="/nav">Nav link agents should skip</a></nav></header>
<main><h1 id="heading">Hello</h1>
<p>First <strong>bold</strong> paragraph with a <a href="/target">target link</a>.</p>
<ul><li>one</li><li>two</li></ul>
<input id="name" value="">
<button id="btn">Press</button>
<script>document.getElementById('heading').textContent = 'Scripted hello';</script>
</main><footer>footer</footer></body></html>`;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'session=abc123; Path=/' });
      res.end(FIXTURE);
    } else if (req.url === '/target') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Target</title></head><body><main><p>Landed.</p></main></body></html>');
    } else if (req.url === '/slow') {
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Slow</title></head><body>late</body></html>'); }, 30);
    } else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

test('goto parses, runs inline scripts, exposes title/text/markdown/links', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.newPage();
  await page.goto(base + '/');
  assert.equal(page.title(), 'Fixture');
  assert.equal(page.$('#heading').textContent, 'Scripted hello', 'inline script should have run');
  assert.match(page.text(), /First bold paragraph/);
  assert.doesNotMatch(page.markdown(), /Nav link/, 'markdown should drop nav chrome');
  assert.match(page.markdown(), /\[target link\]\(http:\/\/127\.0\.0\.1:\d+\/target\)/);
  assert.ok(page.links().some((l) => l.href.endsWith('/target')));
  await browser.close();
});

test('evaluate runs in the page context and can read/write the DOM', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/');
  assert.equal(await page.evaluate("document.querySelector('h1').textContent"), 'Scripted hello');
  await page.evaluate(() => { document.querySelector('h1').textContent = 'Changed'; });
  assert.equal(page.$('h1').textContent, 'Changed');
  await browser.close();
});

test('selectors: tag.class, #id, [attr], descendant, child, comma', async () => {
  const doc = parseHTML('<div class="a b" id="x"><span data-k="v">s</span><p>p1</p></div><div class="a"><p>p2</p></div>');
  assert.equal(doc.querySelectorAll('.a').length, 2);
  assert.equal(doc.querySelector('#x span').textContent, 's');
  assert.equal(doc.querySelector('[data-k="v"]').tag, 'span');
  assert.equal(doc.querySelectorAll('div > p').length, 2);
  assert.equal(doc.querySelectorAll('span, p').length, 3);
  assert.equal(doc.querySelector('div.a.b').attributes.id, 'x');
});

test('click follows anchors; fill sets values and fires input', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/');
  let inputSeen = false;
  page.$('#name').addEventListener('input', () => { inputSeen = true; });
  await page.fill('#name', 'ada');
  assert.equal(page.$('#name').value, 'ada');
  assert.equal(inputSeen, true);
  await page.click('a[href="/target"]');
  assert.equal(page.title(), 'Target');
  await browser.close();
});

test('sessions are isolated: cookies never bleed between browsers', async () => {
  const a = new Browser({ allowPrivateHosts: true });
  const pa = await a.fetch(base + '/');
  assert.ok(a.cookies().some((c) => c.name === 'session' && c.value === 'abc123'));
  const b = new Browser({ allowPrivateHosts: true });
  await b.fetch(base + '/slow');
  // b never visited '/', so it must not carry a's session cookie.
  void pa;
  assert.equal(b.cookies().some((c) => c.name === 'session'), false);
  await a.close(); await b.close();
});

test('trackers are blocked by default', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.newPage();
  await page.goto('https://www.googletagmanager.com/gtag/js?id=X');
  assert.equal(page.timing().blocked, true);
  await browser.close();
});

test('waitForSelector waits for late content', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/');
  // Simulate a late DOM write arriving after "load".
  setTimeout(() => {
    const el = parseHTML('<div id="late">late!</div>').querySelector('div');
    page._document.body.appendChild(el);
  }, 60);
  const el = await page.waitForSelector('#late', { timeoutMs: 2000 });
  assert.equal(el.textContent, 'late!');
  await browser.close();
});

test('screenshots are refused with guidance (no pixel engine, by design)', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/');
  assert.throws(() => page.screenshot(), /no pixel engine/);
  await browser.close();
});

test('htmlToMarkdown converts headings, lists, links, tables', () => {
  const doc = parseHTML('<html><head><title>T</title></head><body><main><h2>Head</h2><ul><li>a</li><li>b</li></ul><table><tr><td>x</td><td>y</td></tr><tr><td>1</td><td>2</td></tr></table></main></body></html>');
  const md = htmlToMarkdown(doc, 'https://example.com/');
  assert.match(md, /## Head/);
  assert.match(md, /- a\n- b/);
  assert.match(md, /\| x \| y \|/);
});

test('CDP server: /json/version, HTTP API, and WebSocket Page/Runtime', async () => {
  const cdp = createCdpServer({ port: 0, host: '127.0.0.1', browserOptions: { allowPrivateHosts: true } });
  const info = await cdp.listen(0, '127.0.0.1');
  try {
    const version = await (await fetch(`${info.url}/json/version`)).json();
    assert.match(version.Browser, /^Nomad\//);
    assert.ok(version.webSocketDebuggerUrl.startsWith('ws://'));

    const nav = await (await fetch(`${info.url}/api/navigate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: base + '/' }),
    })).json();
    assert.equal(nav.ok, true);
    assert.equal(nav.title, 'Fixture');

    const ev = await (await fetch(`${info.url}/api/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expression: 'document.title' }),
    })).json();
    assert.equal(ev.value, 'Fixture');

    // WebSocket CDP round-trip on a real socket.
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const pending = new Map();
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const call = (id, method, params = {}) => new Promise((resolve) => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
    const navMsg = await call(1, 'Page.navigate', { url: base + '/target' });
    assert.equal(navMsg.result.frameId, 'nomad-frame-1');
    const evalMsg = await call(2, 'Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    assert.equal(evalMsg.result.result.value, 'Target');
    const verMsg = await call(3, 'Browser.getVersion');
    assert.match(verMsg.result.product, /^Nomad\//);
    ws.close();
  } finally {
    await cdp.close();
  }
});

test('MCP handler: initialize, tools/list, navigate + markdown + evaluate + close', async () => {
  const mcp = createMcpHandler({ allowPrivateHosts: true });
  try {
    const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'nomad');
    const tools = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(tools.result.tools.some((t) => t.name === 'browser_navigate'));
    const nav = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: base + '/' } } });
    assert.match(nav.result.content[0].text, /Fixture/);
    const md = await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_markdown', arguments: {} } });
    assert.match(md.result.content[0].text, /Scripted hello/);
    const ev = await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_evaluate', arguments: { expression: 'document.title' } } });
    assert.equal(ev.result.content[0].text, 'Fixture');
    const shot = await mcp.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
    assert.equal(shot.result.isError, true);
  } finally {
    await mcp.close();
  }
});

test('bench: in-process boot + parse stays in the millisecond class', async () => {
  const r = await bench({ runs: 5 });
  assert.ok(r.bootParseMs < 500, `boot+parse should be fast, got ${r.bootParseMs}ms`);
  assert.ok(r.bootMs < 500, `boot should be fast, got ${r.bootMs}ms`);
});
