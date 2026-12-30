# Architecture

Nomad is a handful of single-purpose modules with zero dependencies:

```
CLI / MCP / CDP+HTTP             src/cli.js · src/mcp.js · src/cdp.js
        │
   Browser ── owns ── cookies · storage · pages        src/browser.js
        │
   Page ── goto · click · fill · evaluate · extract    src/page.js
        ├── DOM parser + selectors                      src/dom.js
        ├── JS in a restricted child process            src/process-sandbox.js
        │     └── worker: DOM + vm context              src/script-worker.js
        ├── network: pinned-IP fetch · cookies · SSRF   src/net.js
        └── output: markdown · text · links · metadata  src/markdown.js
```

- **No renderer.** HTML is parsed into a tree and read directly. Nothing is laid out, shaped or painted, so nothing can be slow for pixel reasons. Layout geometry is dummy data (see docs/audit.md M6) — clients that need real hit-testing/layout will not work faithfully.
- **Scripts run in a child process by default.** Each page gets a restricted Node worker (empty environment, tmpdir cwd, Node ≥22 permission model limiting fs reads to `src/`, parent-mediated network fetch, SIGKILL on close/timeout). Inside the worker, scripts run in a Node `vm` context with a DOM-backed `window` — errors collected (never fatal), timeouts enforced, known trackers refused by default. The worker owns the live DOM/listeners/timers; the parent keeps a serialized snapshot for synchronous reads and syncs it after every job. `scriptIsolation: 'vm'` inverts this to the legacy in-process mode — faster (~1 ms boot+parse on fixtures) but Node documents `vm` as *not* a security boundary, and an escaped page script reaches the host process. The CDP server defaults to `vm` because remote-object handles need in-process identity (documented tradeoff; `--process-scripts` opts the server into process mode with serializable evaluate results only). This is a pragmatic subset — DOM writes, storage, beacons and redirects work; full V8/browser-API fidelity does not, by design.
- **Network is pinned and validated.** Each hop's hostname is resolved once; the validated IPs are the ones connected to (Host header/TLS SNI preserved), closing DNS-rebinding TOCTOU. Private/loopback/link-local destinations, credential-bearing URLs, non-http(s) schemes, cross-host private redirects and (by default) `file://` are refused. Response bodies are capped while streaming. See `SECURITY.md`.
- **CDP interop details** (event ordering, flat sessions, remote-object handles, honest `-32601` errors for unimplemented methods) live in `src/cdp.js` and are documented in [cdp-playwright.md](cdp-playwright.md). Verified against `playwright-core` and `puppeteer-core` (`test/cdp-clients.test.js`).
- **One binary, many faces.** The same engine backs the CLI, library, CDP server, HTTP API and MCP server.

Tests: `node --test` over `test/*.test.js` — core, security, compatibility, concurrency, CDP (+ real-client), research extraction, benchmarks, and release checks. Fixtures are local servers only; real-network tests are opt-in (`NOMAD_REAL_NETWORK=1`).
