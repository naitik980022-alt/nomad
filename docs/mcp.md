# MCP server

`nomad mcp` exposes the browser to MCP-capable agents (Claude Desktop, Cursor, custom harnesses). Stdio by default; `--http` for remote/shared use. The server keeps a live page: navigate once, then read and act against it.

```bash
nomad mcp                  # stdio
nomad mcp --http --port 3000
```

Client config (see `examples/mcp.json`):

```json
{
  "mcpServers": {
    "nomad": {
      "command": "node",
      "args": ["/absolute/path/to/nomad/bin/nomad.js", "mcp"]
    }
  }
}
```

## Tools

| Tool | What it does |
|---|---|
| `browser_navigate` | Load a URL; returns title, status, timing breakdown |
| `browser_snapshot` | Page as text / markdown / HTML (text default) |
| `browser_markdown` | Clean markdown of the live page |
| `browser_links` | `[{text, href}]` for the live page |
| `browser_metadata` | Research metadata (canonical, dates, author, headings) + provenance (final URL, status, fetch time) |
| `browser_evaluate` | Run a JS expression in the page |
| `browser_click` | Click first match of a CSS selector |
| `browser_fill` | Set an input/textarea value by selector |
| `browser_fetch` | One-shot fetch (html/text/markdown/links) without disturbing the live page |
| `browser_close` | Close the session; state discarded |

There is deliberately no `browser_screenshot` tool: Nomad does not rasterise pages. Agents get text-shaped output instead of pictures to OCR.
