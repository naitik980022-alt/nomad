// Research-extraction tests — run with `npm test` (node --test).
// Covers metadata (canonical/dates/author/headings), hidden-content
// filtering, table headers, redirect provenance, and the MCP metadata tool.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browser, parseHTML, htmlToMarkdown, extractMetadata, createMcpHandler } from '../src/index.js';

let server, base;
const ARTICLE = `<!doctype html><html lang="en"><head>
<title>Deep Story</title>
<meta name="description" content="A story about testing.">
<meta name="author" content="Ada Lovelace">
<meta property="article:published_time" content="2026-01-02T03:04:05Z">
<link rel="canonical" href="https://example.com/story">
</head><body>
<main><article>
<h1>Deep Story</h1>
<p>Visible paragraph with <span style="display:none">SECRET-HIDDEN</span> inline hidden text.</p>
<div hidden>SECRET-HIDDEN-BLOCK</div>
<p style="visibility:hidden">SECRET-HIDDEN-VIS</p>
<h2>Details</h2>
<table><thead><tr><th>Name</th><th>Value</th></tr></thead>
<tbody><tr><td>alpha</td><td>1</td></tr><tr><td>beta</td><td>2</td></tr></tbody></table>
</article></main>
</body></html>`;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/article') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(ARTICLE); }
    else if (req.url === '/old') { res.writeHead(302, { location: '/article' }); res.end(); }
    else { res.writeHead(404); res.end('nope'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

test('metadata: canonical, dates, author, headings, language from page only', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/article');
  const m = page.metadata();
  assert.equal(m.title, 'Deep Story');
  assert.equal(m.description, 'A story about testing.');
  assert.equal(m.canonical, 'https://example.com/story');
  assert.equal(m.publishedDate, '2026-01-02T03:04:05Z');
  assert.equal(m.modifiedDate, null, 'must not fabricate a modified date');
  assert.equal(m.author, 'Ada Lovelace');
  assert.equal(m.language, 'en');
  assert.deepEqual(m.headings, [{ level: 1, text: 'Deep Story' }, { level: 2, text: 'Details' }]);
  assert.ok(m.wordCount > 5);
  assert.equal(m.provenance.finalUrl, page.url());
  assert.equal(m.provenance.status, 200);
  assert.ok(!Number.isNaN(Date.parse(m.provenance.fetchedAt)));
  await browser.close();
});

test('metadata: JSON-LD datePublished/author fallback; missing fields are null', () => {
  const doc = parseHTML(`<html><head><title>LD</title>
    <script type="application/ld+json">{"@type":"Article","datePublished":"2025-05-05T00:00:00Z","author":{"@type":"Person","name":"Grace Hopper"}}</script>
    </head><body><main><p>body</p></main></body></html>`);
  const m = extractMetadata(doc, 'https://example.org/x');
  assert.equal(m.publishedDate, '2025-05-05T00:00:00Z');
  assert.equal(m.author, 'Grace Hopper');
  assert.equal(m.canonical, null);
  assert.equal(m.description, null);
});

test('hidden content is excluded from markdown and text', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.fetch(base + '/article');
  assert.doesNotMatch(page.markdown(), /SECRET-HIDDEN/);
  assert.doesNotMatch(page.text(), /SECRET-HIDDEN/);
  assert.match(page.markdown(), /Visible paragraph/);
  await browser.close();
});

test('tables: <th> header row gets a separator; headerless tables do not invent one', () => {
  const withHeader = htmlToMarkdown(parseHTML('<html><body><main><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></main></body></html>'), 'https://x.test/');
  assert.match(withHeader, /\| A \| B \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
  const noHeader = htmlToMarkdown(parseHTML('<html><body><main><table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table></main></body></html>'), 'https://x.test/');
  assert.match(noHeader, /\| 1 \| 2 \|\n\| 3 \| 4 \|/);
  assert.doesNotMatch(noHeader, /---/);
});

test('provenance distinguishes requested URL from final URL after redirects', async () => {
  const browser = new Browser({ allowPrivateHosts: true });
  const page = await browser.newPage();
  await page.goto(base + '/old');
  const m = page.metadata();
  assert.ok(m.provenance.finalUrl.endsWith('/article'), m.provenance.finalUrl);
  assert.equal(m.provenance.redirects, 1);
  assert.equal(m.provenance.status, 200);
  await browser.close();
});

test('MCP browser_metadata tool returns the metadata object', async () => {
  const mcp = createMcpHandler({ allowPrivateHosts: true });
  try {
    await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: base + '/article' } } });
    const res = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_metadata', arguments: {} } });
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.title, 'Deep Story');
    assert.equal(parsed.canonical, 'https://example.com/story');
    assert.ok(parsed.provenance.fetchedAt);
    const tools = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.ok(tools.result.tools.some((t) => t.name === 'browser_metadata'));
  } finally {
    await mcp.close();
  }
});
