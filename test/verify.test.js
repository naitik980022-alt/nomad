// Fact verification tests — run with `npm test` (node --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyClaim } from '../src/index.js';

const EVIDENCE = [
  { source: 'https://example.com/a', passage: 'Page A text about nomad.' },
  { source: 'https://example.com/b', passage: 'Unrelated content.' },
];

test('verifyClaim matches exact claim text in a passage', () => {
  const r = verifyClaim('Page A text about nomad.', EVIDENCE);
  assert.equal(r.supported, true);
  assert.deepEqual(r.checked, ['https://example.com/a']);
});

test('verifyClaim rejects claims not present', () => {
  const r = verifyClaim('Missing claim', EVIDENCE);
  assert.equal(r.supported, false);
  assert.deepEqual(r.checked, []);
});

test('verifyClaim is whitespace/case insensitive', () => {
  const r = verifyClaim('  page   a text about NOMAD.  ', EVIDENCE);
  assert.equal(r.supported, true);
});
