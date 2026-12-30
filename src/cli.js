// Nomad CLI — fetch, serve, mcp, bench. Built for scripts and agents:
// data on stdout, timing on stderr, exit codes that mean something.

import { writeFile } from 'node:fs/promises';
import { Browser, NOMAD_VERSION } from './browser.js';
import { createCdpServer } from './cdp.js';
import { startMcpStdio, startMcpHttp } from './mcp.js';
import { runBench, formatBench } from '../bench/bench.js';
import { searchWeb } from './search.js';

const HELP = `nomad ${NOMAD_VERSION} — headless browser for AI agents. No UI. Just internet.

Usage:
  nomad fetch <url> [options]     Load a URL and print it (html|text|markdown|links)
  nomad search <query> [options]  Web search via DuckDuckGo HTML
  nomad serve [options]           CDP + HTTP API server (Playwright/Puppeteer)
  nomad mcp [options]             MCP server for AI agents (stdio or HTTP)
  nomad bench [options]           Measure boot / parse / fetch speed
  nomad --version                 Print version

search options:
  --max-results <n>   Max results (default 10)
  --json               Print machine-readable JSON

fetch options:
  --dump <format>      html | text | markdown | links | metadata   (default html)
  --selector <css>     Only output the first match
  --eval <js>          Evaluate JS in the page, print result as JSON
  --no-js              Do not run page scripts
  --wait <seconds>     Extra settle time after load
  --timeout <seconds>  Navigation timeout (default 30)
  --user-agent <ua>    Override the User-Agent
  --proxy <url>        Accepted for compatibility; see docs (proxy pools are a cloud concern)
  --allow-private      Allow loopback/private hosts (local dev only; SSRF guard off)
  --allow-file         Allow explicit file:// URLs (denied by default)
  --vm-scripts         Run page JS in-process (vm) instead of the default
                       restricted child process (faster, weaker boundary)
  -o, --output <file>  Write to file instead of stdout
  -q, --quiet          Suppress the timing line on stderr

serve options:
  --port <n>           CDP/API port (default 9222)
  --host <host>        Bind host (default 127.0.0.1)
  --allow-private      Allow loopback/private targets (local dev only)

mcp options:
  --http               Serve MCP over HTTP instead of stdio
  --port <n>           HTTP port (default 3000)
  --allow-private      Allow loopback/private targets (local dev only)

bench options:
  --runs <n>           Runs per measure (default 15)
  --warmup <n>         Warmup runs discarded before measuring (default 3)
  --url <url>          Also time full network fetches of this URL
  --compare            Also run the identical fixture workload in Chrome
                       (needs puppeteer-core/playwright-core + CHROME_PATH)
  --json               Print machine-readable results
  --concurrency <n>    Also measure throughput with n parallel workers
  --allow-private      Allow loopback/private --url targets
`;

function optValue(args, names, dflt) {
  for (const name of names) {
    const i = args.indexOf(name);
    if (i >= 0) return args[i + 1];
  }
  return dflt;
}
function hasFlag(args, names) { return names.some((n) => args.includes(n)); }

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP);
    return 0;
  }
  if (command === '--version' || command === 'version') {
    console.log(NOMAD_VERSION);
    return 0;
  }

  if (command === 'fetch') {
    const url = rest.find((a) => !a.startsWith('-') && !/^\d+$/.test(a) && ['html', 'text', 'markdown', 'links'].includes(a) === false);
    const target = rest.find((a) => /^https?:\/\//.test(a) || a.startsWith('file://') || a.startsWith('data:')) || url;
    if (!target) { console.error('nomad fetch: missing <url>\n'); console.error(HELP); return 2; }

    const dump = optValue(rest, ['--dump'], 'html');
    const selector = optValue(rest, ['--selector'], null);
    const evalExpr = optValue(rest, ['--eval', '-e'], null);
    const waitSec = parseFloat(optValue(rest, ['--wait'], '0')) || 0;
    const timeoutSec = parseFloat(optValue(rest, ['--timeout'], '30')) || 30;
    const ua = optValue(rest, ['--user-agent'], undefined);
    const output = optValue(rest, ['-o', '--output'], null);
    const quiet = hasFlag(rest, ['-q', '--quiet']);
    const jsEnabled = !hasFlag(rest, ['--no-js']);
    const proxy = optValue(rest, ['--proxy'], null);
    if (proxy) console.error(`nomad: warning — --proxy is accepted but not applied by this build (use a proxy-aware transport in front of Nomad, or Nomad Cloud). Proxy ignored: ${proxy}`);

    const browser = new Browser({ userAgent: ua, js: jsEnabled, timeoutMs: timeoutSec * 1000, allowPrivateHosts: hasFlag(rest, ['--allow-private']), allowFileAccess: hasFlag(rest, ['--allow-file']), scriptIsolation: hasFlag(rest, ['--vm-scripts']) ? 'vm' : 'process' });
    try {
      const bootStart = performance.now();
      const page = await browser.newPage();
      await page.goto(target);
      if (waitSec > 0) await page.wait(waitSec * 1000);
      const bootMs = performance.now() - bootStart;
      const t = page.timing();

      let out;
      if (evalExpr !== null) {
        const value = await page.evaluate(evalExpr);
        out = JSON.stringify(value ?? null);
      } else if (selector) {
        const el = page.$(selector);
        if (!el) { console.error(`nomad fetch: no element matches selector: ${selector}`); return 1; }
        out = dump === 'html' ? el.outerHTML : dump === 'text' ? el.textContent.trim() : el.textContent.trim();
      } else {
        out = dump === 'text' ? page.text()
          : dump === 'markdown' ? page.markdown()
          : dump === 'links' ? JSON.stringify(page.links(), null, 2)
          : dump === 'metadata' ? JSON.stringify(page.metadata(), null, 2)
          : page.content();
      }

      if (!quiet) {
        console.error(`nomad: ${page.status() || page.timing().blocked ? page.status() : ''} ${page.url()} — "${page.title()}" · ${Math.round(t.totalMs)}ms total (fetch ${Math.round(t.fetchMs)}ms · parse ${Math.round(t.parseMs)}ms · scripts ${Math.round(t.scriptsMs)}ms) · boot ${Math.round(bootMs)}ms`);
      }
      if (output) await writeFile(output, out + '\n', 'utf8');
      else console.log(out);
      return page.status() >= 400 ? 1 : 0;
    } catch (err) {
      console.error(`nomad fetch: ${err?.message || err}`);
      return 1;
    } finally {
      await browser.close();
    }
  }

  if (command === 'search') {
    const query = rest.find((a) => !a.startsWith('-'));
    if (!query) { console.error('nomad search: missing <query>\n'); console.error(HELP); return 2; }
    const maxResults = parseInt(optValue(rest, ['--max-results'], '10'), 10) || 10;
    const asJson = hasFlag(rest, ['--json']);
    try {
      const r = await searchWeb(query, { maxResults });
      if (asJson) console.log(JSON.stringify(r, null, 2));
      else {
        for (const x of r.results) console.log(`- ${x.title}\n  ${x.url}\n  ${x.snippet}`);
      }
      return 0;
    } catch (err) {
      console.error(`nomad search: ${err?.message || err}`);
      return 1;
    }
  }

  if (command === 'serve') {
    const port = parseInt(optValue(rest, ['--port', '-p'], '9222'), 10) || 9222;
    const host = optValue(rest, ['--host'], '127.0.0.1');
    const cdp = createCdpServer({ port, host, browserOptions: { allowPrivateHosts: hasFlag(rest, ['--allow-private']), scriptIsolation: hasFlag(rest, ['--process-scripts']) ? 'process' : 'vm' } });
    const info = await cdp.listen(port, host);
    console.log(`nomad ${NOMAD_VERSION} listening on ${info.url} (booted in ${Math.round(info.bootMs)}ms)`);
    console.log(`  CDP discovery:  ${info.url}/json/version`);
    console.log(`  HTTP API:       POST ${info.url}/api/fetch  { "url": "https://example.com", "format": "markdown" }`);
    console.log('  Playwright:     chromium.connectOverCDP("' + info.url + '")');
    const shutdown = async () => { await cdp.close(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return new Promise(() => {}); // run until killed
  }

  if (command === 'mcp') {
    const useHttp = hasFlag(rest, ['--http']);
    if (useHttp) {
      const port = parseInt(optValue(rest, ['--port'], '3000'), 10) || 3000;
      const info = await startMcpHttp({ port, browserOptions: { allowPrivateHosts: hasFlag(rest, ['--allow-private']), scriptIsolation: hasFlag(rest, ['--vm-scripts']) ? 'vm' : 'process' } });
      console.log(`nomad mcp listening on ${info.url}`);
      const shutdown = async () => { info.server.close(() => process.exit(0)); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return new Promise(() => {});
    }
    if (hasFlag(rest, ['--help', '-h'])) { console.log(HELP); return 0; }
    startMcpStdio({ allowPrivateHosts: hasFlag(rest, ['--allow-private']), scriptIsolation: hasFlag(rest, ['--vm-scripts']) ? 'vm' : 'process' });
    return new Promise(() => {});
  }

  if (command === 'bench') {
    const runs = parseInt(optValue(rest, ['--runs'], '15'), 10) || 15;
    const warmup = parseInt(optValue(rest, ['--warmup'], '3'), 10) || 0;
    const url = optValue(rest, ['--url'], null);
    const compare = hasFlag(rest, ['--compare']);
    const asJson = hasFlag(rest, ['--json']);
    const allowPrivateHosts = hasFlag(rest, ['--allow-private']);
    const concurrency = parseInt(optValue(rest, ['--concurrency'], '0'), 10) || 0;
    try {
      const r = await runBench({ runs, url, warmup, compare, allowPrivateHosts, concurrency });
      if (asJson) console.log(JSON.stringify(r, null, 2));
      else console.log(formatBench(r, { url }));
      return r.bootParseMs === null ? 1 : 0;
    } catch (err) {
      console.error(`nomad bench: ${err?.message || err}`);
      return 1;
    }
  }

  console.error(`nomad: unknown command "${command}"\n`);
  console.error(HELP);
  return 2;
}
