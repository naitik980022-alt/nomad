# Changelog

All notable changes to Nomad are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) (0.x: minor
releases may tighten security defaults; see `docs/release.md`).

## [0.4.0] - 2026-12-30

Research upgrade stages (see `docs/research.md`).

### Added

- Native web search: `searchWeb` / `nomad search` (DuckDuckGo HTML).
- Deep crawler: `crawl` (BFS, depth/page caps, pagination via
  `link[rel=next]` / `a#next`).
- Document reader: `readDocument` (HTML via the existing extractor;
  minimal PDF text for uncompressed PDFs).
- Evidence engine: `buildEvidence` (source URL + passage per page).
- Academic connector: `searchAcademic` (Crossref API).
- Fact verification: `verifyClaim(claim, evidence)`.
- Research orchestration: `research(query)` runs search -> crawl ->
  evidence -> academic lookup and returns a structured report.
- Crawled pages now include assets (images, scripts, links) for
  multimodal extraction.

### Limitations (honest)

- PDF text extraction supports uncompressed PDFs only; compressed
  streams are not supported (no dependency).
- Visual browser mode (opt-in screenshots) is not implemented yet.

## [0.3.0] - 2026-12-30

Principal-engineer audit pass (see `docs/audit.md` for findings C1–M8).
Security defaults tighten: **breaking in 0.x terms** — `file://` is now
denied by default (opt in: `allowFileAccess` / `--allow-file`), and page
scripts run by default in a restricted child process
(`scriptIsolation: 'process'`; use `'vm'`/CDP-server default only where
in-process object identity is required).

### Security

- Default-deny `file://`; DNS resolved once and validated IPs pinned for
  the actual connection (Host/SNI preserved) — rebinding TOCTOU closed.
- Response-size limits (default 10 MiB, streamed) for network, `data:`
  and `file:` bodies.
- Cookies scoped by domain|path|name with Secure/Path honoured, foreign
  `Domain=` rejected, size/count caps.
- Isolated script execution: dedicated child process per page (empty env,
  tmp cwd, Node ≥22 permission model, parent-mediated network fetch,
  SIGKILL on close/timeout). Adversarial escape tests included.

### CDP / correctness

- Unknown CDP methods return `-32601` protocol errors (explicit ack list
  for harmless probes; verified with real Puppeteer/Playwright clients).
- `Page.addScriptToEvaluateOnNewDocument` and
  `Network.setExtraHTTPHeaders` implemented for real.
- Research extraction: `page.metadata()` (canonical, dates, author,
  headings, provenance), hidden-content filtering, `<th>`-aware tables,
  CLI `--dump metadata`, MCP `browser_metadata` (10 tools).

### DX / benchmarks / CI

- Hand-written TypeScript definitions (`types/index.d.ts`).
- Bench: RSS delta and `--concurrency` throughput; honest process-mode
  numbers (boot+parse ~32 ms with an inline script; warm CLI ~66 ms).
- CI: multi-OS matrix (Ubuntu/Windows/macOS) + `npm audit`.

## [0.2.0] - 2026-12-30

Security hardening, compatibility, concurrency, benchmarks, and CDP breadth.

### Security

- SSRF guard: loopback/private/link-local hosts (incl. `169.254.169.254`,
  integer/hex IPv4 encodings, IPv6 loopback/ULA/link-local, `*.local`,
  `*.internal`, `*.localhost`) are blocked by default; hostnames resolving
  to private addresses are rejected. Opt in deliberately with
  `allowPrivateHosts: true` / `--allow-private` (local dev and tests).
- Redirects are followed manually with per-hop re-validation (scheme must
  stay http(s); cross-host hops to private targets are rejected even when
  private hosts were opted in; max 10 hops).
- URLs with embedded credentials and non-http(s) network schemes rejected.
- `file://` with a non-local host rejected; malformed `data:` URLs rejected.
- Sandbox: WASM code generation disabled; per-page console shim (page
  scripts can no longer mutate the host console); `performance` shim;
  page timers tracked and cleared on close. `eval`/`Function` stay enabled
  because Playwright's in-page utility requires them (see `SECURITY.md`).

### Compatibility

- `DOMContentLoaded` and window `load` lifecycle events now fire.
- DOM: `el.click()` follows anchors; `classList`, writable `dataset`,
  `style`, `insertAdjacentHTML`, `removeChild`/`replaceChild`,
  `getRootNode`, `isConnected`, dummy geometry (`getBoundingClientRect`,
  `getClientRects`, `clientWidth`, …), `document.forms/links/images/scripts`,
  `elementsFromPoint`, working `IntersectionObserver`.
- Test suites: `test/compat.test.js` (dynamic JS, storage/cookies, forms,
  external scripts, browser APIs) plus an opt-in real-network test
  (`NOMAD_REAL_NETWORK=1`).

### Concurrency

- `Browser` resource limits: `maxPages` (default 32) and
  `maxConcurrentNavigations` (default 8, FIFO queue, rejected on close).
- Same-page concurrent `goto()` supersedes (aborts) the in-flight one.
- Idempotent `close()` everywhere; page timers cleared on close; waits
  reject when their page closes; failed `Browser.fetch()` no longer leaks
  the page. New `test/concurrency.test.js`.

### Benchmarks

- `nomad bench`: warmup runs, per-sample error isolation, full stats
  (median/p95/min/max/σ), machine metadata, `--json` output.
- `nomad bench --compare`: identical fixture workload in real Chrome via
  optional `puppeteer-core`/`playwright-core` (Nomad stays zero-dependency).

### CDP

- Fixed WebSocket replies >64 KiB (`writeBigUInt64BE`).
- Multiple targets/pages with per-session routing (`createTarget`,
  `closeTarget`, `detachFromTarget`, `/json/list`, `/json/new`).
- `Network` events when enabled (`requestWillBeSent`, `responseReceived`,
  `loadingFinished`); cookie set/delete/get-all; real navigation history
  (`Page.navigateToHistory`); iframe child frames; `Page.getLayoutMetrics`;
  `Accessibility.getFullAXTree`; DOM backend-node adoption
  (`describeNode`/`resolveNode` by backend id) and box-model support so
  real Puppeteer/Playwright clicks (mouse, type, `$eval`, locators) work.
- Verified end-to-end against current `puppeteer-core` and
  `playwright-core` in `test/cdp-clients.test.js` (runs in CI).

### Release engineering

- GitHub Actions CI (Node 18/20/22, bench smoke, Docker build, real-client
  CDP job), tag-triggered release workflow, single-source version
  (`src/version.js`), `npm run check`, this changelog, and
  `docs/release.md` compatibility/versioning policy.

## [0.1.0] - 2026-12-27

Initial release: zero-dependency headless browser engine (fetch/parse/
sandboxed JS), CLI (`fetch`/`serve`/`mcp`/`bench`), CDP + HTTP API,
MCP server (9 tools), website, and logo suite.
