# Benchmarks & methodology

Run it yourself — numbers on *your* machine are the only ones that matter:

```bash
npm run bench                                    # in-process boot + parse
node bin/nomad.js bench --runs 30 --url https://example.com   # + network fetches
```

## What the numbers mean

- **~31 ms** — a warm CLI invocation (`node bin/nomad.js fetch …`) from process start to parsed page, local fixture. Reference machine (Apple Silicon, Node 22): **34.7 ms median of 12**; under Bun: **15.7 ms**. "Around 31 ms" is the honest class, not a cherry-picked best run.
- **~1 ms** — in-process library: `new Browser()` + `newPage()` + parse + read of a generated ~200-node document (median of 15: 1.06 ms on the reference machine; raw session boot alone measures in microseconds).
- **Network is never in the boot number.** `--url` fetches are timed separately — latency to a host says something about the network, not the browser.
- Chrome comparison: a cold headless-Chrome start typically takes ~1–2 s before first load (machine-dependent). Obscura's published session-start figure is <50 ms.

## Protocol

`bench/bench.js`: for each run, time (1) `new Browser()` + `newPage()`, (2) boot + `goto` a `data:` fixture (~200 nodes, inline script) + `title()`/`text()`/`links()`. Report the **median**. Fixture generation is deterministic (`fixtureHTML()`), so runs are comparable across machines and commits.
