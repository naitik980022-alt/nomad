// Research orchestration + report tests — run with `npm test` (node --test).
// Uses injected fetchImpl (offline).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { research } from '../src/index.js';

const SEARCH_HTML = `
<div class="result">
<a class="result__a" href="http://x/">Nomad page</a>
<div class="result__snippet">A page about nomad</div>
</div>`;

const CROSSREF_JSON = { message: { items: [{ title: [{ title: 'A paper' }], DOI: '10.1/x', URL: 'https://doi.org/10.1/x', author: [], published: null }] } };

const PAGES = {
  'http://x/': `<html><body><a href="/a">A</a></body></html>`,
  'http://x/a': `<html><body><p>Page A</p></body></html>`,
};

const fakeFetch = async (url) => {
  if (url.includes('html.duckduckgo.com')) {
    return { status: 200, url, headers: new Headers(), body: SEARCH_HTML, ms: 1, blocked: false, redirects: 0 };
  }
  if (url.includes('api.crossref.org')) {
    return { status: 200, url, headers: new Headers(), body: JSON.stringify(CROSSREF_JSON), ms: 1, blocked: false, redirects: 0 };
  }
  return { status: 200, url, headers: new Headers(), body: PAGES[url] ?? '<html><body></body></html>', ms: 1, blocked: false, redirects: 0 };
};

test('research orchestrates search, crawl, evidence, academic and report', async () => {
  const r = await research('nomad', { fetchImpl: fakeFetch });
  assert.equal(r.search.total, 1);
  assert.equal(r.pages.length, 2); // start + /a
  assert.equal(r.evidence.length, 2);
  assert.equal(r.academic.results.length, 1);
  assert.equal(r.report.query, 'nomad');
  assert.deepEqual(r.report.sources, ['http://x/']);
  assert.ok(r.report.evidence.length > 0);
  assert.equal(r.report.academic.length, 1);
  assert.deepEqual(r.report.methodology.steps, ['web search', 'crawl top result', 'collect evidence', 'academic lookup']);
  assert.ok(r.report.limitations.length > 0);
});
