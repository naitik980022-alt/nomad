# Playwright & Puppeteer (CDP)

`nomad serve` exposes a Chrome DevTools Protocol endpoint plus `/json/*` discovery routes, so CDP clients connect without rewrites. **Verified end-to-end** against `playwright-core` and `puppeteer-core`: connect → `newPage` → `goto` → `title` / `evaluate` / `content` all work.

```bash
nomad serve --port 9222
```

```js
import { chromium } from 'playwright';  // use connectOverCDP, not connect

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const context = browser.contexts()[0] || await browser.newContext();
const page = await context.newPage();
await page.goto('https://example.com');
console.log(await page.title());
await browser.close();
```

Puppeteer: use `puppeteer-core` (the `puppeteer` package downloads Chrome) with `browserWSEndpoint` from `GET /json/version`. Examples: `examples/playwright.js`, `examples/puppeteer.js`.

## Supported subset

| Domain / method | Status |
|---|---|
| `Browser.getVersion` | Implemented (`product: Nomad/x.y.z`) |
| `Target.getTargets` / `createTarget` / `attachToTarget` / `getBrowserContexts` | Implemented (single-page model, flat sessions) |
| `Page.navigate` / `reload` / `getResourceTree` / `getFrameTree` | Implemented (+ lifecycle/navigation events) |
| `Page.captureScreenshot` | Error by design — no pixel engine |
| `Runtime.evaluate` / `callFunctionOn` / `getProperties` | Implemented (remote-object handles) |
| `DOM.getDocument` / `querySelector` / `getOuterHTML` / `resolveNode` | Implemented (subset) |
| `Network.enable`, `Emulation.*`, `Input.dispatch*`, others | Acknowledged |
| Unknown methods | Tolerant empty ack (no hangs) |

Notes learned from real clients: Playwright probes `/json/version/` (trailing slash normalised), needs `attachedToTarget` before the `createTarget` reply, and execution-context events only after `Runtime.enable` + frame tree. All handled; see `src/cdp.js`.

## HTTP API (same server)

`GET /health`, `GET /json/version`, `GET /json/list`, `POST /api/navigate`, `POST /api/evaluate`, `POST /api/snapshot`, `POST /api/fetch`.
