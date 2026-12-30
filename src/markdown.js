// Nomad output layer — agents want answers, not a pile of divs.
// HTML in, markdown / text / links out. Content-first: <main>/<article> win,
// chrome (nav, header, footer, ads, forms) is stripped.

import { extractText, querySelectorAllFrom } from './dom.js';

const CHROME_TAGS = new Set(['nav', 'header', 'footer', 'aside', 'form', 'noscript', 'script', 'style', 'button', 'select', 'iframe', 'svg']);

// Hidden content must not leak into extracted research text: `hidden`,
// inline display:none / visibility:hidden, aria-hidden, <input type=hidden>.
export function isHiddenNode(node) {
  if (!node || node.nodeType !== 1) return false;
  if (typeof node.hasAttribute === 'function' && node.hasAttribute('hidden')) return true;
  if (node.tag === 'input' && (node.getAttribute?.('type') || '').toLowerCase() === 'hidden') return true;
  if (node.getAttribute?.('aria-hidden') === 'true') return true;
  const style = (node.getAttribute?.('style') || '').toLowerCase().replace(/\s+/g, '');
  if (style.includes('display:none') || style.includes('visibility:hidden')) return true;
  return false;
}

export function contentRoot(doc) {
  const main = doc.querySelector('main') || doc.querySelector('article') || doc.querySelector('[role="main"]');
  if (main) return main;
  return doc.body || doc.documentElement || doc;
}

export function extractLinks(doc, baseUrl = '') {
  const links = [];
  const seen = new Set();
  for (const a of querySelectorAllFrom(doc, 'a[href]')) {
    const raw = a.getAttribute('href') || '';
    let href = raw;
    try { href = new URL(raw, baseUrl).href; } catch { /* keep raw */ }
    if (href.startsWith('javascript:') || href.startsWith('#')) continue;
    const text = a.textContent.replace(/\s+/g, ' ').trim();
    const key = `${href}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text, href });
  }
  return links;
}

export function extractAssets(doc, baseUrl = '') {
  const assets = [];
  const resolve = (u) => { try { return new URL(u, baseUrl).href; } catch { return u; } };
  for (const img of querySelectorAllFrom(doc, 'img[src]')) {
    assets.push({ type: 'image', src: resolve(img.getAttribute('src')), alt: img.getAttribute('alt') || '' });
  }
  for (const s of querySelectorAllFrom(doc, 'script[src]')) {
    assets.push({ type: 'script', src: resolve(s.getAttribute('src')) });
  }
  for (const l of querySelectorAllFrom(doc, 'link[href]')) {
    assets.push({ type: 'link', rel: l.getAttribute('rel') || '', href: resolve(l.getAttribute('href')) });
  }
  return assets;
}

function inline(node, baseUrl) {
  if (node.nodeType === 3) return node._text.replace(/\s+/g, ' ');
  if (node.nodeType !== 1) return node.childNodes ? node.childNodes.map((c) => inline(c, baseUrl)).join('') : '';
  if (CHROME_TAGS.has(node.tag) || isHiddenNode(node)) return '';
  switch (node.tag) {
    case 'br': return ' ';
    case 'strong': case 'b': return `**${kids(node, baseUrl).trim()}**`;
    case 'em': case 'i': return `*${kids(node, baseUrl).trim()}*`;
    case 'code': return node.parentNode && node.parentNode.tag === 'pre' ? kids(node, baseUrl) : `\`${kids(node, baseUrl).trim()}\``;
    case 'a': {
      const text = kids(node, baseUrl).trim();
      const href = node.getAttribute('href') || '';
      if (!href || href.startsWith('#')) return text;
      let abs = href;
      try { abs = new URL(href, baseUrl).href; } catch { /* keep */ }
      return text ? `[${text}](${abs})` : '';
    }
    case 'img': {
      const src = node.getAttribute('src') || '';
      if (!src) return '';
      let abs = src;
      try { abs = new URL(src, baseUrl).href; } catch { /* keep */ }
      return `![${node.getAttribute('alt') || ''}](${abs})`;
    }
    default: return kids(node, baseUrl);
  }
}
function kids(node, baseUrl) { return (node.childNodes || []).map((c) => inline(c, baseUrl)).join(''); }

function block(node, baseUrl, out) {
  if (node.nodeType === 3) {
    const t = node._text.replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
    return;
  }
  if (node.nodeType !== 1) { for (const c of node.childNodes || []) block(c, baseUrl, out); return; }
  if (CHROME_TAGS.has(node.tag) || isHiddenNode(node)) return;

  const heading = /^h([1-6])$/.exec(node.tag);
  if (heading) { const t = inlineText(node, baseUrl); if (t) out.push(`${'#'.repeat(Number(heading[1]))} ${t}`); return; }
  if (node.tag === 'p') { const t = inlineText(node, baseUrl); if (t) out.push(t); return; }
  if (node.tag === 'pre') {
    const t = node.textContent.replace(/\n+$/, '');
    const lang = (node.querySelector('code')?.getAttribute('class') || '').replace(/^language-/, '');
    out.push('```' + lang + '\n' + t + '\n```');
    return;
  }
  if (node.tag === 'blockquote') {
    const inner = [];
    for (const c of node.childNodes) block(c, baseUrl, inner);
    const text = inner.join('\n\n') || inlineText(node, baseUrl);
    if (text) out.push(text.split('\n').map((l) => `> ${l}`).join('\n'));
    return;
  }
  if (node.tag === 'hr') { out.push('---'); return; }
  if (node.tag === 'ul' || node.tag === 'ol') {
    const items = node.children.filter((c) => c.tag === 'li');
    const lines = [];
    items.forEach((li, idx) => {
      const nested = li.children.find((c) => c.tag === 'ul' || c.tag === 'ol');
      const ownTextNode = { childNodes: li.childNodes.filter((c) => c !== nested) };
      const t = ownTextNode.childNodes.map((c) => inline(c, baseUrl)).join('').replace(/\s+/g, ' ').trim();
      const marker = node.tag === 'ol' ? `${idx + 1}.` : '-';
      if (t) lines.push(`${marker} ${t}`);
      if (nested) {
        const nestedOut = [];
        block(nested, baseUrl, nestedOut);
        for (const l of nestedOut) lines.push(...l.split('\n').map((x) => '  ' + x));
      }
    });
    if (lines.length) out.push(lines.join('\n'));
    return;
  }
  if (node.tag === 'table') {
    const rows = querySelectorAllFrom(node, 'tr');
    const rowCells = rows.map((tr) => tr.children.filter((c) => c.tag === 'td' || c.tag === 'th'));
    const headerIdx = rowCells.findIndex((cells) => cells.some((c) => c.tag === 'th'));
    const lines = [];
    const renderRow = (cells) => `| ${cells.map((c) => inlineText(c, baseUrl).replace(/\|/g, '\\|')).join(' | ')} |`;
    if (headerIdx >= 0) {
      lines.push(renderRow(rowCells[headerIdx]));
      lines.push(`| ${rowCells[headerIdx].map(() => '---').join(' | ')} |`);
      rowCells.forEach((cells, i) => { if (i !== headerIdx && cells.length) lines.push(renderRow(cells)); });
    } else {
      // No <th> anywhere: do not invent a header row.
      for (const cells of rowCells) if (cells.length) lines.push(renderRow(cells));
    }
    if (lines.length) out.push(lines.join('\n'));
    return;
  }
  if (node.tag === 'figure') {
    const cap = node.querySelector('figcaption');
    for (const c of node.childNodes) if (c.tag !== 'figcaption') block(c, baseUrl, out);
    if (cap) { const t = inlineText(cap, baseUrl); if (t) out.push(`*${t}*`); }
    return;
  }
  // Generic container: inline runs become paragraphs, block children recurse.
  let buf = '';
  const flushBuf = () => { const t = buf.replace(/[ \t]+/g, ' ').trim(); if (t) out.push(t); buf = ''; };
  for (const c of node.childNodes) {
    if (c.nodeType === 1 && /^(p|div|section|article|main|ul|ol|table|blockquote|pre|h[1-6]|figure|hr|header|footer|nav)$/.test(c.tag)) {
      flushBuf();
      block(c, baseUrl, out);
    } else {
      buf += inline(c, baseUrl);
    }
  }
  flushBuf();
}

function inlineText(node, baseUrl) {
  return (node.childNodes || []).map((c) => inline(c, baseUrl)).join('').replace(/[ \t]+/g, ' ').trim();
}

export function htmlToMarkdown(doc, baseUrl = '') {
  const root = contentRoot(doc);
  const out = [];
  block(root, baseUrl, out);
  // Title as H1 when the page has no heading and a title exists
  const title = doc.title;
  let md = out.join('\n\n').trim();
  if (title && !/^#\s/m.test(md)) md = `# ${title}\n\n${md}`;
  return md.replace(/\n{3,}/g, '\n\n').trim();
}

export function htmlToText(doc) {
  return extractText(contentRoot(doc));
}

function jsonLdEntries(doc) {
  const entries = [];
  let scripts = [];
  try { scripts = querySelectorAllFrom(doc, 'script[type="application/ld+json"]'); } catch { return entries; }
  for (const s of scripts) {
    try {
      const parsed = JSON.parse(s.textContent || '');
      const push = (v) => { if (v && typeof v === 'object') entries.push(v); };
      if (Array.isArray(parsed)) parsed.forEach(push);
      else { push(parsed); if (Array.isArray(parsed?.['@graph'])) parsed['@graph'].forEach(push); }
    } catch { /* malformed JSON-LD is ignored, never fatal */ }
  }
  return entries;
}

/**
 * Research metadata for a document: title, description, canonical URL,
 * headings outline, publication/modification dates, author, language and
 * word count — all derived strictly from what the page actually contains
 * (meta tags, <time>, JSON-LD). Missing values are null, never fabricated.
 */
export function extractMetadata(doc, baseUrl = '') {
  const metaName = (name) => {
    try { return doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') || null; } catch { return null; }
  };
  const metaProp = (prop) => {
    try { return doc.querySelector(`meta[property="${prop}"]`)?.getAttribute('content') || null; } catch { return null; }
  };
  const ld = jsonLdEntries(doc);
  const ldField = (keys) => {
    for (const e of ld) for (const k of keys) if (typeof e[k] === 'string' && e[k]) return e[k];
    return null;
  };
  let canonical = null;
  try {
    const raw = doc.querySelector('link[rel="canonical"]')?.getAttribute('href');
    if (raw) canonical = new URL(raw, baseUrl).href;
  } catch { canonical = null; }
  let timeDatetime = null;
  try { timeDatetime = doc.querySelector('time[datetime]')?.getAttribute('datetime') || null; } catch { /* ignore */ }
  let author = metaName('author') || metaProp('article:author');
  if (!author) {
    for (const e of ld) {
      const a = e.author;
      if (typeof a === 'string' && a) { author = a; break; }
      if (a && typeof a === 'object' && typeof a.name === 'string') { author = a.name; break; }
    }
  }
  const headings = [];
  try {
    for (const h of querySelectorAllFrom(contentRoot(doc), 'h1,h2,h3,h4,h5,h6')) {
      const text = h.textContent.replace(/\s+/g, ' ').trim();
      if (text) headings.push({ level: Number(h.tag[1]), text });
    }
  } catch { /* headings are best-effort */ }
  let wordCount = 0;
  try {
    const words = extractText(contentRoot(doc)).split(/\s+/).filter(Boolean);
    wordCount = words.length;
  } catch { /* ignore */ }
  return {
    title: doc.title || null,
    description: metaName('description') || metaProp('og:description'),
    canonical,
    language: doc.documentElement?.getAttribute?.('lang') || null,
    publishedDate: metaProp('article:published_time') || metaName('date') || metaName('publishdate') || timeDatetime || ldField(['datePublished']),
    modifiedDate: metaProp('article:modified_time') || metaName('last-modified') || ldField(['dateModified']),
    author,
    headings,
    wordCount,
  };
}
