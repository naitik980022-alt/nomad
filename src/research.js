// Research orchestration: search the web, crawl the top result, collect
// evidence, look up academic works, and produce a report.

import { searchWeb } from './search.js';
import { crawl } from './crawler.js';
import { buildEvidence } from './evidence.js';
import { searchAcademic } from './academic.js';
import { generateReport } from './report.js';

export async function research(query, options = {}) {
  const {
    maxSources = 3,
    maxDepth = 1,
    maxPages = 10,
    timeoutMs,
    fetchImpl = null,
  } = options;

  const search = await searchWeb(query, { maxResults: maxSources, timeoutMs, fetchImpl });
  let pages = [];
  if (search.results.length > 0) {
    const c = await crawl(search.results[0].url, { maxDepth, maxPages, timeoutMs, fetchImpl });
    pages = c.pages;
  }
  const evidence = buildEvidence(pages);

  let academic = null;
  try {
    academic = await searchAcademic(query, { timeoutMs, fetchImpl });
  } catch {
    academic = null; // academic lookup is best-effort
  }

  const report = generateReport({
    query,
    search,
    evidence,
    academic,
    methodology: {
      steps: ['web search', 'crawl top result', 'collect evidence', 'academic lookup'],
      limits: { maxSources, maxDepth, maxPages },
    },
    limitations: ['PDF text extraction supports uncompressed PDFs only', 'No visual browser mode (opt-in rasteriser planned)'],
  });

  return { query, search, pages, evidence, academic, report };
}
