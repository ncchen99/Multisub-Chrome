'use strict';
// Loads the subtitle parsers of extension/inject.js (its "Parsers" section,
// run as they are) into Node, which has no DOMParser or <textarea>: a small
// XML reader stands in for DOMParser (enough for Netflix-style TTML) and an
// entity decoder for the <textarea> inject.js decodes entities with.
const fs = require('fs');
const vm = require('vm');

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0', lrm: '\u200E', rlm: '\u200F',
  AMP: '&', LT: '<', GT: '>', QUOT: '"' }; // upper case: HTML's legacy names
function decode(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, body) => {
    if (body[0] === '#') return String.fromCodePoint(body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10));
    return NAMED[body] != null ? NAMED[body] : whole;
  });
}

class XNode {
  constructor(name, attrs) {
    this.nodeType = 1; this.nodeName = name; this.attrs = attrs || {}; this.childNodes = []; this.parentNode = null;
    this.localName = name.split(':').pop();
  }
  lookupNamespaceURI(prefix) {
    for (let n = this; n; n = n.parentNode) if (n.attrs['xmlns:' + prefix]) return n.attrs['xmlns:' + prefix];
    return null;
  }
  get attributes() {
    return Object.keys(this.attrs).map((k) => {
      const [prefix, local] = k.includes(':') ? k.split(':') : [null, k];
      return { name: k, localName: local, value: this.attrs[k], namespaceURI: prefix && this.lookupNamespaceURI(prefix) };
    });
  }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  getAttributeNS(ns, local) { const a = this.attributes.find((x) => x.namespaceURI === ns && x.localName === local); return a ? a.value : null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  getElementsByTagNameNS(ns, name) { // inject.js only asks for '*'
    const out = [];
    (function walk(n) { for (const c of n.childNodes) if (c.nodeType === 1) { if (c.localName === name) out.push(c); walk(c); } })(this);
    return out;
  }
}
class XText { constructor(v) { this.nodeType = 3; this.nodeName = '#text'; this.textContent = v; } }

function parseXml(text) {
  const doc = new XNode('#document');
  let cur = doc;
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    if (m[1]) { cur = cur.parentNode || doc; continue; }
    if (m[2]) {
      const attrs = {};
      for (const a of m[3].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] != null ? a[2] : a[3]);
      const el = new XNode(m[2], attrs);
      el.parentNode = cur; cur.childNodes.push(el);
      if (!m[4]) cur = el;
      continue;
    }
    if (m[5] != null) { const t = new XText(decode(m[5])); t.parentNode = cur; cur.childNodes.push(t); }
  }
  doc.documentElement = doc.childNodes.find((c) => c.nodeType === 1);
  return doc;
}

function loadInjectParsers(extDir) {
  const src = fs.readFileSync(extDir + '/inject.js', 'utf8');
  const from = src.indexOf('  // Parsers\n');
  const to = src.lastIndexOf('})();');
  if (from < 0 || to < 0) throw new Error('inject.js has no Parsers section any more; update this test');
  const body = src.slice(from, to);
  const document = {
    createElement: () => {
      let v = '';
      return { set innerHTML(s) { v = decode(s); }, get value() { return v; } };
    }
  };
  class DOMParser { parseFromString(text) { return parseXml(text); } }
  const ctx = vm.createContext({ document, DOMParser });
  return vm.runInContext('(() => {\n' + body + '\nreturn { parseWebVTT, parseTTML, mergeCues };\n})()', ctx, { filename: 'inject.js#parsers' });
}

module.exports = { loadInjectParsers };
