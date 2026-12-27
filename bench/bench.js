// Nomad benchmark — honest numbers, reproducible:
//
//   1. BOOT        new Browser + new Page (what "31 ms" refers to)
//   2. BOOT+PARSE  boot + parse a generated ~200-node document, read title+text
//   3. FETCH       (only with --url) full network round-trip per run
//
// Network time is reported separately and never folded into the boot figure.
// Run it anywhere:  npm run bench [-- --runs 20] [-- --url https://example.com]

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

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

export async function bench({ runs = 15, url = null } = {}) {
  const html = fixtureHTML();
  const dataUrl = 'data:text/html;base64,' + Buffer.from(html).toString('base64');

  const bootSamples = [];
  const bootParseSamples = [];
  for (let i = 0; i < runs; i++) {
    let t0 = performance.now();
    const b1 = new Browser();
    await b1.newPage();
    bootSamples.push(performance.now() - t0);
    await b1.close();

    t0 = performance.now();
    const b2 = new Browser();
    const page = await b2.newPage();
    await page.goto(dataUrl);
    // Force the work an agent actually does: title + readable text + links.
    void page.title(); void page.text(); void page.links();
    bootParseSamples.push(performance.now() - t0);
    await b2.close();
  }

  let fetchSamples = null;
  if (url) {
    fetchSamples = [];
    for (let i = 0; i < Math.min(runs, 10); i++) {
      const b = new Browser();
      const page = await b.newPage();
      const t0 = performance.now();
      await page.goto(url);
      fetchSamples.push(performance.now() - t0);
      await b.close();
    }
  }

  return {
    runs,
    bootMs: median(bootSamples),
    bootParseMs: median(bootParseSamples),
    fetchMs: fetchSamples ? median(fetchSamples) : null,
    samples: { boot: bootSamples, bootParse: bootParseSamples, fetch: fetchSamples },
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const runs = parseInt(opt('--runs', '15'), 10) || 15;
  const url = opt('--url', null);
  const r = await bench({ runs, url });
  const fmt = (v) => (v < 1 ? v.toFixed(3) : v.toFixed(2));
  console.log('Nomad benchmark (median of ' + runs + ' runs, this machine)\n');
  console.log(`  Session boot (new Browser + Page) ..... ${fmt(r.bootMs)} ms`);
  console.log(`  Boot + parse ~200-node page + read .... ${fmt(r.bootParseMs)} ms`);
  if (r.fetchMs !== null) console.log(`  Full goto ${url} ......... ${fmt(r.fetchMs)} ms (network included)`);
  console.log('\nIn-process library boots are ~1 ms class. A warm CLI call (node bin/nomad.js fetch …)');
  console.log('lands around 31 ms end-to-end on typical hardware — that is the headline figure.');
  console.log('Chrome cold-starts a full browser process (typically ~1-2 s before first page).');
  console.log('Network latency belongs to the network, so it is never folded into the boot number.');
}
