# Repository audit (baseline: v0.2.0, commit `cea9c18`)

Audit performed before the 0.3.0 hardening pass. Severity: **Critical**
= host compromise / credential or filesystem exposure; **High** = security
boundary bypass or silent wrong behaviour clients depend on; **Medium** =
correctness/reliability gaps with workarounds; **Low** = DX/docs polish.

## Critical

| # | Finding | Location | Impact |
|---|---|---|---|
| C1 | `file://` URLs read arbitrary local files by default; any caller (CLI, MCP `browser_fetch`, CDP `/api/fetch`, page `goto`) could read e.g. `/etc/passwd`, `~/.ssh/*`, app secrets | `src/net.js` `fetchURL` | Local-file disclosure to anyone who can reach a Nomad surface |
| C2 | Page JavaScript runs in-process in a Node `vm` context whose globals include live host objects (DOM nodes, host constructors). The classic `obj.constructor.constructor` escape yields the host `Function` → `process`. `vm` is documented by Node as *not* a security boundary | `src/sandbox.js` | Untrusted page scripts can escape to the host process: filesystem, env, network — full host compromise from a web page |

## High

| # | Finding | Location | Impact |
|---|---|---|---|
| H1 | DNS-rebinding TOCTOU: hostname is resolved and checked, then `fetch` re-resolves at connect time; a hostile authoritative server can answer public-then-private | `src/net.js` | SSRF guard bypass via rebinding |
| H2 | No response-body size limit (network or `data:`): a hostile/slow server can exhaust memory | `src/net.js` | DoS / OOM of the host process |
| H3 | `CookieJar` keyed by cookie *name only*: same-name cookies from different domains overwrite/leak across sites; `Path`/`Secure` ignored; response `Domain=` attribute not validated against the responding host | `src/net.js` `CookieJar` | Cookie injection / cross-site session confusion |
| H4 | CDP returns fake success (`{}`) for every unknown method | `src/cdp.js` default case | Clients believe unsupported features exist; failures surface later and confusingly |

## Medium

| # | Finding | Location |
|---|---|---|
| M1 | No process/OS isolation option exists for script execution (see C2) | `src/sandbox.js`, `src/page.js` |
| M2 | Markdown extraction includes hidden content (`hidden`, `display:none`); no metadata (canonical, dates, author, description) extraction; table header assumed to be row 0 | `src/markdown.js`, `src/dom.js` extractText |
| M3 | No TypeScript definitions for the public API |
| M4 | Benchmarks measure boot/parse/fetch only: no memory, throughput, or concurrency measures; real-site coverage is one gated example.com test | `bench/bench.js`, `test/compat.test.js` |
| M5 | CI is Ubuntu-only; no dependency audit step | `.github/workflows/ci.yml` |
| M6 | Layout is dummy geometry (100×20 everywhere); `MutationObserver` is a no-op; `IntersectionObserver` always reports full visibility. Functional for simple clicks, silently wrong for layout-dependent logic | `src/dom.js`, `src/sandbox.js` |
| M7 | `--proxy` accepted but not applied (documented in CLI help) | `src/cli.js` |
| M8 | `fetch` transport (undici) negotiates its own DNS/connect path, compounding H1; no connection pinning to validated IPs | `src/net.js` |

## Low

| # | Finding | Location |
|---|---|---|
| L1 | Version string duplicated as static text on the website | `index.html` |
| L2 | MCP tool descriptions don't mention private-host/file restrictions | `src/mcp.js` |
| L3 | No research-provenance output (final URL after redirects, fetch timestamps, status) attached to extraction results | `src/page.js`, `src/markdown.js` |

## What was already sound (kept)

- SSRF literal-IP/hostname blocking incl. integer/hex IPv4 encodings, IPv6 ranges, redirect re-validation (0.2.0).
- Per-session isolation, tracker blocking, resource limits (`maxPages`, navigation slots), superseding navigations with abort, idempotent close.
- Test-first culture: local-fixture suites for security/compat/concurrency/CDP/bench; real-client Puppeteer/Playwright tests in CI.
- Zero runtime dependencies; single-source version.

## Remediation order (0.3.0 pass)

1. **C1/H1/H2/H3** — default-deny `file://` (opt-in), pinned-IP transport with connect-time validation, response-size limits, correctly scoped cookies. Adversarial tests.
2. **C2/M1** — restricted child-process script execution as the default isolation mode (empty env, tmp cwd, Node permission model on ≥22, parent-mediated network fetch); `vm` mode retained only as an explicit opt-out required for CDP object identity.
3. **H4** — protocol errors for unknown CDP methods; keep tolerant acks only for an explicit harmless-probe list, verified against real clients.
4. **M2/L3** — research extraction: metadata, canonical, dates, hidden-content filtering, provenance.
5. **M3/M4/M5/L1/L2** — TypeScript definitions, memory/throughput bench measures, multi-OS CI + audit, doc corrections.
