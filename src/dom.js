// Nomad DOM — a small, dependency-free HTML parser + query engine.
// Built for machines: no layout, no paint, just a tree agents can read fast.

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

export function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return body in ENTITIES ? ENTITIES[body] : m;
  });
}

export function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function escapeAttr(s) {
  return escapeText(s).replace(/"/g, '&quot;');
}

export class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeName = '#text';
    this._text = String(text);
    this.parentNode = null;
    this.childNodes = [];
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get data() { return this._text; }
}

function parseFragmentInto(html, root) {
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const appendText = (raw, decode = true) => {
    if (!raw) return;
    const node = new TextNode(decode ? decodeEntities(raw) : raw);
    node.parentNode = top();
    top().childNodes.push(node);
  };

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { appendText(html.slice(i)); break; }
    if (lt > i) appendText(html.slice(i, lt));

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const end = html.indexOf('>', lt);
      if (end === -1) break;
      const name = html.slice(lt + 2, end).trim().split(/\s/)[0].toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === name) { stack.length = s; break; }
      }
      i = end + 1;
      continue;
    }

    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt));
    if (!tagMatch) { appendText('<', false); i = lt + 1; continue; }
    const tag = tagMatch[1].toLowerCase();

    // Attributes
    let j = lt + tagMatch[0].length;
    const attrs = {};
    let selfClosing = false;
    while (j < n) {
      while (j < n && /\s/.test(html[j])) j++;
      if (html[j] === '>') { j++; break; }
      if (html[j] === '/' && html[j + 1] === '>') { selfClosing = true; j += 2; break; }
      const nameMatch = /^[^\s=/>]+/.exec(html.slice(j));
      if (!nameMatch) { j++; continue; }
      const attrName = nameMatch[0].toLowerCase();
      j += nameMatch[0].length;
      while (j < n && /\s/.test(html[j])) j++;
      let attrValue = '';
      if (html[j] === '=') {
        j++;
        while (j < n && /\s/.test(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const endQ = html.indexOf(q, j + 1);
          attrValue = endQ === -1 ? html.slice(j + 1) : html.slice(j + 1, endQ);
          j = endQ === -1 ? n : endQ + 1;
        } else {
          const valMatch = /^[^\s>]*/.exec(html.slice(j));
          attrValue = valMatch[0];
          j += valMatch[0].length;
        }
      }
      attrs[attrName] = decodeEntities(attrValue);
    }

    const el = new ElementNode(tag, attrs);
    el.parentNode = top();
    top().childNodes.push(el);
    i = j;

    if (VOID_TAGS.has(tag) || selfClosing) continue;

    if (RAW_TEXT_TAGS.has(tag)) {
      const closeIdx = html.toLowerCase().indexOf(`</${tag}`, i);
      const rawEnd = closeIdx === -1 ? n : closeIdx;
      const raw = html.slice(i, rawEnd);
      if (raw) {
        const node = new TextNode(tag === 'script' || tag === 'style' ? raw : decodeEntities(raw));
        node.parentNode = el;
        el.childNodes.push(node);
      }
      if (closeIdx === -1) { i = n; continue; }
      const gt = html.indexOf('>', closeIdx);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    stack.push(el);
  }
  return root;
}

// ---------- selector engine (tag, .class, #id, [attr], descendant, >, comma, :first/:last/:nth-child) ----------

function splitTopLevel(s, delimiter) {
  const parts = [];
  let depth = 0, quote = null, cur = '';
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (ch === delimiter && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseGroup(group) {
  // Returns [{ combinator: ' '|'>'|null, simple: 'div.cls#id[attr=v]' }]
  const steps = [];
  let cur = '', depth = 0, quote = null, pending = null;
  const flush = () => { const t = cur.trim(); if (t) { steps.push({ combinator: steps.length === 0 ? null : (pending || ' '), simple: t }); } cur = ''; pending = null; };
  for (let k = 0; k < group.length; k++) {
    const ch = group[k];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (depth === 0 && ch === '>') { flush(); pending = '>'; continue; }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur.trim()) { flush(); pending = ' '; }
      continue;
    }
    cur += ch;
  }
  flush();
  return steps;
}

function matchesSimple(el, simple) {
  if (!el || el.nodeType !== 1) return false;
  let rest = simple;
  const tagMatch = /^(\*|[a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    if (tagMatch[1] !== '*' && el.tag !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  while (rest.length) {
    if (rest[0] === '.') {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      const classes = (el.attributes.class || '').split(/\s+/);
      if (!classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '#') {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      if (el.attributes.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const end = rest.indexOf(']');
      if (end === -1) return false;
      const inner = rest.slice(1, end).trim();
      const eq = inner.indexOf('=');
      if (eq === -1) {
        if (!(inner.toLowerCase() in el.attributes)) return false;
      } else {
        const name = inner.slice(0, eq).trim().toLowerCase();
        let val = inner.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        if ((el.attributes[name] ?? '') !== val) return false;
      }
      rest = rest.slice(end + 1);
    } else if (rest[0] === ':') {
      const m = /^:([a-z-]+)(?:\(([^)]*)\))?/.exec(rest);
      if (!m) return false;
      const parent = el.parentNode;
      const siblings = parent ? parent.childNodes.filter((c) => c.nodeType === 1) : [el];
      const idx = siblings.indexOf(el);
      if (m[1] === 'first-child' && idx !== 0) return false;
      else if (m[1] === 'last-child' && idx !== siblings.length - 1) return false;
      else if (m[1] === 'nth-child') { const nth = parseInt(m[2], 10); if (idx + 1 !== nth) return false; }
      else if (m[1] === 'empty' && el.childNodes.length) return false;
      else if (!['first-child', 'last-child', 'nth-child', 'empty', 'root'].includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else return false;
  }
  return true;
}

function matchesSteps(el, steps, idx) {
  if (!matchesSimple(el, steps[idx].simple)) return false;
  if (idx === 0) return true;
  if (steps[idx].combinator === '>') {
    return matchesSteps(el.parentNode, steps, idx - 1);
  }
  let anc = el.parentNode;
  while (anc) {
    if (matchesSteps(anc, steps, idx - 1)) return true;
    anc = anc.parentNode;
  }
  return false;
}

export function collectElements(root, out = []) {
  for (const child of root.childNodes || []) {
    if (child.nodeType === 1) { out.push(child); collectElements(child, out); }
  }
  return out;
}

export function querySelectorAllFrom(root, selector) {
  if (!selector || !String(selector).trim()) return [];
  const all = collectElements(root);
  const groups = splitTopLevel(String(selector), ',').map(parseGroup).filter((g) => g.length);
  return all.filter((el) => groups.some((steps) => matchesSteps(el, steps, steps.length - 1)));
}

// ---------- element ----------

export class ElementNode {
  constructor(tag, attributes = {}) {
    this.nodeType = 1;
    this.tag = String(tag).toLowerCase();
    this.attributes = { ...attributes };
    this.childNodes = [];
    this.parentNode = null;
    this._listeners = {};
  }
  get nodeName() { return this.tag.toUpperCase(); }
  get tagName() { return this.tag.toUpperCase(); }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get id() { return this.attributes.id || ''; }
  set id(v) { this.attributes.id = String(v); }
  get className() { return this.attributes.class || ''; }
  set className(v) { this.attributes.class = String(v); }
  get dataset() {
    const d = {};
    for (const [k, v] of Object.entries(this.attributes)) if (k.startsWith('data-')) d[k.slice(5)] = v;
    return d;
  }
  get value() { return this.attributes.value ?? (this.tag === 'textarea' ? this.textContent : ''); }
  set value(v) { this.attributes.value = String(v); }
  get checked() { return 'checked' in this.attributes; }
  set checked(v) { if (v) this.attributes.checked = ''; else delete this.attributes.checked; }

  get textContent() {
    let out = '';
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) out += c._text;
        else walk(c);
      }
    };
    walk(this);
    return out;
  }
  set textContent(v) {
    this.childNodes = [];
    const t = new TextNode(String(v));
    t.parentNode = this;
    this.childNodes.push(t);
  }
  get innerText() { return this.textContent.replace(/[ \t]+/g, ' ').trim(); }
  get innerHTML() { return this.childNodes.map(serializeNode).join(''); }
  set innerHTML(html) {
    this.childNodes = [];
    parseFragmentInto(String(html), this);
    for (const c of this.childNodes) c.parentNode = this;
  }
  get outerHTML() { return serializeNode(this); }

  getAttribute(name) { const v = this.attributes[String(name).toLowerCase()]; return v === undefined ? null : v; }
  setAttribute(name, value) { this.attributes[String(name).toLowerCase()] = String(value); }
  hasAttribute(name) { return String(name).toLowerCase() in this.attributes; }
  removeAttribute(name) { delete this.attributes[String(name).toLowerCase()]; }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  matches(selector) {
    const groups = splitTopLevel(String(selector), ',').map(parseGroup).filter((g) => g.length);
    return groups.some((steps) => matchesSteps(this, steps, steps.length - 1));
  }
  closest(selector) {
    let el = this;
    while (el && el.nodeType === 1) { if (el.matches(selector)) return el; el = el.parentNode; }
    return null;
  }
  querySelector(selector) { return querySelectorAllFrom(this, selector)[0] || null; }
  querySelectorAll(selector) { return querySelectorAllFrom(this, selector); }
  getElementsByTagName(tag) {
    const t = String(tag).toLowerCase();
    return collectElements(this).filter((el) => t === '*' || el.tag === t);
  }
  getElementsByClassName(cls) {
    return collectElements(this).filter((el) => (el.attributes.class || '').split(/\s+/).includes(cls));
  }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); }
  dispatchEvent(event) {
    const evt = typeof event === 'string' ? { type: event } : event;
    evt.target = this;
    for (const fn of [...(this._listeners[evt.type] || [])]) { try { fn.call(this, evt); } catch { /* page errors don't crash Nomad */ } }
    return true;
  }
  click() { this.dispatchEvent({ type: 'click', target: this }); }
  focus() {}
  blur() {}
}

export function serializeNode(node) {
  if (node.nodeType === 3) return escapeText(node._text);
  if (node.tag === '#document') return node.childNodes.map(serializeNode).join('');
  const attrs = Object.entries(node.attributes)
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
    .join('');
  if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`;
  const inner = (node.tag === 'script' || node.tag === 'style')
    ? node.childNodes.map((c) => c._text || '').join('')
    : node.childNodes.map(serializeNode).join('');
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

export class DocumentNode {
  constructor() {
    this.nodeType = 9;
    this.nodeName = '#document';
    this.childNodes = [];
    this.parentNode = null;
    this._listeners = {};
  }
  get documentElement() { return this.childNodes.find((c) => c.nodeType === 1 && c.tag === 'html') || this.childNodes.find((c) => c.nodeType === 1) || null; }
  get outerHTML() { return this.childNodes.map(serializeNode).join(''); }
  get head() { return this.querySelector('head'); }
  get body() { return this.querySelector('body'); }
  get title() { const t = this.querySelector('title'); return t ? t.textContent.trim() : ''; }
  get html() { return this.outerHTML; }
  set title(v) {
    let t = this.querySelector('title');
    if (!t) {
      t = new ElementNode('title');
      (this.head || this.documentElement || this).appendChild(t);
    }
    t.textContent = String(v);
  }
  querySelector(sel) { return querySelectorAllFrom(this, sel)[0] || null; }
  querySelectorAll(sel) { return querySelectorAllFrom(this, sel); }
  getElementById(id) { return collectElements(this).find((el) => el.attributes.id === id) || null; }
  getElementsByTagName(tag) { const t = String(tag).toLowerCase(); return collectElements(this).filter((el) => t === '*' || el.tag === t); }
  getElementsByClassName(cls) { return collectElements(this).filter((el) => (el.attributes.class || '').split(/\s+/).includes(cls)); }
  createElement(tag) { return new ElementNode(tag); }
  createTextNode(text) { return new TextNode(text); }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); }
}

export function parseHTML(html) {
  const doc = new DocumentNode();
  parseFragmentInto(String(html ?? ''), doc);
  return doc;
}

export function parseFragment(html) {
  const holder = new ElementNode('div');
  parseFragmentInto(String(html ?? ''), holder);
  return holder.childNodes;
}

const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head']);

/** Human/agent readable text: block elements become lines, whitespace collapses. */
export function extractText(root) {
  const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'table', 'ul', 'ol', 'figure', 'figcaption', 'address']);
  const lines = [];
  let current = '';
  const flush = () => { const t = current.replace(/[ \t ]+/g, ' ').trim(); if (t) lines.push(t); current = ''; };
  const walk = (node) => {
    if (node.nodeType === 3) { current += node._text.replace(/\s+/g, ' '); return; }
    if (node.nodeType !== 1 && node.nodeType !== 9) return;
    if (node.nodeType === 1 && SKIP_TEXT_TAGS.has(node.tag)) return;
    const isBlock = node.nodeType === 1 && BLOCK.has(node.tag);
    if (isBlock) flush();
    if (node.tag === 'br') { current += '\n'; flush(); return; }
    if (node.tag === 'td' || node.tag === 'th') current += ' | ';
    for (const c of node.childNodes || []) walk(c);
    if (isBlock || node.tag === 'li') flush();
    if (node.tag === 'pre') flush();
  };
  walk(root);
  flush();
  return lines.join('\n');
}
