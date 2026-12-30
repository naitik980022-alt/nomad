<div align="center">

<img src="assets/logo.svg" alt="Nomad" width="280">

### The headless browser for AI agents. No UI. Just internet.

**Browsers were built for humans. Nomad isn't.**
Agents don't need windows, tabs, toolbars — or pixels they'll never look at.
They need the web, fast. Nomad boots in **tens of milliseconds**, renders **zero pixels**,
and hands your agent clean pages over CDP, MCP, HTTP, a CLI, and a library API.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node ≥18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![Zero dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)]()
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Website & docs](index.html) · [Product](product.html) · [Benchmarks](#benchmarks) · [Architecture](#architecture) · [Contributing](CONTRIBUTING.md)

</div>

---

## Why Nomad exists

Chrome was built to paint interfaces for one human at a time — not for software running thousands of sessions at once. That mismatch costs agents four ways:

- **Heavy at scale** — full browser processes (GPU, codecs, fonts) for features no agent touches.
- **Slow to start** — cold starts burn whole seconds before the first page loads.
- **The UI tax** — layout, paint and rasterisation your agent pays for, then pays again to extract meaning from pixels.
- **State bleeds** — cookies and caches carry between tasks, leaking data and breaking reproducibility.

Nomad keeps only what machines need: fetch, parse, run the page's JavaScript, return clean content. Faster, cheaper, and safer than Chrome — with none of the rewrites.

| | Nomad | Headless Chrome |
|---|---|---|
| Warm boot to parsed page | **tens of ms** (CLI, default process isolation) · ~1 ms in-process (vm mode) | ~1–2 s cold start |
| Pixels rendered | **0 — by design** | Full pipeline |
| Install | Zero dependencies | 300+ MB |
| Agent output | Markdown / text / links built in | DIY extraction |
| MCP server | Built in (9 tools) | Not included |
| Session isolation | Fresh sandbox every session | Shared profile by default |

## Install

```bash
# npm — CLI + library, Node ≥ 18, nothing else to download
npm i -g nomad-browser

# …or from source
git clone https://github.com/naitik980022-alt/nomad.git
cd nomad
node bin/nomad.js --version

# …or Docker (one container is the whole install)
docker build -t nomad .
docker run -p 9222:9222 nomad
```

No account. No telemetry. No phone-home — the only network traffic Nomad makes is the pages your agents ask for.

## 30-second demo

```bash
# Markdown, text, links or HTML — timing line on stderr, data on stdout
nomad fetch https://example.com --dump markdown
nomad fetch https://news.site/story --dump text -o story.txt
nomad fetch https://docs.site --selector article --dump text
nomad fetch https://app.site --eval "document.title"
```

```js
import { Browser } from 'nomad-browser';

const browser = new Browser();              // fresh, isolated session
const page = await browser.newPage();
await page.goto('https://example.com');

page.title();        // "Example Domain"
page.markdown();     // clean, content-first markdown (nav/footer/trackers stripped)
page.links();        // [{ text, href }]
page.timing();       // { fetchMs, parseMs, scriptsMs, totalMs }

await page.click('a[href="/next"]');        // follows anchors
await page.fill('#name', 'ada');            // sets value, fires input/change
await page.evaluate("document.querySelector('h1').textContent");

await browser.close();                      // cookies & storage discarded — every time
```

Python works with zero pip installs (CLI subprocess or the HTTP API — see [`examples/python.py`](examples/python.py)).

## Keep your Playwright / Puppeteer code

`nomad serve` speaks CDP plus the classic `/json/*` discovery routes. **Verified end-to-end** against `playwright-core` and `puppeteer-core`: connect → `newPage` → `goto` → `title` / `evaluate` / `content` all work.

```bash
nomad serve --port 9222
```

```js
import { chromium } from 'playwright';   // or puppeteer-core's connect()

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const context = browser.contexts()[0] || await browser.newContext();
const page = await context.newPage();
await page.goto('https://example.com');
console.log(await page.title());
await browser.close();
```

Full supported-subset list in [`docs/cdp-playwright.md`](docs/cdp-playwright.md). Examples: [`examples/playwright.js`](examples/playwright.js) · [`examples/puppeteer.js`](examples/puppeteer.js).

## MCP server for agents

```bash
nomad mcp            # stdio — for Claude Desktop / Cursor / custom harnesses
nomad mcp --http     # HTTP on :3000
```

Tools: `browser_navigate`, `browser_snapshot`, `browser_markdown`, `browser_links`, `browser_evaluate`, `browser_click`, `browser_fill`, `browser_fetch`, `browser_close`. Config snippet in [`examples/mcp.json`](examples/mcp.json), details in [`docs/mcp.md`](docs/mcp.md).

## HTTP API

```bash
nomad serve --port 9222 &
curl -s -X POST http://127.0.0.1:9222/api/fetch \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com","format":"markdown"}'
# GET /health · /json/version · /json/list · POST /api/navigate|evaluate|snapshot|fetch
```

## Benchmarks

Speed claims are only useful if you can reproduce them. Run it yourself:

```bash
npm run bench        # or: node bin/nomad.js bench --runs 30 [--url https://example.com]
npm run bench:compare  # same fixture workload in real Chrome (needs puppeteer-core/playwright-core + CHROME_PATH)
```

Reference machine (Apple Silicon, Node 22, median of 15–20 runs):

| Measure | Nomad |
|---|---|
| Session boot (`new Browser()` + `newPage()`) | ~0.003 ms |
| Boot + parse ~200-node page + read title/text/links | **~32 ms** default (process-isolated scripts) · **~1.1 ms** with `scriptIsolation: 'vm'` |
| Warm CLI invocation → parsed page with scripts (process start included) | **~66 ms median** measured on Node 22 (median of 7); scriptless pages avoid the script-process spawn |

Methodology, honestly: since 0.3.0 the default script-isolation mode spawns a restricted child process per page, and the numbers above include that spawn where scripts exist (scriptless pages skip it). `scriptIsolation: 'vm'` reproduces the older ~1 ms in-process figure at the cost of the weaker boundary — the tradeoff is explicit, not hidden. Session boot alone remains sub-millisecond class (0.003–0.01 ms). **Network latency is never folded into the boot number** — `--url` fetches are timed and reported separately. Headless Chrome cold-start is typically ~1–2 s before first load; Obscura's published session start is <50 ms. Full protocol in [`docs/benchmarks.md`](docs/benchmarks.md). Identical-workload check on the reference machine (cold browser start → fixture page → read, median): Chrome ~277 ms vs Nomad ~2.6 ms in vm mode — reproduce current numbers with `npm run bench:compare` (`--compare` uses the default isolation mode).

## Architecture

```
CLI / MCP / CDP+HTTP             src/cli.js · src/mcp.js · src/cdp.js
        │
   Browser ── owns ── cookies · storage · pages        src/browser.js
        │
   Page ── goto · click · fill · evaluate · extract    src/page.js
        ├── DOM parser + selectors                      src/dom.js
        ├── JS sandbox (vm + window shim)               src/sandbox.js
        ├── script process (restricted child)           src/process-sandbox.js · src/script-worker.js
        ├── network: pinned fetch · cookies · SSRF      src/net.js
        └── output: markdown · text · links · metadata  src/markdown.js
```

No renderer, zero dependencies. A session is a cookie jar, a storage map and a Page; page scripts run in a restricted child process by default (see `SECURITY.md`), so booting a session is object allocation plus one short-lived worker per scripted page.

## Deliberately not included (yet)

A rasteriser and screenshots, PDF export, WebGL, video decoding, font shaping, extensions, pixel-perfect layout. Each is a tax agents pay on every run for features they never use. Need pixels? Chrome and Obscura are excellent. Nomad's roadmap adds an *opt-in* renderer for jobs that truly need one — without slowing the 99% that don't. Page JavaScript runs in a restricted child process by default (empty env, parent-mediated network, Node permission model on ≥22; DOM writes, storage, beacons work; full V8/browser-API fidelity doesn't) — treat pages as untrusted input, as with any browser. Opting into `scriptIsolation: 'vm'` (the CDP server default, for remote-object identity) weakens that boundary to a `vm` context: Node documents `vm` as not a security boundary.

## Roadmap

- [x] Core engine: fetch → parse → scripts → markdown/text/links
- [x] CLI, library API, Python examples
- [x] CDP server — verified with Playwright & Puppeteer cores (multi-target, network events, real input/click workflows)
- [x] MCP server (stdio + HTTP)
- [x] Security hardening: SSRF guard (private hosts blocked by default), redirect validation, sandbox isolation, resource limits
- [x] Benchmark suite incl. identical-workload Chrome comparison (`nomad bench --compare`)
- [ ] Opt-in rasteriser (`page.screenshot()`, PDF) behind a flag
- [x] Research upgrades (search, crawl, document reader, evidence, fact
      verification, academic connector, orchestration, reports —
      see [docs/research.md](docs/research.md))
- [ ] CDP interception (`Fetch` domain) and broader input fidelity
- [ ] Proxy support in-engine
- [ ] Managed Nomad Cloud (sized-to-job sessions) — engine stays Apache-2.0 regardless

## Contributing & security

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately per [SECURITY.md](SECURITY.md), never via public issues. Run the suite (`npm test`, no network needed) and `npm run bench` with any performance-relevant change.

## License & credits

Apache-2.0 — see [LICENSE](LICENSE).

Nomad is an independent project, **inspired by [Obscura](https://github.com/h4ckf0r0day/obscura)** — thanks to that project for showing agents deserve a browser of their own. Not affiliated; if Nomad is useful to you, star Obscura too.

Logo: `assets/logo.svg` (lockup), `assets/mark.svg` (app mark), `assets/favicon.svg`.
