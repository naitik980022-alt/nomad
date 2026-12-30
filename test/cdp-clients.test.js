// Nomad CDP real-client tests — run with `npm test` (node --test).
// Drives Nomad with ACTUAL puppeteer-core and playwright-core clients
// (connectOverCDP / connect), the way real users do. These packages are
// optional test tooling only (Nomad itself stays zero-dependency):
//   npm i --no-save puppeteer-core playwright-core
// Without them these tests skip; CI installs them in a dedicated job.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCdpServer } from '../src/index.js';

let puppeteer = null;
let playwright = null;
try { puppeteer = (await import('puppeteer-core')).default; } catch { /* optional */ }
try { playwright = await import('playwright-core'); } catch { /* optional */ }

const FIXTURE = `<!doctype html><html><head><title>Fixture</title></head><body>
<main><h1 id="heading">Hello</h1><a class="next" href="/target">next page</a>
<input id="name"><p id="echo"></p></main>
<script>document.getElementById('name').addEventListener('input', e => { document.getElementById('echo').textContent = 'typed:' + e.target.value; });</script>
</body></html>`;
const TARGET = '<html><head><title>Target</title></head><body><main><p>Landed</p></main></body></html>';

let fx, base, cdp, cdpInfo;
before(async () => {
  fx = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FIXTURE); }
    else if (req.url === '/target') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(TARGET); }
    else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => fx.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fx.address().port}`;
  cdp = createCdpServer({ port: 0, host: '127.0.0.1', browserOptions: { allowPrivateHosts: true } });
  cdpInfo = await cdp.listen(0, '127.0.0.1');
});
after(async () => {
  await cdp.close();
  await new Promise((r) => fx.close(r));
});

test('puppeteer-core: connect -> newPage -> goto -> evaluate/$eval/type/click', { skip: !puppeteer, timeout: 60000 }, async () => {
  const version = await (await fetch(`${cdpInfo.url}/json/version`)).json();
  const browser = await puppeteer.connect({ browserWSEndpoint: version.webSocketDebuggerUrl, protocolTimeout: 30000 });
  try {
    const page = await browser.newPage();
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    assert.equal(await page.title(), 'Fixture');
    assert.equal(await page.evaluate(() => document.querySelector('h1').textContent), 'Hello');
    assert.equal(await page.$eval('#heading', (el) => el.textContent), 'Hello');
    assert.match(await page.content(), /Hello/);
    await page.type('#name', 'ada');
    assert.equal(await page.evaluate(() => document.getElementById('echo').textContent), 'typed:ada');
    await page.click('a.next');
    await page.waitForFunction(() => document.title === 'Target', { timeout: 10000 });
    assert.equal(await page.title(), 'Target');
  } finally {
    browser.disconnect();
  }
});

test('playwright-core: connectOverCDP -> goto -> evaluate/locators/click', { skip: !playwright, timeout: 60000 }, async () => {
  const browser = await playwright.chromium.connectOverCDP(cdpInfo.url);
  try {
    const context = browser.contexts()[0] || await browser.newContext();
    const page = await context.newPage();
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    assert.equal(await page.title(), 'Fixture');
    assert.equal(await page.evaluate(() => document.querySelector('h1').textContent), 'Hello');
    assert.equal(await page.locator('#heading').textContent(), 'Hello');
    await page.locator('a.next').click();
    await page.waitForFunction(() => document.title === 'Target');
    assert.equal(await page.title(), 'Target');
  } finally {
    await browser.close();
  }
});
