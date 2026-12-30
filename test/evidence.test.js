// Evidence engine tests — run with `npm test` (node --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidence } from '../src/index.js';

test('buildEvidence pairs each page with a source URL and passage', () => {
  const ev = buildEvidence([
    { url: 'https://example.com/a', text: 'Page A text' },
    { url: 'https://example.com/b', text: 'x'.repeat(400) },
  ]);
  assert.equal(ev.length, 2);
  assert.equal(ev[0].source, 'https://example.com/a');
  assert.equal(ev[0].passage, 'Page A text');
  assert.ok(ev[1].passage.endsWith('…'), 'long passage truncated');
  assert.equal(ev[1].source, 'https://example.com/b');
});
