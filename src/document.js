// Document reader: fetch a URL (or data:/file: via fetchURL) and return
// extracted text. HTML goes through the existing parser; PDFs get a very
// small text extractor for uncompressed PDFs (Tj/TJ literal strings).
// Compressed PDF streams are not supported (no dependency).

import { fetchURL } from './net.js';
import { parseHTML, extractText } from './dom.js';

function unescapePdf(s) {
  return s.replace(/\\([()\\])/g, '$1');
}

/** Minimal PDF literal-string extraction (uncompressed PDFs only). */
export function extractPdfText(content) {
  const out = [];
  const re = /\(((?:[^()\\]|\\.)*)\)\s*Tj/g;
  let m;
  while ((m = re.exec(String(content ?? '')))) {
    const t = unescapePdf(m[1]).trim();
    if (t) out.push(t);
  }
  return out.join(' ');
}

function looksLikePdf(body) {
  return String(body ?? '').trimStart().startsWith('%PDF');
}

/** Read a document (HTML or PDF) from a URL / data: URL / file path. */
export async function readDocument(source, options = {}) {
  const { allowFileAccess = false, timeoutMs = 30000, fetchImpl = fetchURL, maxResponseBytes } = options;
  if (source.startsWith('file://')) {
    if (!allowFileAccess) throw new Error('readDocument: file:// access is disabled (pass allowFileAccess: true)');
    const path = decodeURIComponent(new URL(source).pathname);
    const { readFile } = await import('node:fs/promises');
    return { format: 'file', source, text: await readFile(path, 'utf8') };
  }
  const res = await fetchImpl(source, { timeoutMs, maxResponseBytes });
  const body = res.body;
  if (looksLikePdf(body)) {
    return { format: 'pdf', source, text: extractPdfText(body) };
  }
  const doc = parseHTML(body);
  return { format: 'html', source, text: extractText(doc) };
}
