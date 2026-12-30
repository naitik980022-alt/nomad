// Nomad security tests — run with `npm test` (node --test).
// Covers: SSRF host blocking (literal + DNS), scheme allowlist, credentials
// in URLs, redirect validation, file:/data: handling, JS sandbox isolation.
// All network access is to a loopback fixture server or is blocked before
// any connection is attempted.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Browser, fetchURL, isPrivateHostname, isPrivateIPv4, isPrivateIPv6, BlockedUrlError } from '../src/index.js';
import { assertHostResolvesPublic } from '../src/net.js';

let server, base, hits = 0, tmpdir;

before(async () => {
  server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Home</title></head><body>hi</body></html>'); }
    else if (req.url === '/redir-relative') { res.writeHead(302, { location: '/target' }); res.end(); }
    else if (req.url === '/target') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Target</title></head><body>landed</body></html>'); }
    else if (req.url === '/redir-private') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); }
    else if (req.url === '/redir-file') { res.writeHead(302, { location: 'file:///etc/passwd' }); res.end(); }
    else if (req.url === '/redir-loop') { res.writeHead(302, { location: '/redir-loop' }); res.end(); }
    else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  tmpdir = await mkdtemp(path.join(os.tmpdir(), 'nomad-sec-'));
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(tmpdir, { recursive: true, force: true });
});

test('isPrivateHostname: loopback, private, link-local, metadata, integer/hex forms', () => {
  for (const h of ['127.0.0.1', '127.5.0.9', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1',
    '169.254.169.254', '0.0.0.0', '100.64.0.1', 'localhost', 'api.localhost', 'printer.local',
    'host.internal', 'box.home.arpa', '[::1]', '[fe80::1]', '[fd00::9]', '[::ffff:127.0.0.1]']) {
    assert.equal(isPrivateHostname(h), true, h);
  }
  for (const h of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', 'example.com', '[2606:4700:4700::1111]']) {
    assert.equal(isPrivateHostname(h), false, h);
  }
  // WHATWG URL normalises integer/hex IPv4 forms to dotted quad before we see them.
  assert.equal(isPrivateHostname(new URL('http://2130706433/').hostname), true);
  assert.equal(isPrivateHostname(new URL('http://0x7f.1/').hostname), true);
  assert.equal(isPrivateIPv4('192.168.1.1'), true);
  assert.equal(isPrivateIPv4('8.8.4.4'), false);
  assert.equal(isPrivateIPv6('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIPv6('::ffff:7f00:1'), true);
  assert.equal(isPrivateIPv6('2001:4860:4860::8888'), false);
});

test('fetchURL blocks private/localhost/literal targets before any connection', async () => {
  const blocked = [
    'http://127.0.0.1:9/x', 'http://localhost:9/x', 'http://10.0.0.5/x',
    'http://192.168.1.1/', 'http://172.20.3.4/', 'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/', 'http://[fe80::1]/', 'http://2130706433/', 'http://0.0.0.0/',
  ];
  for (const u of blocked) {
    await assert.rejects(fetchURL(u), (err) => err instanceof BlockedUrlError && err.code === 'NOMAD_BLOCKED_URL', u);
  }
});

test('fetchURL rejects non-http(s) schemes and credentials in URL', async () => {
  for (const u of ['ftp://example.com/x', 'gopher://example.com/x', 'http://user:pass@example.com/x', 'https://user@example.com/']) {
    await assert.rejects(fetchURL(u), (err) => err.code === 'NOMAD_BLOCKED_URL', u);
  }
});

test('hostname resolving to a private address is blocked (DNS check)', async () => {
  // localhost resolves via hosts file / resolver to loopback — no external DNS needed.
  await assert.rejects(assertHostResolvesPublic('localhost'), (err) => err.code === 'NOMAD_BLOCKED_URL');
  // Literal public IPs skip DNS entirely.
  await assertHostResolvesPublic('8.8.8.8');
  await assertHostResolvesPublic('localhost', { allowPrivateHosts: true });
});

test('default Browser cannot reach loopback; allowPrivateHosts opts in', async () => {
  const beforeHits = hits;
  const strict = new Browser();
  await assert.rejects(strict.fetch(base + '/'), /Blocked private\/localhost host/);
  assert.equal(hits, beforeHits, 'blocked request must not reach the server');
  await strict.close();

  const lax = new Browser({ allowPrivateHosts: true });
  const page = await lax.fetch(base + '/');
  assert.equal(page.title(), 'Home');
  await lax.close();
});

test('redirects: relative followed; to-private, to-file, and loops rejected', async () => {
  const ok = await fetchURL(base + '/redir-relative', { allowPrivateHosts: true });
  assert.equal(ok.status, 200);
  assert.ok(ok.url.endsWith('/target'), `final url ${ok.url}`);
  assert.equal(ok.redirects, 1);

  await assert.rejects(
    fetchURL(base + '/redir-private', { allowPrivateHosts: true }),
    (err) => err.code === 'NOMAD_BLOCKED_URL',
  );
  await assert.rejects(
    fetchURL(base + '/redir-file', { allowPrivateHosts: true }),
    (err) => err.code === 'NOMAD_BLOCKED_URL',
  );
  await assert.rejects(
    fetchURL(base + '/redir-loop', { allowPrivateHosts: true, maxRedirects: 3 }),
    /Too many redirects/,
  );
});

test('file:// explicit local read allowed; remote-host file:// blocked', async () => {
  const f = path.join(tmpdir, 'page.html');
  await writeFile(f, '<html><head><title>Local</title></head><body>from disk</body></html>');
  const res = await fetchURL(`file://${f}`);
  assert.equal(res.status, 200);
  assert.match(res.body, /from disk/);
  await assert.rejects(fetchURL('file://example.com/etc/passwd'), (err) => err.code === 'NOMAD_BLOCKED_URL');
});

test('data: URLs decode; malformed data: URL rejected', async () => {
  assert.equal((await fetchURL('data:,hello%20world')).body, 'hello world');
  assert.equal((await fetchURL('data:text/plain;base64,aGk=')).body, 'hi');
  await assert.rejects(fetchURL('data:no-comma-here'), /Invalid data: URL/);
});

test('sandbox: no Node builtins reachable directly or via eval/Function', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/');
  assert.equal(await page.evaluate('typeof process'), 'undefined');
  assert.equal(await page.evaluate('typeof require'), 'undefined');
  assert.equal(await page.evaluate('typeof Buffer'), 'undefined');
  assert.equal(await page.evaluate('typeof global'), 'undefined');
  // eval/Function remain available (Playwright's in-page utility needs
  // `new Function`), but they still cannot reach Node builtins.
  assert.equal(await page.evaluate('eval("typeof process")'), 'undefined');
  assert.equal(await page.evaluate('new Function("return typeof require")()'), 'undefined');
  await browser.close();
});

test('sandbox: page scripts cannot mutate the host console', async () => {
  const hostLog = console.log;
  const browser = new Browser({ allowPrivateHosts: true });
  const dataUrl = 'data:text/html,<html><head><title>T</title></head><body><script>console.log = () => { globalThis.__pwned = true; };</script></body></html>';
  const page = await browser.fetch(dataUrl);
  assert.equal(console.log, hostLog, 'host console.log must be untouched by page scripts');
  await browser.close();
});

test('sandbox: in-page fetch to private hosts is blocked', async () => {
  const browser = new Browser({ allowPrivateHosts: true }); // fixture page itself is loopback
  // The page is loaded from data:, then its script fetches a private target.
  // allowPrivateHosts on the Browser would permit it, so use a strict browser
  // with a data: page (data: needs no private access) and a private fetch.
  await browser.close();
  const strict = new Browser();
  const html = `<html><head><title>P</title></head><body><div id="m">pending</div>
  <script>fetch('http://127.0.0.1:9/').then(() => { document.getElementById('m').textContent = 'fetched'; })
  .catch(() => { document.getElementById('m').textContent = 'blocked'; });</script></body></html>`;
  const page = await strict.fetch('data:text/html;base64,' + Buffer.from(html).toString('base64'));
  await page.waitForFunction(() => document.getElementById('m').textContent !== 'pending', { timeoutMs: 3000 });
  assert.equal(page.$('#m').textContent, 'blocked');
  await strict.close();
});
