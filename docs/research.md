# Research capabilities

Nomad's research features (added in 0.4.0) turn the fetch/parse/extract
engine into a small research pipeline: search the web, crawl the top
result, collect evidence, look up academic works, and emit a
structured report. All fetching goes through the SSRF-safe
`fetchURL` transport, so the usual security rules (private hosts
blocked, response limits, timeouts) apply.

## Implemented API

| Feature | Function | Notes |
|---|---|---|
| Native web search | `searchWeb(query, opts)`, `parseDDGResults(html)`, CLI `nomad search <query>` | DuckDuckGo HTML endpoint; injectable `fetchImpl` for tests |
| Deep crawler | `crawl(startUrl, opts)` | BFS, `maxPages`/`maxDepth` caps, pagination via `link[rel=next]` / `a#next` |
| Document reader | `readDocument(source, opts)` | HTML via the existing extractor; minimal PDF text for uncompressed PDFs |
| Evidence engine | `buildEvidence(pages)` | One row per page: source URL + text passage (capped at 280 chars) |
| Academic connector | `searchAcademic(query, opts)` | Crossref API; `extractCrossrefItems` normalizes results |
| Fact verification | `verifyClaim(claim, evidence)` | Supported when the claim text appears in an evidence passage |
| Research orchestration | `research(query, opts)` | search -> crawl top result -> evidence -> academic lookup -> report |
| Research reports | `generateReport(data)` | Structured report: sources, evidence, academic, methodology, limitations |
| Multimodal extraction (partial) | crawled pages carry `assets` (images, scripts, links) via `extractAssets` |

## Orchestration example

```js
import { research } from 'nomad-browser';

const r = await research('headless browser for agents', { maxSources: 3 });
console.log(r.report.sources);   // search result URLs
console.log(r.report.evidence);  // {source, passage} rows
console.log(r.report.academic);  // Crossref hits
```

## Priorities and status

1. [x] Native web search
2. [x] Deep crawler
3. [ ] PDF and document reader — partial: uncompressed PDFs only (see limitations)
4. [x] Evidence engine
5. [x] Fact verification (exact-text match heuristic)
6. [x] Academic research connector (Crossref)
7. [x] Multimodal extraction (partial: assets collected from crawled pages)
8. [ ] Visual browser mode (opt-in rasteriser; planned)
9. [x] Research orchestration
10. [x] Research reports

## Known limitations (honest)

- PDF text extraction supports uncompressed PDFs only; compressed
  streams are not supported (no dependency).
- `verifyClaim` is an exact-text match; it does not do semantic
  entailment or paraphrase matching.
- The crawler follows same-set-of-links discovery with depth/page caps;
  it does not handle JavaScript-rendered pagination or infinite
  scroll.
- Visual browser mode (screenshots) is not implemented; Nomad has no
  rasteriser by design.

See `SECURITY.md` for the security defaults that apply to these
features (SSRF guard, private-host blocking, response limits,
timeouts).
