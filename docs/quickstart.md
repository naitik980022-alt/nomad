# Quickstart

Needs Node ≥ 18 and nothing else — zero runtime dependencies.

```bash
npm i -g nomad-browser        # or: git clone … && node bin/nomad.js …
nomad fetch https://example.com --dump markdown
```

Data goes to stdout, a timing line to stderr (suppress with `-q`). Exit codes: `0` success, `1` fetch/HTTP ≥ 400, `2` usage.

```bash
nomad fetch https://news.example/story --dump text
nomad fetch https://example.com --dump links
nomad fetch https://docs.example --selector article --dump text
nomad fetch https://app.example --eval "document.title"
nomad fetch https://example.com --dump markdown --wait 1 -o page.md -q
```

## JavaScript

```js
import { Browser } from 'nomad-browser';

const browser = new Browser({ blockTrackers: true });
const page = await browser.newPage();
await page.goto('https://example.com');

page.title(); page.markdown(); page.text(); page.links(); page.content();
page.timing();                       // { fetchMs, parseMs, scriptsMs, totalMs }
page.$('#heading'); page.$$('a');
await page.click('a[href="/next"]');
await page.fill('#name', 'ada');
await page.evaluate("document.title");
await page.waitForSelector('#ready');
await browser.close();               // state discarded
```

Each `Browser` owns its cookie jar and storage — sessions never share state. Trackers are blocked by default. `page.screenshot()` throws by design (no pixel engine); use `markdown()`/`text()`/`content()`. Research output: `page.metadata()` returns canonical/dates/author/headings plus provenance (final URL, status, fetch time).

Security defaults: page scripts run in a restricted child process (`scriptIsolation: 'process'`; `'vm'` opts back in-process). Private/loopback hosts are blocked (opt in: `allowPrivateHosts: true` / `--allow-private`); `file://` is denied (opt in: `allowFileAccess: true` / `--allow-file`); responses are capped at 10 MiB by default (`maxResponseBytes`). See `SECURITY.md` and `docs/audit.md`.

## Python (zero installs)

Shell out to the CLI or POST to a running server — see `examples/python.py`.

```bash
$ nomad fetch https://example.com --dump markdown
# Example Domain
This domain is for use in documentation examples …
```
