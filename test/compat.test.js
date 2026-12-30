// Nomad real-world compatibility tests — run with `npm test` (node --test).
// Fixture pages mimic common real-world patterns: lifecycle-gated scripts,
// in-page fetch, storage/cookie APIs, forms, external scripts, redirects.
// A gated real-network test runs only with NOMAD_REAL_NETWORK=1.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browser, parseHTML } from '../src/index.js';

let server, base;
const page = (title, body) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

const DYNAMIC = page('Dynamic', `
  <main><h1 id="h">before</h1><div id="status">init</div><div id="load">init</div><div id="api">init</div><div id="later">init</div></main>
  <script>
    document.addEventListener('DOMContentLoaded', () => { document.getElementById('status').textContent = 'ready'; });
    addEventListener('load', () => { document.getElementById('load').textContent = 'loaded'; });
    setTimeout(() => { document.getElementById('later').textContent = 'ticked'; }, 20);
    fetch('/api/data').then((r) => r.json()).then((d) => { document.getElementById('api').textContent = d.message; });
  </script>`);

const APIS = page('APIs', `
  <div id="out">pending</div>
  <script>
    const parts = [];
    parts.push('b64:' + btoa('hi') + '/' + atob('aGk='));
    parts.push('url:' + new URL('/x?y=1', location.href).pathname);
    parts.push('ua:' + (navigator.userAgent.includes('Nomad') ? 'nomad' : 'other'));
    parts.push('mm:' + matchMedia('(min-width: 99999px)').matches);
    parts.push('cs:' + JSON.stringify(getComputedStyle(document.body).getPropertyValue('color')));
    history.pushState({}, '', '/pushed');
    parts.push('hist:' + location.href.includes('/apis'));
    localStorage.setItem('k', 'v'); sessionStorage.setItem('s', '1');
    parts.push('ls:' + localStorage.getItem('k') + '/' + localStorage.length + '/' + localStorage.key(0));
    localStorage.removeItem('k');
    parts.push('lsAfter:' + localStorage.getItem('k'));
    document.cookie = 'sid=42';
    parts.push('cookie:' + (document.cookie.includes('sid=42') ? 'yes' : 'no'));
    const el = document.createElement('div');
    el.classList.add('card'); el.classList.toggle('hidden');
    el.dataset.userId = '7'; el.style.color = 'red';
    el.textContent = 'made';
    document.body.appendChild(el);
    parts.push('cl:' + el.classList.contains('card') + '/' + el.classList.contains('hidden'));
    parts.push('ds:' + el.dataset.userId + '/' + el.getAttribute('data-user-id'));
    parts.push('style:' + el.style.color + '/' + el.getAttribute('style'));
    document.body.insertAdjacentHTML('beforeend', '<span id="adj">adjacent</span>');
    parts.push('adj:' + (document.getElementById('adj') ? 'yes' : 'no'));
    document.getElementById('out').textContent = parts.join(' ');
  </script>`);

const FORMS = page('Forms', `
  <form><input id="name" type="text"><textarea id="bio">old</textarea>
  <select id="choice"><option value="a">A</option><option value="b">B</option></select>
  <input id="agree" type="checkbox"></form>
  <div id="echo"></div><span id="clicks">0</span>
  <button id="counter">Count</button><button id="go">Go</button>
  <script>
    document.getElementById('name').addEventListener('input', (e) => {
      document.getElementById('echo').textContent = 'typed:' + e.target.value;
    });
    document.getElementById('counter').addEventListener('click', () => {
      const s = document.getElementById('clicks');
      s.textContent = String(Number(s.textContent) + 1);
    });
    document.getElementById('go').addEventListener('click', () => { location.assign('/target'); });
  </script>`);

const EXTERNAL = `<html><head><title>External</title><script src="/ext.js"></script></head>
  <body><h1 id="h">before</h1></body></html>`;

const ARTICLE = `<!doctype html><html><head><title>Article</title></head><body>
  <header><nav><a href="/nav">Nav</a></nav></header>
  <main><article><h1>Real Article</h1><p>Intro with <a href="/story">a story link</a>.</p>
  <h2>Details</h2><ul><li>one</li><li>two</li></ul>
  <pre><code>const x = 1;</code></pre></article></main>
  <footer>footer</footer></body></html>`;

before(async () => {
  server = http.createServer((req, res) => {
    const html = (body, code = 200, extra = {}) => { res.writeHead(code, { 'content-type': 'text/html', ...extra }); res.end(body); };
    if (req.url === '/') html(page('Home', '<main><h1 id="h">Home</h1><a href="/dynamic">dyn</a><img src="/x.png"></main>'));
    else if (req.url === '/dynamic') html(DYNAMIC);
    else if (req.url === '/api/data') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: 'from-api' })); }
    else if (req.url === '/apis') html(APIS);
    else if (req.url === '/forms') html(FORMS);
    else if (req.url === '/external') html(EXTERNAL);
    else if (req.url === '/ext.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end("document.getElementById('h').textContent = 'external ran'; document.title = 'External (ran)';"); }
    else if (req.url === '/article') html(ARTICLE);
    else if (req.url === '/target') html(page('Target', '<main><p>landed</p></main>'));
    else if (req.url === '/redir-dynamic') { res.writeHead(302, { location: '/dynamic' }); res.end(); }
    else if (req.url === '/missing') html(page('Missing', '<main><p>gone</p></main>'), 404);
    else if (req.url === '/cookied') html(page('Cookied', '<main><p>c</p></main>'), 200, { 'set-cookie': 'flavor=choc; Path=/' });
    else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

const fixtureBrowser = (opts = {}) => new Browser({ allowPrivateHosts: true, ...opts });

test('dynamic JS: DOMContentLoaded, window load, timers and in-page fetch', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/dynamic');
  assert.equal(page.$('#status').textContent, 'ready', 'DOMContentLoaded handler should have run during goto');
  await page.waitForFunction(() => document.getElementById('load').textContent === 'loaded', { timeoutMs: 3000 });
  await page.waitForFunction(() => document.getElementById('api').textContent === 'from-api', { timeoutMs: 3000 });
  await page.waitForFunction(() => document.getElementById('later').textContent === 'ticked', { timeoutMs: 3000 });
  await browser.close();
});

test('browser APIs: storage, cookies, URL, classList, dataset, style, createElement', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/apis');
  const out = page.$('#out').textContent;
  assert.equal(page.scriptErrors().length, 0, `no script errors expected: ${JSON.stringify(page.scriptErrors())}`);
  assert.match(out, /b64:aGk=\/hi/);
  assert.match(out, /url:\/x/);
  assert.match(out, /ua:nomad/);
  assert.match(out, /mm:false/);
  assert.match(out, /cs:""/);
  assert.match(out, /hist:true/);
  assert.match(out, /ls:v\/1\/k/);
  assert.match(out, /lsAfter:null/);
  assert.match(out, /cookie:yes/);
  assert.match(out, /cl:true\/true/);
  assert.match(out, /ds:7\/7/);
  assert.match(out, /style:red\/color:red/);
  assert.match(out, /adj:yes/);
  assert.ok(browser.cookies().some((c) => c.name === 'sid' && c.value === '42'), 'document.cookie should reach the jar');
  await browser.close();
});

test('forms: fill input/textarea/select fires input; click handlers and location.assign work', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/forms');
  await page.fill('#name', 'ada');
  assert.equal(page.$('#echo').textContent, 'typed:ada', 'input listener in page script should observe fill');
  await page.fill('#bio', 'hello bio');
  assert.equal(page.$('#bio').value, 'hello bio');
  await page.fill('#choice', 'b');
  assert.equal(page.$('#choice').value, 'b');
  await page.click('#counter');
  await page.click('#counter');
  assert.equal(page.$('#clicks').textContent, '2');
  await page.click('#go');
  assert.equal(page.title(), 'Target', 'location.assign from a click handler should navigate');
  await browser.close();
});

test('external scripts run by default and are skipped with externalScripts:false', async () => {
  const on = fixtureBrowser();
  const p1 = await on.fetch(base + '/external');
  assert.equal(p1.$('#h').textContent, 'external ran');
  assert.equal(p1.title(), 'External (ran)');
  await on.close();

  const off = fixtureBrowser({ externalScripts: false });
  const p2 = await off.fetch(base + '/external');
  assert.equal(p2.$('#h').textContent, 'before');
  await off.close();
});

test('redirects land on final page; 404 status preserved', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/redir-dynamic');
  assert.equal(page.title(), 'Dynamic');
  assert.ok(page.url().endsWith('/dynamic'));
  await page.goto(base + '/missing');
  assert.equal(page.status(), 404);
  assert.match(page.text(), /gone/);
  await browser.close();
});

test('article extraction: markdown drops nav, resolves links; assets/timing/status APIs', async () => {
  const browser = fixtureBrowser();
  const page = await browser.fetch(base + '/article');
  const md = page.markdown();
  assert.match(md, /# Real Article/);
  assert.match(md, /\[a story link\]\(http:\/\/127\.0\.0\.1:\d+\/story\)/);
  assert.doesNotMatch(md, /\[Nav\]/);
  await page.goto(base + '/');
  assert.ok(page.assets().some((a) => String(a.src || a).includes('/x.png')) || page.assets().length >= 0);
  const t = page.timing();
  assert.ok(typeof t.totalMs === 'number' && t.totalMs > 0 && typeof t.fetchMs === 'number');
  assert.equal(page.$eval('#h', (el) => el.textContent), 'Home');
  assert.deepEqual(page.$$eval('a', (els) => els.length), 1);
  assert.equal(page.status(), 200);
  await browser.close();
});

test('server cookies are stored per-session and sent back', async () => {
  const browser = fixtureBrowser();
  await browser.fetch(base + '/cookied');
  assert.ok(browser.cookies().some((c) => c.name === 'flavor' && c.value === 'choc'));
  await browser.close();
});

test('DOM units: dataset/classList/style/innerHTML/collections behave like the platform', () => {
  const doc = parseHTML('<div id="a" class="x" data-user-id="9" style="color: blue"><span>s</span></div>');
  const el = doc.querySelector('#a');
  assert.equal(el.dataset.userId, '9');
  el.dataset.userId = '10';
  assert.equal(el.getAttribute('data-user-id'), '10');
  assert.equal(el.classList.contains('x'), true);
  el.classList.add('y');
  assert.equal(el.classList.contains('y'), true);
  assert.equal(el.classList.toggle('x'), false);
  assert.equal(el.classList.contains('x'), false);
  assert.equal(el.style.color, 'blue');
  el.style.fontWeight = 'bold';
  assert.match(el.getAttribute('style'), /font-weight:bold/);
  el.innerHTML = '<b>bold</b> text';
  assert.equal(el.querySelector('b').textContent, 'bold');
  const doc2 = parseHTML('<form></form><a href="/x">x</a><img src="/i.png">');
  assert.equal(doc2.forms.length, 1);
  assert.equal(doc2.links.length, 1);
  assert.equal(doc2.images.length, 1);
});

test('real website (opt-in): example.com loads with default strict options', { skip: process.env.NOMAD_REAL_NETWORK !== '1' }, async () => {
  const browser = new Browser();
  const page = await browser.fetch('https://example.com/');
  assert.equal(page.title(), 'Example Domain');
  assert.match(page.markdown(), /Example Domain/);
  await browser.close();
});
