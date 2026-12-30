// Nomad concurrency tests — run with `npm test` (node --test).
// Covers: independent parallel sessions, maxPages, navigation slot limits,
// same-page navigation supersession, and cleanup (close idempotence,
// timers, queued navigations, waits interrupted by close).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browser } from '../src/index.js';

let server, base;
let gateResolve = null; // controllable hold for /hold

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/who') {
      const n = url.searchParams.get('n') || '?';
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `session=n${n}; Path=/` });
      res.end(`<html><head><title>Who ${n}</title></head><body><main>session n${n}</main></body></html>`);
    } else if (url.pathname === '/hold') {
      const held = new Promise((r) => { gateResolve = r; });
      held.then(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Held-done</title></head><body>released</body></html>'); });
    } else if (url.pathname === '/timer') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>0</title></head><body><script>
        window.__n = 0;
        setInterval(() => { window.__n++; document.title = String(window.__n); }, 5);
      </script></body></html>`);
    } else if (url.pathname === '/slow') {
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Slow</title></head><body>slow</body></html>'); }, 400);
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Page</title></head><body><main>p</main></body></html>');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

const fixtureBrowser = (opts = {}) => new Browser({ allowPrivateHosts: true, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('many independent sessions in parallel keep cookies/state isolated', async () => {
  const N = 12;
  const results = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const browser = fixtureBrowser();
    try {
      const page = await browser.fetch(`${base}/who?n=${i}`);
      return { title: page.title(), cookie: browser.cookies().find((c) => c.name === 'session')?.value };
    } finally { await browser.close(); }
  }));
  results.forEach((r, i) => {
    assert.equal(r.title, `Who ${i}`);
    assert.equal(r.cookie, `n${i}`, 'each session must carry only its own cookie');
  });
});

test('multiple pages in one browser load concurrently and independently', async () => {
  const browser = fixtureBrowser();
  const pages = await Promise.all([0, 1, 2, 3].map(async (i) => {
    const p = await browser.newPage();
    await p.goto(`${base}/who?n=${i}`);
    return p;
  }));
  pages.forEach((p, i) => assert.equal(p.title(), `Who ${i}`));
  assert.equal(browser.pages().length, 4);
  await browser.close();
});

test('maxPages is enforced and frees up when a page closes', async () => {
  const browser = fixtureBrowser({ maxPages: 2 });
  const p1 = await browser.newPage();
  const p2 = await browser.newPage();
  await assert.rejects(browser.newPage(), /Max pages reached/);
  await p1.close();
  const p3 = await browser.newPage(); // slot freed
  assert.ok(p3);
  await browser.close();
  void p2;
});

test('maxConcurrentNavigations queues excess gotos until a slot frees', async () => {
  const browser = fixtureBrowser({ maxConcurrentNavigations: 1 });
  const p1 = await browser.newPage();
  const p2 = await browser.newPage();
  let firstDone = false; let secondDone = false;
  const first = p1.goto(base + '/hold').then(() => { firstDone = true; });
  await sleep(30); // first is in flight, holding the only slot
  const second = p2.goto(base + '/').then(() => { secondDone = true; });
  await sleep(60);
  assert.equal(firstDone, false);
  assert.equal(secondDone, false, 'second navigation must queue behind the slot');
  gateResolve();
  await Promise.all([first, second]);
  assert.equal(firstDone, true);
  assert.equal(secondDone, true);
  assert.equal(p1.title(), 'Held-done');
  assert.equal(p2.title(), 'Page');
  await browser.close();
});

test('a second goto on the same page supersedes the in-flight one', async () => {
  const browser = fixtureBrowser();
  const page = await browser.newPage();
  const slow = page.goto(base + '/slow').catch((e) => e);
  await sleep(30);
  await page.goto(base + '/');
  const err = await slow;
  assert.ok(err instanceof Error, 'superseded navigation should reject');
  assert.match(`${err.name} ${err.message}`, /AbortError|aborted|superseded/i);
  assert.equal(page.title(), 'Page');
  await browser.close();
});

test('close is idempotent; operations after close fail; newPage after close fails', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/');
  await browser.close();
  await browser.close(); // second close is a no-op
  await assert.rejects(browser.newPage(), /closed/);
  await assert.rejects(page.goto(base + '/'), /closed/);
  await assert.rejects(page.evaluate('1+1'), /closed/);
  await assert.rejects(page.fill('#x', 'y'), /closed/);
});

test('queued navigation waiters are rejected when the browser closes', async () => {
  const browser = fixtureBrowser({ maxConcurrentNavigations: 1 });
  const p1 = await browser.newPage();
  const p2 = await browser.newPage();
  const held = p1.goto(base + '/hold').catch((e) => e);
  await sleep(30);
  const queued = p2.goto(base + '/').catch((e) => e);
  await sleep(30); // p2 is queued behind the single slot
  await browser.close();
  gateResolve();
  const [e1, e2] = await Promise.all([held, queued]);
  assert.ok(e1 instanceof Error && e2 instanceof Error, 'both navigations must settle as errors on close');
});

test('page timers are cleared on page close (interval stops mutating the page)', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/timer');
  await sleep(40);
  const before = page.title();
  assert.ok(Number(before) >= 1, `interval should have ticked before close, title=${before}`);
  await page.close();
  const frozen = page.title();
  await sleep(40);
  assert.equal(page.title(), frozen, 'interval must not fire after close');
  await browser.close();
});

test('waitForSelector rejects promptly when the page closes mid-wait', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/');
  const waiting = page.waitForSelector('#never-appears', { timeoutMs: 5000 }).catch((e) => e);
  await sleep(30);
  await page.close();
  const err = await waiting;
  assert.ok(err instanceof Error);
  assert.match(err.message, /closed/);
  await browser.close();
});

test('failed fetch() does not leak pages', async () => {
  const browser = fixtureBrowser();
  await assert.rejects(browser.fetch('http://127.0.0.1:9/nope').catch(async (e) => { throw e; }), /fetch failed|ECONNREFUSED|connect/);
  assert.equal(browser.pages().length, 0, 'page must be removed when its goto fails');
  await browser.close();
});
