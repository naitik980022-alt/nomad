# CLI reference

Data always goes to stdout; timing/diagnostics to stderr. Exit codes: `0` success, `1` fetch errors / HTTP ≥ 400, `2` usage errors.

## `nomad fetch <url>`

| Option | Meaning |
|---|---|
| `--dump <format>` | `html` (default) \| `text` \| `markdown` \| `links` |
| `--selector <css>` | Only output the first matching element |
| `--eval <js>` / `-e` | Evaluate JS in the page; print result as JSON |
| `--no-js` | Do not run page scripts |
| `--wait <seconds>` | Extra settle time after load |
| `--timeout <seconds>` | Navigation timeout (default 30) |
| `--user-agent <ua>` | Override the User-Agent |
| `-o, --output <file>` | Write to file instead of stdout |
| `-q, --quiet` | Suppress the timing line on stderr |

## `nomad search <query>`

Web search via the DuckDuckGo HTML endpoint.

| Option | Meaning |
|---|---|
| `--max-results <n>` | Max results (default 10) |
| `--json` | Print machine-readable JSON |

Output (default): one block per result (`- title`, `  url`, `  snippet`).

## `nomad serve`

`--port <n>` (default 9222), `--host <host>` (default 127.0.0.1). CDP discovery at `/json/version`, HTTP API at `/api/*` (see [cdp-playwright.md](cdp-playwright.md)).

## `nomad mcp`

Stdio by default. `--http --port <n>` (default 3000) serves JSON-RPC over HTTP plus `GET /health` and `GET /tools/list`. See [mcp.md](mcp.md).

## `nomad bench`

`--runs <n>` (default 15), `--url <url>` to also time full network fetches. See [benchmarks.md](benchmarks.md).

## Global

`nomad --help`, `nomad --version`.
