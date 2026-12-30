// Academic research connector: query Crossref (https://api.crossref.org).
// Zero dependencies — Crossref speaks JSON over plain HTTPS.

import { fetchURL } from './net.js';

export function extractCrossrefItems(json) {
  const msg = json && json.message ? json.message : null;
  if (!msg || !Array.isArray(msg.items)) return [];
  return msg.items.map((it) => ({
    title: Array.isArray(it.title) && it.title.length ? it.title.map((t) => t && t.title ? t.title : '').filter(Boolean).join(' ') : '',
    url: it.URL || (it.DOI ? `https://doi.org/${it.DOI}` : null),
    doi: it.DOI || null,
    authors: Array.isArray(it.author) ? it.author.map((a) => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean) : [],
    year: it.published ? String(it.published).slice(0, 4) : null,
  }));
}

/** Search scholarly works via Crossref. */
export async function searchAcademic(query, options = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new TypeError('searchAcademic: query must be a non-empty string');
  const url = `https://api.crossref.org/works?query=${encodeURIComponent(q)}&rows=5`;
  const doFetch = options.fetchImpl || fetchURL;
  const res = await doFetch(url, { timeoutMs: options.timeoutMs ?? 15000 });
  let json;
  try { json = JSON.parse(res.body); } catch { throw new Error(`searchAcademic: Crossref returned non-JSON`); }
  const items = extractCrossrefItems(json);
  return { query: q, url, results: items, total: items.length, ms: res.ms };
}
