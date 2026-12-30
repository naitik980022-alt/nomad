// Academic connector (Crossref) tests — run with `npm test` (node --test).
// extractCrossrefItems is offline; searchAcademic uses an injected fetchImpl.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchAcademic, extractCrossrefItems } from '../src/index.js';

const FIXTURE = {
  message: {
    items: [
      { title: [{ title: 'A paper about Nomad' }], DOI: '10.1234/abc', URL: 'https://example.com/10.1234/abc', author: [{ given: 'Ada', family: 'Lovelace' }], published: '2024-05-01' },
      { title: [{ title: 'Another paper' }], author: [], published: null },
    ],
  },
};

test('extractCrossrefItems normalizes Crossref items', () => {
  const items = extractCrossrefItems(FIXTURE);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'A paper about Nomad');
  assert.equal(items[0].url, 'https://example.com/10.1234/abc');
  assert.deepEqual(items[0].authors, ['Ada Lovelace']);
  assert.equal(items[0].year, '2024');
  assert.equal(items[1].url, null);
});

test('searchAcademic with injected fetchImpl', async () => {
  const fake = async (url) => ({ status: 200, url, headers: new Headers(), body: JSON.stringify(FIXTURE), ms: 2, blocked: false, redirects: 0 });
  const r = await searchAcademic('nomad', { fetchImpl: fake });
  assert.equal(r.total, 2);
  assert.equal(r.results[0].doi, '10.1234/abc');
});

test('searchAcademic without query throws', async () => {
  await assert.rejects(() => searchAcademic('  '), TypeError);
});
