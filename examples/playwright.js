// Keep your Playwright code — point it at Nomad over CDP. No rewrites.
//
// 1. Start the server:   nomad serve --port 9222
// 2. Install a client:   npm i playwright        (or puppeteer-core)
// 3. Run this file:      node examples/playwright.js

import { chromium } from 'playwright';

// Playwright's connectOverCDP speaks to /json/version, then drives the
// Page/Runtime/DOM subset Nomad implements. Scripts written for Chrome
// keep working for goto / title / evaluate / content flows.
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const context = browser.contexts()[0] || (await browser.newContext());
const page = await context.newPage();

await page.goto('https://example.com');
console.log('Title:', await page.title());
console.log('H1:', await page.evaluate(() => document.querySelector('h1')?.textContent ?? document.title));

await browser.close();
