// Deep crawler: BFS over links, depth and page caps, pagination seeds
// (link[rel=next], a#next). All fetching goes through fetchURL (or an
// injected fetchImpl in tests), so SSRF/private-host rules and response
// limits apply.

import { fetchURL, DEFAULT_MAX_RESPONSE_BYTES } from './net.js';
import { parseHTML, extractText, querySelectorAllFrom } from './dom.js';
import { extractLinks, extractAssets } from './markdown.js';

function resolveHref(href, baseUrl) {
  try { return new URL(href, baseUrl).href; } catch { return null; }
}

function findPaginationHref(doc, baseUrl) {
  const nextLinks = querySelectorAllFrom(doc, 'link[rel="next"]');
  if (nextLinks.length) {
    const href = nextLinks[0].getAttribute('href');
    if (href) return resolveHref(href, baseUrl);
  }
  const nextAnchors = querySelectorAllFrom(doc, 'a#next');
  if (nextAnchors.length) {
    const href = nextAnchors[0].getAttribute('href');
    if (href) return resolveHref(href, baseUrl);
  }
  return null;
}

async function fetchPage(url, opts) {
  const doFetch = opts.fetchImpl || fetchURL;
  const res = await doFetch(url, {
    timeoutMs: opts.timeoutMs,
    blockTrackers: opts.blockTrackers,
    maxResponseBytes: opts.maxResponseBytes,
    allowPrivateHosts: opts.allowPrivateHosts,
  });
  const doc = parseHTML(res.body);
  return {
    url: res.url,
    status: res.status,
    doc,
    text: extractText(doc),
    links: extractLinks(doc, res.url),
    assets: extractAssets(doc, res.url),
  };
}

function isCrawlable(href) {
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Crawl from startUrl. Returns { startUrl, pages, visited }. */
export async function crawl(startUrl, options = {}) {
  const {
    maxPages = 20,
    maxDepth = 2,
    timeoutMs = 30000,
    blockTrackers = true,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    allowPrivateHosts = false,
    followPagination = true,
    fetchImpl = null,
  } = options;

  const visited = new Set();
  const results = [];
  const queue = [{ url: startUrl, depth: 0 }];

  while (queue.length > 0 && results.length < maxPages) {
    const { url, depth } = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);

    let page;
    try {
      page = await fetchPage(url, {
        timeoutMs,
        blockTrackers,
        maxResponseBytes,
        allowPrivateHosts,
        fetchImpl,
      });
    } catch {
      continue; // unreachable / blocked / timed out: skip, keep crawling
    }
    if (!page) continue;

    results.push({
      url: page.url,
      status: page.status,
      text: page.text,
      links: page.links.map((l) => l.href),
      assets: page.assets,
    });

    const children = new Set();
    for (const l of page.links) if (isCrawlable(l.href)) children.add(l.href);
    if (followPagination) {
      const next = findPaginationHref(page.doc, page.url);
      if (next && isCrawlable(next)) children.add(next);
    }

    for (const href of children) {
      if (results.length >= maxPages) break;
      if (visited.has(href)) continue;
      if (depth < maxDepth) queue.push({ url: href, depth: depth + 1 });
    }
  }

  return { startUrl, pages: results, visited: [...visited] };
}
