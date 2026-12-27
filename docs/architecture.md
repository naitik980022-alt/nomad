# Architecture

Nomad is a handful of single-purpose modules with zero dependencies:

```
CLI / MCP / CDP+HTTP            src/cli.js · src/mcp.js · src/cdp.js
        │
   Browser ── owns ── cookies · storage · pages        src/browser.js
        │
   Page ── goto · click · fill · evaluate · extract    src/page.js
        ├── DOM parser + selectors                      src/dom.js
        ├── JS sandbox (vm + window shim)               src/sandbox.js
        ├── network: fetch · cookies · tracker block    src/net.js
        └── output: markdown · text · links             src/markdown.js
```

- **No browser process.** A "session" is a cookie jar, a storage map, and a Page. Booting one is object allocation, not process management — hence ~1 ms in-process.
- **No renderer.** HTML is parsed into a tree and read directly. Nothing is laid out, shaped or painted, so nothing can be slow for pixel reasons.
- **Scripts run sandboxed.** Node's `vm` with a DOM-backed `window`; errors collected (never fatal), timeouts enforced, known trackers refused by default. This is a pragmatic subset — DOM writes, storage, beacons and redirects work; full V8/browser-API fidelity does not, by design. Treat pages as untrusted input.
- **CDP interop details** (event ordering, flat sessions, remote-object handles) live in `src/cdp.js` and are documented in [cdp-playwright.md](cdp-playwright.md). Verified against `playwright-core` and `puppeteer-core`.
- **One binary, many faces.** The same engine backs the CLI, library, CDP server, HTTP API and MCP server.

Tests: `test/nomad.test.js` (`node --test`, local fixture servers only — no network).
