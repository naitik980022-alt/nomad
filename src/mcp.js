// Nomad MCP server — browser tools for MCP-capable agents (Claude, Cursor…).
// Stdio by default; --http for remote/shared use. Agents get a live page:
// navigate once, then read, click, fill and evaluate against it.

import http from 'node:http';
import { Browser, NOMAD_VERSION } from './browser.js';

export const MCP_TOOLS = [
  {
    name: 'browser_navigate',
    description: 'Navigate the live Nomad page to a URL. Private/loopback hosts and file:// are blocked by default (SSRF/file guards).',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'browser_snapshot',
    description: 'Current page as text (content-first: nav/footer/trackers stripped). Format: text, markdown or html.',
    inputSchema: { type: 'object', properties: { format: { type: 'string', enum: ['text', 'markdown', 'html'] } } },
  },
  {
    name: 'browser_markdown',
    description: 'Current page converted to clean markdown.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_links',
    description: 'All links on the current page as [{text, href}].',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_metadata',
    description: 'Research metadata of the live page (title, canonical URL, headings, publication dates, author, language) plus provenance (final URL after redirects, status, fetch time). Null means absent from the page — never inferred.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_evaluate',
    description: 'Evaluate a JavaScript expression in the page and return the result.',
    inputSchema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
  },
  {
    name: 'browser_click',
    description: 'Click the first element matching a CSS selector.',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' } }, required: ['selector'] },
  },
  {
    name: 'browser_fill',
    description: 'Set the value of an input/textarea matching a CSS selector.',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, text: { type: 'string' } }, required: ['selector', 'text'] },
  },
  {
    name: 'browser_fetch',
    description: 'One-shot fetch of a URL as html, text, markdown or links — without disturbing the live page. Private/loopback hosts and file:// are blocked by default.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, format: { type: 'string', enum: ['html', 'text', 'markdown', 'links'] }, selector: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'browser_close',
    description: 'Close the live page and browser session.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const truncate = (s, max = 30000) => (s.length > max ? s.slice(0, max) + '\n…[truncated]' : s);

export function createMcpHandler(browserOptions = {}) {
  const browser = new Browser(browserOptions);
  let page = null;
  async function ensurePage(url) {
    if (!page || page._closed) page = await browser.newPage();
    if (url) await page.goto(url);
    return page;
  }
  const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

  async function callTool(name, args = {}) {
    try {
      switch (name) {
        case 'browser_navigate': {
          const p = await ensurePage(args.url);
          const t = p.timing();
          return textResult(`Navigated to ${p.url()}\nTitle: ${p.title()}\nStatus: ${p.status()} · total ${Math.round(t.totalMs)}ms (fetch ${Math.round(t.fetchMs)}ms, parse ${Math.round(t.parseMs)}ms, scripts ${Math.round(t.scriptsMs)}ms)`);
        }
        case 'browser_snapshot': {
          const p = await ensurePage();
          const fmt = args.format || 'text';
          const out = fmt === 'html' ? p.content() : fmt === 'markdown' ? p.markdown() : p.text();
          return textResult(truncate(out));
        }
        case 'browser_markdown': {
          const p = await ensurePage();
          return textResult(truncate(p.markdown()));
        }
        case 'browser_links': {
          const p = await ensurePage();
          return textResult(JSON.stringify(p.links(), null, 2));
        }
        case 'browser_metadata': {
          const p = await ensurePage();
          return textResult(JSON.stringify(p.metadata(), null, 2));
        }
        case 'browser_evaluate': {
          const p = await ensurePage();
          const value = await p.evaluate(args.expression);
          return textResult(typeof value === 'string' ? value : JSON.stringify(value ?? null));
        }
        case 'browser_click': {
          const p = await ensurePage();
          await p.click(args.selector);
          return textResult(`Clicked ${args.selector}. Now at ${p.url()} — "${p.title()}"`);
        }
        case 'browser_fill': {
          const p = await ensurePage();
          await p.fill(args.selector, args.text ?? '');
          return textResult(`Filled ${args.selector}.`);
        }
        case 'browser_fetch': {
          const p = await browser.newPage();
          await p.goto(args.url);
          const fmt = args.format || 'markdown';
          let out;
          if (args.selector) {
            const el = p.$(args.selector);
            if (!el) { await p.close(); return textResult(`No element matches selector: ${args.selector}`, true); }
            out = fmt === 'html' ? el.outerHTML : el.textContent.trim();
          } else {
            out = fmt === 'html' ? p.content() : fmt === 'text' ? p.text() : fmt === 'links' ? JSON.stringify(p.links(), null, 2) : p.markdown();
          }
          const meta = `${p.url()} — "${p.title()}" (${p.status()}, ${Math.round(p.timing().totalMs)}ms)`;
          await p.close();
          return textResult(`${meta}\n\n${truncate(String(out))}`);
        }
        case 'browser_close': {
          await browser.close();
          page = null;
          return textResult('Browser session closed.');
        }
        default:
          return textResult(`Unknown tool: ${name}`, true);
      }
    } catch (err) {
      return textResult(String(err?.message || err), true);
    }
  }

  async function handle(msg) {
    if (!msg || msg.id === undefined) return null; // notification
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'nomad', version: NOMAD_VERSION },
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: MCP_TOOLS });
      case 'tools/call': return reply(await callTool(msg.params?.name, msg.params?.arguments || {}));
      default: return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  return { handle, callTool, browser, getPage: () => page, close: () => browser.close() };
}

export function startMcpStdio(browserOptions = {}) {
  const { handle } = createMcpHandler(browserOptions);
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const out = await handle(msg);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }
  });
  return handle;
}

export function startMcpHttp({ port = 3000, host = '127.0.0.1', browserOptions = {} } = {}) {
  const { handle } = createMcpHandler(browserOptions);
  const server = http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/health') return json(200, { ok: true, name: 'nomad-mcp', version: NOMAD_VERSION });
    if (req.method === 'GET' && req.url === '/tools/list') return json(200, { tools: MCP_TOOLS });
    if (req.method !== 'POST') return json(405, { error: 'POST JSON-RPC to this endpoint' });
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', async () => {
      try {
        const out = await handle(JSON.parse(data || '{}'));
        if (!out) { res.writeHead(204); res.end(); return; }
        json(200, out);
      } catch (err) {
        json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err?.message || err) } });
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({ server, port: server.address().port, host: server.address().address, url: `http://${server.address().address}:${server.address().port}` }));
  });
}
