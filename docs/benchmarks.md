# Benchmarks & methodology

Run it yourself — numbers on *your* machine are the only ones that matter:

```bash
npm run bench                                    # boot + parse (default isolation)
node bin/nomad.js bench --runs 30 --url https://example.com   # + network fetches
npm run bench:compare                            # + identical workload in real Chrome
node bin/nomad.js bench --concurrency 4          # + throughput measure
```

## What the numbers mean (since 0.3.0)

- **Session boot alone** (`new Browser()` + `newPage()`): **~0.01 ms** median — object allocation, no script execution.
- **Boot + parse with scripts, default isolation (`process`)**: **~32 ms** median on the reference machine (Apple Silicon, Node 22). The delta vs vm mode is the restricted child-process spawn per scripted page — the explicit price of the security boundary.
- **Boot + parse with `scriptIsolation: 'vm'`**: **~1.1 ms** median (the historical in-process figure).
- **Warm CLI with a scripted page**: **~66 ms** median of 7 (`node bin/nomad.js fetch <data: fixture>`), process start included. Scriptless pages skip the spawn.
- **Memory**: `bench` reports RSS before/after (delta over the run).
- **Throughput**: `--concurrency N` loads `runs` fixture pages through N workers on one Browser and reports pages/second.
- **Network is never in the boot number.** `--url` fetches are timed separately — latency to a host says something about the network, not the browser.
- Chrome comparison: a cold headless-Chrome start typically takes ~1–2 s before first load (machine-dependent). `bench:compare` measures the *identical* fixture workload (cold browser start → load → read title/text/links) for both engines on the same machine; it needs optional `puppeteer-core`/`playwright-core` + a Chrome executable (`CHROME_PATH`) and never becomes a Nomad dependency.

## Protocol

`bench/bench.js`: warmup runs are discarded; for each measured run, time (1) `new Browser()` + `newPage()`, (2) boot + `goto` a `data:` fixture (~200 nodes, inline script) + `title()`/`text()`/`links()`. Per-sample failures are isolated and counted, never abort the run. Report median + p95/min, RSS delta, and (optionally) concurrency throughput. Fixture generation is deterministic (`fixtureHTML()`), so runs are comparable across machines and commits. Raw samples and machine metadata are emitted with `--json`.
