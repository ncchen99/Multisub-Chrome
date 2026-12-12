#!/usr/bin/env node
// Pre-packaging checks for extension/ (used by scripts/package.sh):
//  - manifest.json is valid JSON, MV3, sane name/description/version
//  - every file the manifest, the service worker's importScripts() and the
//    extension pages reference exists
//  - popup.html / options.html have no inline scripts or on* handlers (MV3 CSP)
//  - every .js file parses (node --check)
// Prints the manifest version on stdout (diagnostics go to stderr).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ext = path.resolve(process.argv[2] || path.join(__dirname, '..', 'extension'));
const problems = [];
const fail = (msg) => problems.push(msg);

let m = null;
try { m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8')); } catch (e) { fail('manifest.json is not valid JSON: ' + e.message); }

if (m) {
  if (m.manifest_version !== 3) fail('manifest_version must be 3');
  if (!/^\d+(\.\d+){0,3}$/.test(String(m.version || ''))) fail('bad version "' + m.version + '"');
  if (!m.name || m.name.length > 45) fail('name missing or longer than 45 characters');
  if (!m.description || m.description.length > 132) fail('description missing or longer than 132 characters');

  const files = new Set();
  const add = (f) => { if (f) files.add(String(f).replace(/^\//, '')); };
  add(m.background && m.background.service_worker);
  add(m.options_ui && m.options_ui.page);
  add(m.action && m.action.default_popup);
  for (const v of Object.values(m.icons || {})) add(v);
  for (const v of Object.values((m.action && m.action.default_icon) || {})) add(v);
  for (const cs of m.content_scripts || []) [].concat(cs.js || [], cs.css || []).forEach(add);
  for (const w of m.web_accessible_resources || []) (w.resources || []).forEach(add);

  const sw = m.background && m.background.service_worker;
  if (sw && fs.existsSync(path.join(ext, sw))) {
    const call = /importScripts\(([^)]*)\)/s.exec(fs.readFileSync(path.join(ext, sw), 'utf8'));
    if (call) for (const s of call[1].matchAll(/'([^']+)'|"([^"]+)"/g)) add(s[1] || s[2]);
  }
  for (const page of [m.action && m.action.default_popup, m.options_ui && m.options_ui.page].filter(Boolean)) {
    const file = path.join(ext, page);
    if (!fs.existsSync(file)) continue;
    const html = fs.readFileSync(file, 'utf8');
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) fail(page + ' has an inline <script> (MV3 CSP forbids it)');
    if (/<[^>]+\son[a-z]+\s*=/i.test(html)) fail(page + ' has an inline on* event handler');
    for (const s of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"#:]+)"/g)) add(s[1]);
  }
  add('data/stopwords-en.txt');
  add('data/cefr-wordlist-en.txt');
  const missing = [...files].filter((f) => !fs.existsSync(path.join(ext, f)));
  if (missing.length) fail('missing files: ' + missing.join(', '));
  else console.error('manifest OK: ' + m.name + ' v' + m.version + ' (' + files.size + ' referenced files present)');
}

// JS syntax
const jsFiles = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (entry.name.endsWith('.js')) jsFiles.push(p);
  }
})(ext);
for (const f of jsFiles) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { fail('syntax error in ' + path.relative(ext, f) + ':\n' + String(e.stderr || e.message)); }
}
console.error('syntax OK: ' + jsFiles.length + ' .js files');

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
process.stdout.write(String(m.version));
