// Native web search tests — run with `npm test` (node --test).
// parseDDGResults is covered offline; searchWeb is covered with an injected
// fetchImpl (offline) and, opt-in, with a real network call.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDDGResults, searchWeb } from '../src/index.js';

const FIXTURE = `
<div class="result">
<a class="result__a" href="https://example.com/1">First result</a>
<div class="result__snippet">Snippet one</div>
</div>
<div class="result">
<a class="result__a" href="https://example.com/2">Second result</a>
<div class="result__snippet">Snippet two</div>
</div>
<div class="result">
<a class="result__a" href="https://example.com/3">Third result</a>
<div class="result__snippet">Snippet three</div>
</div>
`;

test('parseDDGResults extracts title, url and snippet', () => {
  const r = parseDDGResults(FIXTURE);
  assert.equal(r.length, 3);
  assert.deepEqual(r[0], { title: 'First result', url: 'https://example.com/1', snippet: 'Snippet one' });
  assert.equal(r[1].url, 'https://example.com/2');
  assert.equal(r[2].title, 'Third result');
});

test('parseDDGResults returns empty for non-search HTML', () => {
  assert.deepEqual(parseDDGResults('<html><body>nothing</body></html>'), []);
});

test('searchWeb with injected fetchImpl slices to maxResults', async () => {
  const fake = async (url, opts) => ({
    status: 200, url, headers: new Headers(), body: FIXTURE, ms: 3, blocked: false, redirects: 0,
  });
  const r = await searchWeb('nomad', { fetchImpl: fake, maxResults: 2 });
  assert.equal(r.total, 3);
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].url, 'https://example.com/1');
  assert.equal(r.query, 'nomad');
});

test('searchWeb without query throws', async () => {
  await assert.rejects(() => searchWeb('   '), TypeError);
});

test('real searchWeb (opt-in): query example', { skip: process.env.NOMAD_REAL_NETWORK !== '1' }, async () => {
  const r = await searchWeb('nomad headless browser');
  assert.ok(r.total > 0, 'expected at least one result');
  assert.ok(r.results.length > 0);
  assert.ok(r.results.every((x) => /^https?:\/\//.test(x.url)), 'results must be absolute http(s) URLs');
});
