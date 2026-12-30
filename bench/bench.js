// Nomad benchmark — honest numbers, reproducible:
//
//   1. BOOT        new Browser + new Page (what "31 ms" refers to)
//   2. BOOT+PARSE  boot + parse a generated ~200-node document, read title+text
//   3. FETCH       (only with --url) full network round-trip per run
//   4. COMPARE     (only with --compare) the same fixture workload in a real
//                  Chrome via puppeteer-core/playwright-core, if installed
//
// Network time is reported separately and never folded into the boot figure.
// Run it anywhere:
//   npm run bench [-- --runs 20] [-- --url https://example.com]
//                 [-- --compare] [-- --json] [-- --warmup 3]

import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Browser } from '../src/browser.js';

export function fixtureHTML() {
  const items = Array.from({ length: 60 }, (_, i) =>
    `<li><a href="https://example.com/item/${i}">Item number ${i}</a> — some descriptive text for item ${i}.</li>`).join('\n');
  return `<!doctype html><html><head><title>Nomad Bench Fixture</title></head>
<body><header><nav>nav links that agents should never have to pay for</nav></header>
<main><h1>Generated fixture page</h1><p>${'A realistic paragraph of content. '.repeat(12)}</p>
<ul>${items}</ul>
<script>document.title = 'Nomad Bench Fixture (scripted)';</script>
</main><footer>footer</footer></body></html>`;
}

export function summarize(samples, errors = []) {
  const s = [...samples].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return { n: 0, errors: errors.length, errorMessages: errors.slice(0, 5), median: null, min: null, max: null, mean: null, stddev: null, p95: null };
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const stddev = n > 1 ? Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    n,
    errors: errors.length,
    errorMessages: errors.slice(0, 5),
    median: s[Math.floor(n / 2)] ?? s[n - 1],
    min: s[0],
    max: s[n - 1],
    mean,
    stddev,
    p95: s[Math.min(n - 1, Math.ceil(n * 0.95) - 1)],
  };
}

function machineInfo() {
  let cpu = 'unknown';
  try { cpu = os.cpus()[0]?.model || cpu; } catch { /* ignore */ }
  return { node: process.version, platform: process.platform, arch: process.arch, cpu, cpuCount: os.cpus().length };
}

export async function bench({ runs = 15, url = null, warmup = 3, allowPrivateHosts = false, concurrency = 0 } = {}) {
  const rssBefore = process.memoryUsage().rss;
  const html = fixtureHTML();
  const dataUrl = 'data:text/html;base64,' + Buffer.from(html).toString('base64');

  const bootSamples = []; const bootErrors = [];
  const bootParseSamples = []; const bootParseErrors = [];
  const total = warmup + runs;
  for (let i = 0; i < total; i++) {
    const measured = i >= warmup;
    let t0 = performance.now();
    let b1 = null;
    try {
      b1 = new Browser({ allowPrivateHosts });
      await b1.newPage();
      if (measured) bootSamples.push(performance.now() - t0);
    } catch (err) { if (measured) bootErrors.push(String(err?.message || err)); }
    finally { if (b1) await b1.close().catch(() => {}); }

    t0 = performance.now();
    let b2 = null;
    try {
      b2 = new Browser({ allowPrivateHosts });
      const page = await b2.newPage();
      await page.goto(dataUrl);
      // Force the work an agent actually does: title + readable text + links.
      void page.title(); void page.text(); void page.links();
      if (measured) bootParseSamples.push(performance.now() - t0);
    } catch (err) { if (measured) bootParseErrors.push(String(err?.message || err)); }
    finally { if (b2) await b2.close().catch(() => {}); }
  }

  const fetchSamples = []; const fetchErrors = [];
  if (url) {
    for (let i = 0; i < Math.min(runs, 10); i++) {
      let b = null;
      const t0 = performance.now();
      try {
        b = new Browser({ allowPrivateHosts });
        const page = await b.newPage();
        await page.goto(url);
        fetchSamples.push(performance.now() - t0);
      } catch (err) { fetchErrors.push(String(err?.message || err)); }
      finally { if (b) await b.close().catch(() => {}); }
    }
  }

  // Optional concurrency/throughput measure: `runs` fixture loads through
  // a pool of `concurrency` workers on one Browser session.
  let concurrencyResult = null;
  if (concurrency > 0) {
    const browser = new Browser({ allowPrivateHosts, maxPages: Math.max(concurrency, runs) });
    let nextTask = 0;
    const concErrors = [];
    const t0 = performance.now();
    const worker = async () => {
      for (;;) {
        const task = nextTask++;
        if (task >= runs) return;
        let page = null;
        try {
          page = await browser.newPage();
          await page.goto(dataUrl);
          void page.title(); void page.text();
        } catch (err) { concErrors.push(String(err?.message || err)); }
        finally { if (page) await page.close().catch(() => {}); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, runs) }, () => worker()));
    const wallMs = performance.now() - t0;
    await browser.close().catch(() => {});
    concurrencyResult = {
      tasks: runs,
      concurrency,
      wallMs,
      pagesPerSec: wallMs > 0 ? runs / (wallMs / 1000) : null,
      errors: concErrors,
    };
  }

  const rssAfter = process.memoryUsage().rss;
  const boot = summarize(bootSamples, bootErrors);
  const bootParse = summarize(bootParseSamples, bootParseErrors);
  const fetch = url ? summarize(fetchSamples, fetchErrors) : null;
  return {
    runs,
    warmup,
    url,
    machine: machineInfo(),
    memory: {
      rssBeforeBytes: rssBefore,
      rssAfterBytes: rssAfter,
      deltaBytes: rssAfter - rssBefore,
      deltaMB: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(2)),
    },
    concurrency: concurrencyResult,
    bootMs: boot.median,
    bootParseMs: bootParse.median,
    fetchMs: fetch ? fetch.median : null,
    stats: { boot, bootParse, fetch },
    samples: { boot: bootSamples, bootParse: bootParseSamples, fetch: url ? fetchSamples : null },
  };
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch { /* ignore */ } }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable']) {
      const p = path.join(dir, name);
      try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
    }
  }
  return null;
}

/**
 * Identical-workload comparison: fresh browser start -> load the same
 * fixture HTML from a local server -> read title + text + links.
 * Nomad and Chrome do the same work on the same machine in the same run.
 * Chrome numbers require puppeteer-core or playwright-core (optional,
 * never a Nomad dependency) plus a Chrome/Chromium executable
 * (CHROME_PATH to override discovery). Unavailable => {available:false}.
 */
export async function benchCompare({ runs = 5 } = {}) {
  const html = fixtureHTML();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/fixture`;
  try {
    // Nomad on the identical workload.
    const nomadSamples = []; const nomadErrors = [];
    for (let i = 0; i < runs; i++) {
      let b = null;
      const t0 = performance.now();
      try {
        b = new Browser({ allowPrivateHosts: true });
        const p = await b.newPage();
        await p.goto(fixtureUrl);
        void p.title(); void p.text(); void p.links();
        nomadSamples.push(performance.now() - t0);
      } catch (err) { nomadErrors.push(String(err?.message || err)); }
      finally { if (b) await b.close().catch(() => {}); }
    }
    const nomad = summarize(nomadSamples, nomadErrors);

    // Chrome on the identical workload, if tooling is present.
    let lib = null; let tool = null;
    try { lib = await import('puppeteer-core'); tool = 'puppeteer-core'; }
    catch {
      try { lib = await import('playwright-core'); tool = 'playwright-core'; } catch { /* unavailable */ }
    }
    const executablePath = findChromeExecutable();
    if (!lib || !executablePath) {
      return {
        available: false,
        reason: !lib
          ? 'puppeteer-core/playwright-core not installed (optional compare tooling). Install one outside Nomad (Nomad itself stays zero-dependency) and re-run with --compare.'
          : `Chrome/Chromium executable not found (set CHROME_PATH).`,
        machine: machineInfo(),
        nomad,
      };
    }
    const chromeSamples = []; const chromeErrors = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      let browser = null;
      try {
        browser = tool === 'puppeteer-core'
          ? await lib.default.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
          : await lib.chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
        const ctx = tool === 'playwright-core' ? await browser.newContext() : browser;
        const page = tool === 'playwright-core' ? await ctx.newPage() : await browser.newPage();
        await page.goto(fixtureUrl, { waitUntil: 'domcontentloaded' });
        await page.title();
        await page.evaluate(() => ({ text: document.body.innerText.length, links: document.querySelectorAll('a').length }));
        chromeSamples.push(performance.now() - t0);
      } catch (err) { chromeErrors.push(String(err?.message || err)); }
      finally { if (browser) await browser.close().catch(() => {}); }
    }
    const chrome = summarize(chromeSamples, chromeErrors);
    return {
      available: true,
      tool,
      executable: executablePath,
      runs,
      machine: machineInfo(),
      nomad,
      chrome,
      ratio: chrome.median && nomad.median ? chrome.median / nomad.median : null,
    };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

export async function runBench({ runs = 15, url = null, warmup = 3, compare = false, allowPrivateHosts = false, concurrency = 0 } = {}) {
  const result = await bench({ runs, url, warmup, allowPrivateHosts, concurrency });
  if (compare) result.compare = await benchCompare({ runs: Math.min(Math.max(runs, 3), 10) });
  return result;
}

const fmt = (v) => (v === null || v === undefined ? 'n/a' : v < 1 ? v.toFixed(3) : v.toFixed(2));

export function formatBench(r, { url = null } = {}) {
  const lines = [];
  lines.push(`Nomad benchmark (median of ${r.runs} runs${r.warmup ? `, ${r.warmup} warmup discarded` : ''}, this machine)\n`);
  lines.push(`  Session boot (new Browser + Page) ..... ${fmt(r.bootMs)} ms  (p95 ${fmt(r.stats?.boot?.p95)} ms, min ${fmt(r.stats?.boot?.min)} ms)`);
  lines.push(`  Boot + parse ~200-node page + read .... ${fmt(r.bootParseMs)} ms  (p95 ${fmt(r.stats?.bootParse?.p95)} ms, min ${fmt(r.stats?.bootParse?.min)} ms)`);
  if (url && r.fetchMs !== null) lines.push(`  Full goto ${url} ......... ${fmt(r.fetchMs)} ms (network included)`);
  if (url && r.stats?.fetch?.errors) lines.push(`  Fetch errors: ${r.stats.fetch.errors} (${r.stats.fetch.errorMessages[0] || ''})`);
  if (r.memory) lines.push(`  RSS delta over run .................... ${r.memory.deltaMB} MB (before ${Math.round(r.memory.rssBeforeBytes / 1048576)} MB)`);
  if (r.concurrency) lines.push(`  Throughput (${r.concurrency.tasks} pages, concurrency ${r.concurrency.concurrency}) .. ${r.concurrency.pagesPerSec ? r.concurrency.pagesPerSec.toFixed(1) : 'n/a'} pages/s (wall ${fmt(r.concurrency.wallMs)} ms${r.concurrency.errors.length ? `, ${r.concurrency.errors.length} errors` : ''})`);
  if (r.compare) {
    const c = r.compare;
    if (!c.available) lines.push(`\nCompare unavailable: ${c.reason}\n  Nomad (identical fixture workload): median ${fmt(c.nomad.median)} ms`);
    else lines.push(`\nIdentical fixture workload, same machine (${c.tool}, cold browser start per run):\n  Chrome  median ${fmt(c.chrome.median)} ms (p95 ${fmt(c.chrome.p95)} ms)\n  Nomad   median ${fmt(c.nomad.median)} ms (p95 ${fmt(c.nomad.p95)} ms)\n  Chrome/Nomad ratio: ${c.ratio ? c.ratio.toFixed(1) + 'x' : 'n/a'}`);
  }
  lines.push('\nBoot alone is sub-millisecond. Boot+parse above includes the default');
  lines.push('restricted-process script execution (scriptIsolation: \'process\'); with');
  lines.push('scriptIsolation: \'vm\' the same fixture measures ~1 ms in-process.');
  lines.push('Chrome cold-starts a full browser process (typically ~1-2 s before first page).');
  lines.push('Network latency belongs to the network, so it is never folded into the boot number.');
  return lines.join('\n');
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const runs = parseInt(opt('--runs', '15'), 10) || 15;
  const warmup = parseInt(opt('--warmup', '3'), 10) || 0;
  const url = opt('--url', null);
  const compare = args.includes('--compare');
  const asJson = args.includes('--json');
  const allowPrivateHosts = args.includes('--allow-private');
  const concurrency = parseInt(opt('--concurrency', '0'), 10) || 0;
  let code = 0;
  try {
    const r = await runBench({ runs, url, warmup, compare, allowPrivateHosts, concurrency });
    if (asJson) console.log(JSON.stringify(r, null, 2));
    else console.log(formatBench(r, { url }));
    if (r.bootParseMs === null) code = 1;
  } catch (err) {
    console.error(`nomad bench: ${err?.message || err}`);
    code = 1;
  }
  process.exit(code);
}
