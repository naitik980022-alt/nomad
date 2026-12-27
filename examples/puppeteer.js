// Keep your Puppeteer code — point it at Nomad over CDP. No rewrites.
//
// 1. Start the server:   nomad serve --port 9222
// 2. Install a client:   npm i puppeteer-core    (not puppeteer — that bundles Chrome)
// 3. Run this file:      node examples/puppeteer.js

import puppeteer from 'puppeteer-core';

const browser = await puppeteer.connect({
  browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/nomad-1',
});

const page = await browser.newPage();
await page.goto('https://example.com');
console.log('Title:', await page.title());
console.log('H1:', await page.evaluate(() => document.querySelector('h1')?.textContent ?? document.title));

await browser.disconnect();
