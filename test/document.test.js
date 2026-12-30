// Document reader tests — run with `npm test` (node --test).
// Uses an injected fetchImpl (offline).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDocument, extractPdfText } from '../src/index.js';

const HTML = '<html><body><p>Some text</p></body></html>';
const PDF = '%PDF-1.4\nBT /F1 12 Tf 72 720 Td (Hello World) Tj ET\n';

const fakeFetch = async (url) => ({
  status: 200, url, headers: new Headers(), body: url.endsWith('.pdf') ? PDF : HTML, ms: 1, blocked: false, redirects: 0,
});

test('extractPdfText pulls Tj literal strings', () => {
  assert.equal(extractPdfText(PDF), 'Hello World');
  assert.equal(extractPdfText('<html></html>'), '');
});

test('readDocument returns HTML text', async () => {
  const r = await readDocument('http://x/page.html', { fetchImpl: fakeFetch });
  assert.equal(r.format, 'html');
  assert.ok(r.text.includes('Some text'));
});

test('readDocument returns PDF text (uncompressed only)', async () => {
  const r = await readDocument('http://x/doc.pdf', { fetchImpl: fakeFetch });
  assert.equal(r.format, 'pdf');
  assert.equal(r.text, 'Hello World');
});
