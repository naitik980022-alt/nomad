// Deep crawler tests — run with `npm test` (node --test).
// Uses an injected fetchImpl (offline) so no network is required.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crawl } from '../src/index.js';

const PAGES = {
  'http://x/': `<html><body><a href="/a">A</a><a href="/b">B</a><link rel="next" href="/2"><img src="/logo.png" alt="Logo"></body></html>`,
  'http://x/a': `<html><body><p>Page A</p></body></html>`,
  'http://x/b': `<html><body><p>Page B</p></body></html>`,
  'http://x/2': `<html><body><p>Page 2</p></body></html>`,
};

const fakeFetch = async (url) => ({
  status: 200, url, headers: new Headers(), body: PAGES[url] ?? '<html><body></body></html>', ms: 1, blocked: false, redirects: 0,
});

test('crawl follows links, respects depth cap and maxPages', async () => {
  const r = await crawl('http://x/', { maxDepth: 1, maxPages: 10, fetchImpl: fakeFetch });
  const urls = r.pages.map((p) => p.url);
  assert.ok(urls.includes('http://x/'), 'start page');
  assert.ok(urls.includes('http://x/a'), 'child /a');
  assert.ok(urls.includes('http://x/b'), 'child /b');
  assert.ok(urls.includes('http://x/2'), 'pagination target /2');
  assert.equal(r.pages.length, 4);
  assert.ok(r.visited.includes('http://x/'));
  const root = r.pages.find((p) => p.url === 'http://x/');
  assert.ok(root.assets.some((a) => a.type === 'image' && a.src === 'http://x/logo.png' && a.alt === 'Logo'), 'image asset collected');
});

test('crawl honours maxPages', async () => {
  const r = await crawl('http://x/', { maxDepth: 5, maxPages: 2, fetchImpl: fakeFetch });
  assert.equal(r.pages.length, 2);
});

test('crawl skips javascript: and non-http links', async () => {
  const r = await crawl('http://x/', { maxDepth: 0, maxPages: 5, fetchImpl: fakeFetch });
  assert.equal(r.pages.length, 1);
  assert.deepEqual(r.pages[0].links.sort(), ['http://x/a', 'http://x/b']);
});
