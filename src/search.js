// Native web search (DuckDuckGo HTML endpoint). Zero dependencies.
// The parser is regex-based and deliberately tolerant: only the two
// classes DuckDuckGo emits for results are required.

import { fetchURL } from './net.js';

const RESULT_RE = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/g;

export function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** Parse a DuckDuckGo HTML search response into {title,url,snippet} rows. */
export function parseDDGResults(html) {
  const out = [];
  const re = new RegExp(RESULT_RE.source, 'g');
  let m;
  while ((m = re.exec(String(html ?? '')))) {
    const url = m[1];
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    const snippet = decodeEntities(m[3].replace(/<[^>]+>/g, '').trim());
    if (url) out.push({ title, url, snippet });
  }
  return out;
}

/** Search the web via DuckDuckGo's HTML endpoint. */
export async function searchWeb(query, options = {}) {
  const {
    maxResults = 10,
    timeoutMs = 15000,
    fetchImpl = fetchURL,
  } = options;
  const q = String(query ?? '').trim();
  if (!q) throw new TypeError('searchWeb: query must be a non-empty string');
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const res = await fetchImpl(url, { timeoutMs });
  if (res.body === '') throw new Error(`searchWeb: empty response for "${q}"`);
  const all = parseDDGResults(res.body);
  return { query: q, url, results: all.slice(0, maxResults), total: all.length, ms: res.ms };
}
