# Introduction

Nomad is an open-source headless browser for AI agents and automation. It fetches pages, parses them into a DOM, runs their JavaScript in a sandbox, and returns clean content — markdown, text, links or HTML — over CDP, MCP, HTTP, a CLI, or a library API. There is no window and no rendering pipeline, which is why it boots in **tens of milliseconds** even with its default process-isolated script execution.

**The one-sentence version:** agents don't need an interface, they need speed — Nomad deletes everything built for human eyeballs and keeps everything built for reading the web.

| Metric | Nomad | Headless Chrome |
|---|---|---|
| Warm boot to parsed page | tens of ms (CLI) · ~1 ms in-process (vm mode) | ~1–2 s cold start |
| Pixels rendered | 0 — by design | Full pipeline |
| Install | Zero dependencies | 300+ MB |
| Agent output | Markdown / text / links built in | DIY extraction |
| MCP server | Built in | Not included |
| Session isolation | Fresh sandbox every session | Shared profile default |

Nomad is an independent project inspired by [Obscura](https://github.com/h4ckf0r0day/obscura). Where Obscura aims to be a full browser engine (V8, native rendering), Nomad optimises for the narrower, common agent job: *get the readable web, immediately, in machine-shaped formats.*

See also: [Quickstart](quickstart.md) · [CLI reference](cli-reference.md) · [Benchmarks](benchmarks.md) · [Architecture](architecture.md). The website version of these docs lives in `docs.html`.
