// Nomad for agents — the whole loop in one file, no browser process to babysit.
// Run:  node examples/agent.js [url]

import { Browser } from '../src/index.js';

const startUrl = process.argv[2] || 'https://example.com';

const browser = new Browser(); // fresh, isolated session — clean every run
const page = await browser.newPage();

const t0 = performance.now();
await page.goto(startUrl);
console.log(`Loaded "${page.title()}" (${page.status()}) in ${Math.round(performance.now() - t0)}ms total`);
console.log('Fetch breakdown:', page.timing());

// What an agent actually wants: readable content, not a pile of divs.
console.log('\n--- Markdown ---\n');
console.log(page.markdown());

console.log('\n--- Links ---\n');
for (const l of page.links().slice(0, 10)) console.log(`- ${l.text || '(no text)'} → ${l.href}`);

// Drive the page the way scripts expect.
const h1 = await page.evaluate("document.querySelector('h1')?.textContent ?? document.title");
console.log('\nHeadline via evaluate():', h1);

await browser.close();
console.log('\nSession closed. Cookies, storage and state discarded — nothing carried over.');
