// Real Chrome end-to-end suite for MultiSub for Chrome v1.1.1.
//
//   node tests/e2e/chrome-e2e.test.mjs
//
// Zero dependencies: Node 24's built-in WebSocket speaks the Chrome DevTools
// Protocol to a real Google Chrome with the unpacked extension loaded.
// Covers:
//   - Built-in Free Hosted AI out of the box (live /v1/register, /v1/test, /v1/translate)
//   - Minimalist 3-tab + #about UI (usage cost stats & Buy Me a Coffee link)
//   - Minimalist Popup (3 modes + live Free AI quota chip)
//   - Styles presets & collapsed #advancedStyles
//   - Collapsed #advancedByok BYOK flow (using $ANTHROPIC_API_KEY or .env if present)
//   - Translate, Annotate, Vocab extraction, and #cache hash compatibility
//   - ZERO service worker errors, ZERO page console errors, ZERO CSP violations.
//
// Environment:
//   CHROME_PATH        Chrome binary (default: /Applications/Google Chrome.app/…)
//   ANTHROPIC_API_KEY  API key (default: read from /Users/ncchen/Documents/Multisub/.env)
//   E2E_HEADED=1       show the browser window (default: --headless=new)
//   E2E_KEEP_PROFILE=1 keep the temp profile for debugging

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXT_DIR = path.join(ROOT, 'extension');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures');
const RESULTS = path.join(ROOT, 'test-results');
const ENV_FILE = '/Users/ncchen/Documents/Multisub/.env';
const require = createRequire(import.meta.url);
const MS = require(path.join(EXT_DIR, 'shared.js'));

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const HOSTED_MOVIE_ID = 'e2e_hosted_1';
const MOVIE_ID = 'e2e-81234567';
const VOCAB_MOVIE_ID = 'e2e-vocab-1';
const SERIES = 'MultiSub E2E';
const EXPECTED_SUPPORT_URL = 'https://buymeacoffee.com/ncchen';

// ---------------------------------------------------------------------------
// Environment discovery
// ---------------------------------------------------------------------------
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean);
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

function loadApiKey() {
  if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()) return process.env.ANTHROPIC_API_KEY.trim();
  try {
    for (const raw of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*(.*)\s*$/.exec(raw);
      if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2').trim() || null;
    }
  } catch { /* no .env */ }
  return null;
}

/** The id Chrome gives an unpacked extension: sha256(path) -> a..p. */
function unpackedExtensionId(dir) {
  const hex = createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

// ---------------------------------------------------------------------------
// Fixtures: 6 English cues + aligned official zh-Hant reference lines
// ---------------------------------------------------------------------------
function decodeEntities(s) {
  let out = s;
  for (let i = 0; i < 3; i++) out = out.replace(/&amp;/gi, '&');
  return out.replace(/&lrm;|&rlm;|\u200e|\u200f/gi, '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function parseVTT(text) {
  const ts = (s) => { const [h, m, sec] = s.split(':'); return Number(h) * 3600 + Number(m) * 60 + Number(sec); };
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).map((l) => decodeEntities(l.replace(/<[^>]+>/g, '')).trim()).filter(Boolean).join('\n');
    cues.push({ start: ts(a), end: ts(b), text: body });
  }
  return cues;
}
function parseDFXP(text) {
  const cues = [];
  const re = /<p\b[^>]*\bbegin="(\d+)t"[^>]*\bend="(\d+)t"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(text))) {
    cues.push({ start: Number(m[1]) / 1e7, end: Number(m[2]) / 1e7, text: decodeEntities(m[3].replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')).trim() });
  }
  return cues;
}
function loadTranslateFixture() {
  const en = parseVTT(fs.readFileSync(path.join(FIXTURES, 'en.vtt'), 'utf8'));
  const zh = parseDFXP(fs.readFileSync(path.join(FIXTURES, 'zh-Hant.dfxp'), 'utf8'));
  en.push({ start: 21, end: 24, text: 'We have to figure out who broke the machine.' });
  return { cues: en, reference: MS.alignCues(en, zh) };
}

// ---------------------------------------------------------------------------
// CDP client (transport-agnostic: WebSocket or --remote-debugging-pipe)
// ---------------------------------------------------------------------------
class CDP {
  constructor(name) {
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this._write = null;
  }

  static async overWebSocket(url) {
    const cdp = new CDP('ws');
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('WebSocket connection to ' + url + ' failed')), { once: true });
    });
    ws.addEventListener('message', (e) => cdp._receive(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8')));
    ws.addEventListener('close', () => cdp._close());
    cdp._write = (s) => ws.send(s);
    cdp._dispose = () => { try { ws.close(); } catch { /* closed */ } };
    return cdp;
  }

  static overPipe(child) {
    const cdp = new CDP('pipe');
    const out = child.stdio[3];
    const inp = child.stdio[4];
    let buf = '';
    inp.setEncoding('utf8');
    inp.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (msg) cdp._receive(msg);
      }
    });
    inp.on('close', () => cdp._close());
    out.on('error', () => {});
    cdp._write = (s) => out.write(s + '\0');
    cdp._dispose = () => {};
    return cdp;
  }

  _receive(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(p.method + ': ' + msg.error.message + (msg.error.data ? ' (' + msg.error.data + ')' : '')));
      else p.resolve(msg.result || {});
      return;
    }
    if (msg.method) for (const fn of this.listeners) fn(msg);
  }

  _close() {
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('CDP connection closed during ' + p.method)); }
    this.pending.clear();
  }

  send(method, params, sessionId, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP ' + method + ' timed out after ' + (timeoutMs || 30000) + ' ms'));
      }, timeoutMs || 30000);
      this.pending.set(id, { resolve, reject, timer, method });
      this._write(JSON.stringify(msg));
    });
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  dispose() { this._dispose && this._dispose(); this._close(); }
}

/** A page (or worker) session over a flattened CDP connection. */
class Session {
  constructor(cdp, sessionId, targetId, label) {
    this.cdp = cdp;
    this.id = sessionId;
    this.targetId = targetId;
    this.label = label;
  }
  send(method, params, timeoutMs) { return this.cdp.send(method, params, this.id, timeoutMs); }

  async evaluate(expression, timeoutMs) {
    const res = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true
    }, timeoutMs || 30000);
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('evaluate failed in ' + this.label + ': ' + ((d.exception && d.exception.description) || d.text));
    }
    return res.result ? res.result.value : undefined;
  }

  /** Polls `expression` until it returns something truthy; returns it. */
  async waitFor(expression, { timeout = 15000, interval = 150, label } = {}) {
    const until = Date.now() + timeout;
    let last;
    let lastErr;
    while (Date.now() < until) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (e) { lastErr = e; }
      await sleep(interval);
    }
    throw new Error('Timed out after ' + timeout + ' ms waiting for ' + (label || expression) +
      (lastErr ? ' (last error: ' + lastErr.message + ')' : ' (last value: ' + JSON.stringify(last) + ')'));
  }

  /** A trusted mouse click in the middle of the element. */
  async click(selector) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (!box) throw new Error('click: no element matches ' + selector);
    if (!box.w || !box.h) throw new Error('click: ' + selector + ' is not visible (' + box.w + 'x' + box.h + ')');
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    }
  }

  /** Focuses an input, clears it, and types `text` as real input. */
  async type(selector, text) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      el.select && el.select();
      return document.activeElement === el;
    })()`);
    if (!ok) throw new Error('type: cannot focus ' + selector);
    await this.send('Input.insertText', { text });
  }

  async screenshot(file) {
    try {
      const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, 10000);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    } catch { return null; }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Browser lifecycle
// ---------------------------------------------------------------------------
class Browser {
  constructor(chromePath) {
    this.chromePath = chromePath;
    this.profile = fs.mkdtempSync(path.join(os.tmpdir(), 'multisub-e2e-'));
    this.stderr = [];
    this.child = null;
    this.cdp = null;
    this.pipe = null;
    this.extensionId = null;
    this.loadedVia = null;
    this.swErrors = [];
    this.pageErrors = [];
    this.cspViolations = [];
  }

  async launch() {
    const headed = process.env.E2E_HEADED === '1';
    const args = [
      '--user-data-dir=' + this.profile,
      '--remote-debugging-port=0',
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--load-extension=' + EXT_DIR,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--password-store=basic',
      '--use-mock-keychain',
      '--window-size=1280,900',
      ...(headed ? [] : ['--headless=new']),
      'about:blank'
    ];
    this.child = spawn(this.chromePath, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { this.stderr.push(d); if (this.stderr.length > 200) this.stderr.shift(); });
    this.exited = new Promise((resolve) => this.child.once('exit', (code, signal) => resolve({ code, signal })));
    this.child.once('error', (e) => this.stderr.push('spawn error: ' + e.message));

    this.pipe = CDP.overPipe(this.child);
    const wsURL = await this._waitForDevToolsPort(20000);
    this.cdp = wsURL ? await CDP.overWebSocket(wsURL) : this.pipe;
    const version = await this.cdp.send('Browser.getVersion');
    this.version = version.product;
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    return this;
  }

  async _waitForDevToolsPort(timeout) {
    const file = path.join(this.profile, 'DevToolsActivePort');
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (this.child.exitCode != null) throw new Error('Chrome exited early: ' + this.stderr.join('').slice(-2000));
      try {
        const [port, wsPath] = fs.readFileSync(file, 'utf8').split('\n');
        if (port && wsPath) return 'ws://127.0.0.1:' + port.trim() + wsPath.trim();
      } catch { /* not yet */ }
      await sleep(100);
    }
    return null;
  }

  async targets() {
    return (await this.cdp.send('Target.getTargets')).targetInfos;
  }

  async ensureExtension() {
    const expectedId = unpackedExtensionId(fs.realpathSync(EXT_DIR));
    const ourManifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
    const checked = new Map();
    const findWorker = async (id) => {
      for (const t of await this.targets()) {
        if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
        if (id && new URL(t.url).host !== id) continue;
        if (!checked.has(t.targetId)) {
          let s = null;
          try {
            s = await this.attach(t.targetId, 'service worker ' + t.url);
            const m = await s.evaluate('chrome.runtime.getManifest()', 5000);
            const mine = !!m && m.name === ourManifest.name && m.description === ourManifest.description && m.version === ourManifest.version;
            checked.set(t.targetId, mine ? s : false);
            if (!mine) await this.cdp.send('Target.detachFromTarget', { sessionId: s.id }).catch(() => {});
          } catch (e) {
            this.lastProbeError = t.url + ': ' + e.message;
            if (s) await this.cdp.send('Target.detachFromTarget', { sessionId: s.id }).catch(() => {});
          }
        }
        if (checked.get(t.targetId)) return { target: t, session: checked.get(t.targetId) };
      }
      return null;
    };

    let found = null;
    const until = Date.now() + 5000;
    while (!found && Date.now() < until) {
      found = await findWorker();
      if (!found) await sleep(250);
    }
    if (found) {
      this.loadedVia = '--load-extension';
    } else {
      const res = await this.pipe.send('Extensions.loadUnpacked', { path: EXT_DIR }, undefined, 30000);
      this.loadedVia = 'CDP Extensions.loadUnpacked over --remote-debugging-pipe';
      let waker = null;
      try {
        const { targetId } = await this.cdp.send('Target.createTarget', { url: 'chrome-extension://' + res.id + '/popup.html' });
        waker = targetId;
      } catch { /* worker may come up on its own */ }
      const until2 = Date.now() + 15000;
      while (!found && Date.now() < until2) {
        found = await findWorker(res.id);
        if (!found) await sleep(250);
      }
      if (!found) {
        const list = (await this.targets()).map((t) => t.type + ' ' + t.url).join('\n  ');
        throw new Error('Extension ' + res.id + ' installed but its service worker never showed up.\n  last worker probe error: ' + (this.lastProbeError || '-') + '\n  targets:\n  ' + list);
      }
      if (waker) await this.cdp.send('Target.closeTarget', { targetId: waker }).catch(() => {});
    }
    this.extensionId = new URL(found.target.url).host;
    this.expectedId = expectedId;
    this.worker = found.session;
    this.worker.label = 'service worker';
    this.cdp.on((msg) => {
      if (msg.sessionId !== this.worker.id) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.swErrors.push('exception: ' + ((d.exception && d.exception.description) || d.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.swErrors.push('console.error: ' + msg.params.args.map((a) => a.value != null ? a.value : a.description).join(' '));
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        this.swErrors.push('log: ' + msg.params.entry.text);
      }
    });
    await this.worker.send('Runtime.enable');
    await this.worker.send('Log.enable').catch(() => {});
    return this.extensionId;
  }

  async attach(targetId, label) {
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    return new Session(this.cdp, sessionId, targetId, label);
  }

  url(page) { return 'chrome-extension://' + this.extensionId + '/' + page; }

  /** Opens a new tab at `url`, monitors console errors & CSP violations, and waits for load. */
  async openPage(url, label) {
    const pageLabel = label || url;
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const s = await this.attach(targetId, pageLabel);
    await s.send('Page.enable');
    await s.send('Runtime.enable');
    await s.send('Log.enable').catch(() => {});

    this.cdp.on((msg) => {
      if (msg.sessionId !== s.id) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.pageErrors.push(pageLabel + ' exception: ' + ((d.exception && d.exception.description) || d.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args.map((a) => a.value != null ? a.value : a.description).join(' ');
        if (/content security policy/i.test(text)) this.cspViolations.push(pageLabel + ': ' + text);
        this.pageErrors.push(pageLabel + ' console.error: ' + text);
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        const text = msg.params.entry.text || '';
        if (/content security policy/i.test(text)) this.cspViolations.push(pageLabel + ': ' + text);
        this.pageErrors.push(pageLabel + ' log: ' + text);
      }
    });

    await s.send('Page.navigate', { url });
    await s.waitFor(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, { timeout: 20000, label: 'load ' + url });
    // Also listen for any runtime CSP violation events in the document
    await s.evaluate(`(() => {
      window.__e2eCsp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__e2eCsp.push(e.violatedDirective + ': ' + (e.blockedURI || e.originalPolicy));
      });
    })()`).catch(() => {});
    return s;
  }

  async close() {
    try { this.cdp && this.cdp !== this.pipe && this.cdp.dispose(); } catch { /* ignore */ }
    if (this.child && this.child.exitCode == null && this.child.signalCode == null) {
      try { await Promise.race([this.pipe.send('Browser.close', {}, undefined, 3000), sleep(3000)]); } catch { /* ignore */ }
      const exited = await Promise.race([this.exited.then(() => true), sleep(4000).then(() => false)]);
      if (!exited) {
        this.child.kill('SIGTERM');
        const termed = await Promise.race([this.exited.then(() => true), sleep(4000).then(() => false)]);
        if (!termed) { this.child.kill('SIGKILL'); await Promise.race([this.exited, sleep(3000)]); }
      }
    }
    try { this.pipe && this.pipe.dispose(); } catch { /* ignore */ }
    if (process.env.E2E_KEEP_PROFILE === '1') {
      console.log('# kept Chrome profile at ' + this.profile);
    } else {
      fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------
const storageGet = (keys) => `chrome.storage.local.get(${JSON.stringify(keys)})`;

function portJobExpression(messages, timeoutMs) {
  return `(async () => {
    const port = chrome.runtime.connect({ name: 'multisub' });
    const received = [];
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ type: 'timeout' }), ${timeoutMs});
      port.onMessage.addListener((m) => {
        received.push(m);
        if (m.type === 'done' || m.type === 'error') { clearTimeout(timer); resolve(m); }
      });
      port.onDisconnect.addListener(() => { clearTimeout(timer); resolve({ type: 'disconnected' }); });
      for (const m of ${JSON.stringify(messages)}) port.postMessage(m);
    });
    port.disconnect();
    return { result, received };
  })()`;
}

function itemsFromProgress(received, n) {
  const items = new Array(n).fill(null);
  for (const m of received) {
    if (m.type !== 'progress') continue;
    m.items.forEach((it, j) => { items[m.start + j] = it; });
  }
  return items;
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------
const chromePath = findChrome();
const apiKey = loadApiKey();
const skip = !chromePath ? 'Google Chrome not found (set CHROME_PATH)' : false;

test('MultiSub v1.1.1 in real Chrome (Free Hosted AI + Minimalist UI + BYOK)', { skip, timeout: 15 * 60 * 1000 }, async (t) => {
  const browser = new Browser(chromePath);
  let options = null;
  let current = null;
  const cleanup = async () => { await browser.close(); };
  process.once('SIGINT', () => { cleanup().finally(() => process.exit(130)); });

  const ok = new Set();
  async function step(name, opts, fn) {
    const needs = opts.needs || [];
    const missing = needs.filter((n) => !ok.has(n));
    if (missing.length) return t.test(name, { skip: 'needs: ' + missing.join(', ') }, () => {});
    return t.test(name, async () => {
      try {
        await fn();
        if (opts.provides) ok.add(opts.provides);
      } catch (e) {
        if (current) {
          const shot = await current.screenshot(path.join(RESULTS, 'e2e-' + name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60) + '.png'));
          if (shot) e.message += '\n  screenshot: ' + shot;
        }
        throw e;
      }
    });
  }

  try {
    await browser.launch();
    t.diagnostic('Chrome: ' + browser.version + ' (' + (process.env.E2E_HEADED === '1' ? 'headed' : 'headless=new') + ')');

    await step('0) extension v1.1.1 loads with service worker and MSHostedLLM', { provides: 'extension' }, async () => {
      const id = await browser.ensureExtension();
      t.diagnostic('extension ' + id + ' loaded via ' + browser.loadedVia);
      assert.match(id, /^[a-p]{32}$/);
      assert.equal(id, browser.expectedId, 'unpacked extension id derives from its path');
      const manifest = await browser.worker.evaluate('chrome.runtime.getManifest()');
      assert.equal(manifest.name, 'MultiSub');
      assert.equal(manifest.version, '1.1.1');
      assert.equal(manifest.manifest_version, 3);
      const ready = await browser.worker.evaluate(
        'globalThis.__multisubBackgroundReady === true && typeof MSHostedLLM === "object" && typeof MSTranslator === "object" && typeof MSVocab === "object"'
      );
      assert.equal(ready, true, 'background.js ran to completion (all importScripts loaded)');
    });

    // -----------------------------------------------------------------------
    // a) Default Free Hosted AI out of the box (live /v1/test + /v1/translate)
    // -----------------------------------------------------------------------
    await step('a) options#general: default Free Hosted AI after one-click consent (H-3), live /v1/test & /v1/translate', { needs: ['extension'], provides: 'hosted' }, async () => {
      options = current = await browser.openPage(browser.url('options.html#general'), 'options');
      await options.waitFor(`!document.getElementById('panel-general').hidden && document.getElementById('engineStatusText').textContent !== '載入中…'`, { label: 'general panel' });

      const navTabs = await options.evaluate(`[...document.querySelectorAll('.nav-item')].map((a) => a.dataset.tab)`);
      assert.deepEqual(navTabs, ['general', 'styles', 'vocab', 'about'], 'minimalist 3 main tabs + about');

      // H-3: hosted is the default engine, but nothing is sent before consent.
      const pre = await options.evaluate(`({
        pillClass: $('engineStatusPill').className,
        pillText: $('engineStatusText').textContent,
        badge: $('hostedActiveBadge').textContent,
        consentShown: !$('hostedConsentBox').hidden,
        consentText: $('hostedConsentBox').textContent
      })`);
      assert.equal(pre.pillClass, 'status-pill warn');
      assert.equal(pre.pillText, '免費內建 AI · 等待你同意後啟用');
      assert.equal(pre.badge, '尚未啟用');
      assert.equal(pre.consentShown, true);
      assert.match(pre.consentText, /multisub-api\.ncchen99\.workers\.dev/);
      assert.match(pre.consentText, /30 天/);
      assert.match(pre.consentText, /雜湊/);
      const blocked = await options.evaluate(`chrome.runtime.sendMessage({ type: 'hosted-test' })`);
      assert.equal(blocked.error, 'consent-required', 'hosted test refused before consent');
      await options.click('#hostedConsentBtn');
      await options.waitFor(`$('engineStatusText').textContent === '免費內建 AI · 運作中' && $('hostedConsentBox').hidden`, { label: 'hosted consent recorded' });

      const state0 = await options.evaluate(`({
        pillClass: $('engineStatusPill').className,
        pillText: $('engineStatusText').textContent,
        badge: $('hostedActiveBadge').textContent,
        byokOpen: $('advancedByok').open,
        cacheOpen: $('advancedCache').open,
        switchHidden: $('switchToHostedBtn').hidden
      })`);
      assert.equal(state0.pillClass, 'status-pill ok');
      assert.equal(state0.pillText, '免費內建 AI · 運作中');
      assert.equal(state0.badge, '運作中');
      assert.equal(state0.byokOpen, false, 'BYOK drawer collapsed by default');
      assert.equal(state0.cacheOpen, false, 'cache drawer collapsed by default');
      assert.equal(state0.switchHidden, true, 'switch back button hidden when already on hosted');

      // Wait for live device registration / quota load from multisub-api.ncchen99.workers.dev
      const quotaText = await options.waitFor(`(() => {
        const t = $('quotaSummaryText').textContent;
        return /今日免費額度：剩餘 \\d+ \\/ \\d+ 點/.test(t) ? t : null;
      })()`, { timeout: 30000, interval: 250, label: 'live hosted quota' });
      t.diagnostic('live quota: ' + quotaText);

      // Click 測試連線 against live https://multisub-api.ncchen99.workers.dev/v1/test
      await options.click('#hostedTestBtn');
      const testRes = await options.waitFor(`(() => {
        const box = $('hostedTestResult');
        if (box.hidden || box.classList.contains('info')) return null;
        return { cls: box.className, text: box.textContent };
      })()`, { timeout: 45000, interval: 250, label: 'live hosted test result' });
      assert.equal(testRes.cls, 'result-box ok', 'live /v1/test failed: ' + testRes.text);
      const m = /回應時間 (\d+) ms，試譯：「([\s\S]+)」/.exec(testRes.text);
      assert.ok(m, 'latency + sample shown: ' + testRes.text);
      assert.match(m[2], CJK, 'hosted /v1/test returned Chinese');
      t.diagnostic('live hosted /v1/test: ' + m[1] + ' ms → 「' + m[2] + '」');

      // Live hosted translation job over port
      const lines = ['Welcome back to the laboratory.', 'Stay calm and keep watching.'];
      const job = {
        type: 'job', kind: 'translate', movieId: HOSTED_MOVIE_ID, totalCues: 2,
        targetLang: 'zh-TW', sourceLang: 'en', lines, starts: [0, 3], startIndex: 0
      };
      const { result, received } = await options.evaluate(portJobExpression([job], 60000), 70000);
      assert.equal(result.type, 'done', 'hosted translate job failed: ' + JSON.stringify(result));
      const items = itemsFromProgress(received, lines.length);
      items.forEach((tr, i) => {
        assert.equal(typeof tr, 'string');
        assert.match(tr, CJK, 'hosted translation line ' + (i + 1) + ': ' + tr);
      });
      t.diagnostic('live hosted translations: ' + items.join(' | '));

      // Clean up the temporary hosted E2E cache entry so the later cache count stays deterministic
      await options.evaluate(`chrome.runtime.sendMessage({ type: 'cache-delete', clearAll: true })`);
    });

    // -----------------------------------------------------------------------
    // b) Minimalist #about tab: transparent usage stats + Buy Me a Coffee
    // -----------------------------------------------------------------------
    await step('b) options#about: usage cost stats & Buy Me a Coffee link', { needs: ['extension', 'hosted'] }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#about'`);
      await options.waitFor(`!document.getElementById('panel-about').hidden`, { label: 'about panel' });

      const about = await options.waitFor(`(() => {
        const linesText = $('usageTotalLines').textContent;
        const epsText = $('usageTotalEpisodes').textContent;
        const costText = $('usageTotalCost').textContent;
        const sentence = $('usageSummarySentence').textContent;
        if (!sentence || !/^\\d/.test(linesText)) return null;
        return {
          linesText, epsText, costText, sentence,
          supportHref: $('supportLink').href,
          supportTarget: $('supportLink').target,
          supportRel: $('supportLink').rel,
          version: $('aboutVersion').textContent
        };
      })()`, { timeout: 10000, label: 'about usage stats' });

      assert.match(about.linesText, /^[1-9]\d*(,\d+)* 句$/, 'hosted lines recorded: ' + about.linesText);
      assert.match(about.epsText, /^[1-9]\d*(,\d+)* 部$/, 'hosted episodes recorded: ' + about.epsText);
      assert.match(about.costText, /US\$\d+\.\d{4}/, 'cost shown in USD: ' + about.costText);
      assert.match(about.sentence, /MultiSub 免費 AI 已為你處理了/, about.sentence);
      assert.equal(about.supportHref, EXPECTED_SUPPORT_URL);
      assert.equal(about.supportTarget, '_blank');
      assert.match(about.supportRel, /noopener/);
      assert.equal(about.version, 'v1.1.1');
      t.diagnostic('about stats: ' + about.linesText + ', ' + about.epsText + ', ' + about.costText);
    });

    // -----------------------------------------------------------------------
    // c) Minimalist Popup: 3 modes + Free AI quota chip + prefs sync
    // -----------------------------------------------------------------------
    await step('c) popup: minimalist 3 modes, Free AI quota chip, syncs with options', { needs: ['extension', 'hosted'] }, async () => {
      const popup = current = await browser.openPage(browser.url('popup.html'), 'popup');
      await popup.waitFor(`!document.body.classList.contains('loading') && document.querySelectorAll('#modeSwitch [role=radio]').length === 3`, { label: 'popup ready' });
      const modes = await popup.evaluate(`[...document.querySelectorAll('#modeSwitch [role=radio]')].map((b) => ({ id: b.dataset.mode, text: b.textContent, on: b.getAttribute('aria-checked') }))`);
      assert.deepEqual(modes.map((m) => m.text), ['Netflix 字幕', 'AI 翻譯', '生字標註']);
      assert.equal(modes.find((m) => m.id === 'netflix').on, 'true', 'Netflix mode is the default');

      // Free AI quota chip is shown right away without any setup card
      const chipText = await popup.waitFor(`(() => {
        const chip = $('quotaChip');
        return !chip.hidden && $('quotaChipText').textContent ? $('quotaChipText').textContent : null;
      })()`, { timeout: 15000, label: 'popup quota chip' });
      assert.match(chipText, /^免費 AI · /, 'popup shows Free AI chip: ' + chipText);
      t.diagnostic('popup quota chip: ' + chipText);

      // Level selector hidden unless annotate mode
      assert.equal(await popup.evaluate(`$('levelField').hidden`), true);
      await popup.click('#modeSwitch [data-mode="annotate"]');
      await popup.waitFor(`!$('levelField').hidden`, { label: 'level selector visible in annotate mode' });

      await popup.click('#modeSwitch [data-mode="translate"]');
      const prefs = await popup.waitFor(`${storageGet(['settings', 'config'])}.then((s) => s.settings && s.settings.mode === 'translate' && s.config.prefs && s.config.prefs.mode === 'translate' ? { mode: s.settings.mode, at: s.config.prefs.updatedAt } : null)`, { label: 'mode persisted' });
      assert.ok(prefs.at > 0);
      await options.waitFor(`$('genMode').value === 'translate'`, { label: 'options page synced' });

      const popupCsp = await popup.evaluate('window.__e2eCsp || []');
      assert.deepEqual(popupCsp, [], 'no CSP violations on popup.html');
      await browser.cdp.send('Target.closeTarget', { targetId: popup.targetId });
      current = options;
    });

    // -----------------------------------------------------------------------
    // d) Minimalist #styles: 4 presets + collapsed #advancedStyles
    // -----------------------------------------------------------------------
    await step('d) options#styles: 4 visual presets + collapsed advanced styles persist', { needs: ['extension'] }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#styles'`);
      await options.waitFor(`!document.getElementById('panel-styles').hidden`, { label: 'styles panel' });

      const initStyles = await options.evaluate(`({
        presets: [...document.querySelectorAll('#stylePresets .preset-card')].map((b) => b.dataset.preset),
        advOpen: $('advancedStyles').open,
        color: getComputedStyle($('previewLinePrimary')).color,
        bold: $('styleBold').checked
      })`);
      assert.deepEqual(initStyles.presets, ['classic', 'minimal', 'cinema', 'focus']);
      assert.equal(initStyles.advOpen, false, 'advanced styles collapsed by default');
      assert.equal(initStyles.color, 'rgb(255, 255, 255)');
      assert.equal(initStyles.bold, false);

      // Click a preset card ('cinema') -> preview updates
      await options.click('#stylePresets [data-preset="cinema"]');
      await options.waitFor(`getComputedStyle($('previewLinePrimary')).color === 'rgb(255, 217, 102)'`, { label: 'cinema preset applied' });

      // Open advanced styles drawer, customize color + bold
      await options.click('#advancedStyles > summary');
      await options.waitFor(`$('advancedStyles').open`, { label: 'advanced styles opened' });
      await options.evaluate(`(() => { const el = $('styleTextColor'); el.value = '#ffcc00'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await options.click('#styleBold + .toggle-slider');

      const preview = await options.waitFor(`(() => {
        const cs = getComputedStyle($('previewLinePrimary'));
        const cs2 = getComputedStyle($('previewLineSecond'));
        return cs.color === 'rgb(255, 204, 0)' && cs.fontWeight === '700' && cs2.color === 'rgb(255, 204, 0)'
          ? { hex: $('styleTextColorHex').textContent, bold: $('styleBold').checked } : null;
      })()`, { label: 'preview updated' });
      assert.deepEqual(preview, { hex: '#FFCC00', bold: true });

      const styles = await options.waitFor(`${storageGet('config')}.then((s) => s.config && s.config.styles && s.config.styles.textColor === '#ffcc00' && s.config.styles.boldEnabled === true ? s.config.styles : null)`, { label: 'config.styles persisted' });
      assert.equal(styles.outlineEnabled, true, 'other style fields kept');

      // Reload verifies persistence
      const fresh = current = await browser.openPage(browser.url('options.html#styles'), 'options (reload)');
      const restored = await fresh.waitFor(`$('styleTextColorHex').textContent === '#FFCC00' && ({ bold: $('styleBold').checked, color: getComputedStyle($('previewLinePrimary')).color })`, { label: 'restored styles' });
      assert.deepEqual(restored, { bold: true, color: 'rgb(255, 204, 0)' });
      await browser.cdp.send('Target.closeTarget', { targetId: fresh.targetId });
      current = options;
    });

    // -----------------------------------------------------------------------
    // e) Collapsed #advancedByok flow (when ANTHROPIC_API_KEY is available)
    // -----------------------------------------------------------------------
    await step('e) options#general: collapsed #advancedByok configures real Anthropic BYOK', { needs: ['extension'], provides: 'byok' }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#general'`);
      await options.waitFor(`!document.getElementById('panel-general').hidden`, { label: 'general panel' });

      if (!apiKey) {
        t.diagnostic('ANTHROPIC_API_KEY not set; verifying BYOK drawer opens cleanly and continuing on hosted AI');
        await options.click('#advancedByok > summary');
        await options.waitFor(`$('advancedByok').open`, { label: 'BYOK drawer open' });
        assert.equal(await options.evaluate(`$('aiProvider').value`), 'anthropic');
        return;
      }

      await options.click('#advancedByok > summary');
      await options.waitFor(`$('advancedByok').open`, { label: 'BYOK drawer open' });
      const before = await options.evaluate(`({ provider: $('aiProvider').value, model: $('aiModelSelect').value, consent: $('aiConsentCheck').checked })`);
      assert.equal(before.provider, 'anthropic');
      assert.equal(before.model, 'claude-haiku-5-5');
      assert.equal(before.consent, false);

      await options.type('#aiApiKey', apiKey);
      await options.click('#aiConsentCheck');
      assert.equal(await options.evaluate(`$('aiConsentCheck').checked`), true);
      assert.match(await options.evaluate(`$('aiConsentText').textContent`), /Anthropic Claude/);
      await options.click('#testAndSaveBtn');

      const result = await options.waitFor(`(() => {
        const box = document.getElementById('testResult');
        if (box.hidden || box.classList.contains('info')) return null;
        return { cls: box.className, text: box.textContent };
      })()`, { timeout: 90000, interval: 250, label: 'BYOK test result' });
      assert.equal(result.cls, 'result-box ok', 'BYOK test failed: ' + result.text);
      const m = /回應時間 (\d+) ms，試譯：「([\s\S]+)」/.exec(result.text);
      assert.ok(m, 'latency + sample shown: ' + result.text);
      assert.match(m[2], CJK, 'sample is a Chinese translation');
      t.diagnostic('BYOK engine test: ' + m[1] + ' ms → 「' + m[2] + '」');

      const pill = await options.waitFor(`$('engineStatusPill').className === 'status-pill ok' && $('engineStatusText').textContent.startsWith('自備金鑰：') ? $('engineStatusText').textContent : null`, { label: 'BYOK ready pill' });
      assert.match(pill, /^自備金鑰：Anthropic Claude · claude-haiku-5-5$/);

      const ui = await options.evaluate(`({
        key: $('aiApiKey').value,
        body: document.body.innerText,
        hint: $('savedKeyHint').hidden ? '' : $('savedKeyHint').textContent,
        remove: !$('removeKeyBtn').hidden,
        switchBackVisible: !$('switchToHostedBtn').hidden
      })`);
      assert.equal(ui.key, '', 'key field cleared after saving');
      assert.ok(!ui.body.includes(apiKey), 'key never rendered');
      assert.match(ui.hint, /已儲存 Anthropic Claude 的 API Key/);
      assert.equal(ui.remove, true);
      assert.equal(ui.switchBackVisible, true, '1-click switch back to Free AI visible');

      const stored = await options.evaluate(`${storageGet(['config', 'secrets'])}.then((s) => ({
        engine: s.config.engine, provider: s.config.cloud.provider, model: s.config.cloud.model,
        consent: typeof s.config.cloudConsent.anthropic, keySaved: s.secrets.anthropic === ${JSON.stringify(apiKey)}
      }))`);
      assert.deepEqual(stored, { engine: 'cloud', provider: 'anthropic', model: 'claude-haiku-5-5', consent: 'number', keySaved: true });
    });

    // -----------------------------------------------------------------------
    // f) Translate, Annotate, Vocab jobs + #cache hash compatibility
    // -----------------------------------------------------------------------
    await step('f) translate job: 6 cues with official references → Chinese, cached', { needs: ['extension', 'byok'], provides: 'cached' }, async () => {
      current = options;
      const { cues, reference } = loadTranslateFixture();
      assert.equal(cues.length, 6);
      assert.equal(reference.filter(Boolean).length, 5);
      const lines = cues.map((c) => c.text);
      const job = {
        type: 'job', kind: 'translate', movieId: MOVIE_ID, totalCues: cues.length,
        targetLang: 'zh-TW', sourceLang: 'en', lines, referenceLines: reference, starts: cues.map((c) => c.start), startIndex: 0
      };
      const title = { type: 'episode-title', movieId: MOVIE_ID, targetLang: 'zh-TW', sourceLang: 'en', seriesTitle: SERIES, episodeTitle: 'Pilot', seasonNumber: 1 };
      const { result, received } = await options.evaluate(portJobExpression([title, job], 120000), 130000);
      assert.equal(result.type, 'done', 'job ended with ' + JSON.stringify(result));
      assert.ok(!result.partial, 'no missing lines');
      const items = itemsFromProgress(received, lines.length);
      items.forEach((tr, i) => {
        assert.equal(typeof tr, 'string');
        assert.match(tr, CJK, 'line ' + (i + 1) + ' is Chinese: ' + tr);
        assert.notEqual(tr, lines[i]);
      });
      t.diagnostic('translations: ' + items.map((x, i) => lines[i].replace(/\n/g, ' / ') + ' → ' + x.replace(/\n/g, ' / ')).join(' | '));

      const again = await options.evaluate(portJobExpression([job], 20000), 30000);
      assert.equal(again.result.type, 'done');
      assert.equal(again.result.fromCache, true);
    });

    await step('g) annotate job: B2/C1 words get valid glosses', { needs: ['extension', 'byok'] }, async () => {
      current = options;
      const lines = [
        'She was reluctant to admit how meticulous the audit had been.',
        'The evidence is ambiguous, so we have to scrutinize every alibi.',
        "Don't jeopardize the whole operation over a hunch.",
        'Welcome back to the laboratory.'
      ];
      const job = { type: 'job', kind: 'annotate', movieId: MOVIE_ID, totalCues: lines.length, targetLang: 'zh-TW', sourceLang: 'en', level: 'B1', lines, starts: [0, 4, 8, 12], startIndex: 0 };
      const { result, received } = await options.evaluate(portJobExpression([job], 120000), 130000);
      assert.equal(result.type, 'done', 'job ended with ' + JSON.stringify(result));
      const items = itemsFromProgress(received, lines.length);
      let total = 0;
      items.forEach((anns, i) => {
        assert.ok(Array.isArray(anns) && anns.length <= 2);
        for (const a of anns) {
          assert.ok(MS.findTerm(lines[i], a.term), '"' + a.term + '" occurs in line ' + (i + 1));
          assert.match(a.gloss, CJK, 'gloss is Chinese: ' + a.gloss);
          total++;
        }
      });
      assert.ok(total >= 2, 'hard lines got glosses (' + total + ')');
      t.diagnostic('annotations: ' + JSON.stringify(items));
    });

    await step('h) organize-vocab → word cards in options#vocab', { needs: ['extension', 'byok'], provides: 'vocab' }, async () => {
      current = options;
      const lines = [
        'I was reluctant to tell anyone about the inheritance.',
        'The detective remained skeptical of his alibi.',
        'We need to scrutinize every clause in this contract.',
        'Her meticulous notes saved the entire investigation.',
        "Don't jeopardize everything we've worked for.",
        'The evidence is ambiguous at best.',
        "He's notorious for breaking his promises.",
        'They tried to mitigate the damage, but it was too late.',
        'That was a remarkably candid confession.',
        'I refuse to be complicit in this scheme.'
      ];
      const payload = { movieId: VOCAB_MOVIE_ID, totalCues: lines.length, seriesTitle: SERIES, episodeTitle: 'Vocab Episode', seasonNumber: 1, sourceLang: 'en', targetLang: 'zh-TW', lines };
      const res = await options.evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'organize-vocab', payload })})`);
      assert.equal(res.ok, true, JSON.stringify(res));

      const until = Date.now() + 150000;
      let status;
      for (;;) {
        status = await options.evaluate(`chrome.runtime.sendMessage({ type: 'vocab-status', movieId: ${JSON.stringify(VOCAB_MOVIE_ID)} })`);
        if (status.state === 'done' || status.state === 'failed') break;
        if (Date.now() > until) throw new Error('vocab-status stuck: ' + JSON.stringify(status));
        await sleep(1000);
      }
      assert.equal(status.state, 'done', 'vocab job: ' + JSON.stringify(status));
      assert.ok(status.wordCount >= 3, 'words: ' + status.wordCount);

      await options.evaluate(`location.hash = '#vocab'`);
      const dom = await options.waitFor(`(() => {
        if (document.getElementById('panel-vocab').hidden) return null;
        const cards = [...document.querySelectorAll('#vocabWordCards .word-card')];
        if (!cards.length) return null;
        return {
          heading: $('vocabEpisodeHeading').textContent,
          count: cards.length,
          firstCefr: cards[0].querySelector('.cefr-pill').textContent
        };
      })()`, { timeout: 15000, label: 'vocab word cards' });
      assert.equal(dom.heading, SERIES + ' - Vocab Episode');
      assert.equal(dom.count, status.wordCount);
      assert.match(dom.firstCefr, /^(A1|A2|B1|B2|C1|C2)$/);
      t.diagnostic('vocab cards rendered: ' + dom.count);
    });

    await step('i) #cache hash compatibility opens #advancedCache drawer, deletes cache, switches back to Free AI', { needs: ['extension', 'cached'] }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#cache'`);
      const row = await options.waitFor(`(() => {
        if (document.getElementById('panel-general').hidden || !$('advancedCache').open) return null;
        const card = [...document.querySelectorAll('.cache-series-card')].find((c) => c.querySelector('.cache-series-head').textContent === ${JSON.stringify(SERIES)});
        if (!card) return null;
        const r = [...card.querySelectorAll('.cache-row')].find((x) => x.querySelector('.cache-row-title').textContent === 'Pilot');
        if (!r) return null;
        r.querySelector('button').setAttribute('data-e2e', 'delete-pilot');
        return { meta: r.querySelector('.cache-row-meta').textContent, summary: $('cacheSummary').textContent, clearAll: !$('clearAllCacheBtn').disabled };
      })()`, { label: 'cache row inside #advancedCache' });
      assert.match(row.meta, /英文 → 繁體中文/);
      assert.match(row.meta, /6 句/);
      assert.match(row.summary, /^1 筆快取/);
      assert.equal(row.clearAll, true);

      await options.click('[data-e2e="delete-pilot"]');
      await options.waitFor(`!document.querySelector('.cache-row') && !$('cacheEmptyState').hidden && $('cacheSummary').textContent === '0 筆快取'`, { label: 'cache emptied' });

      // 1-click switch back to Free Built-in AI if currently on BYOK
      const canSwitch = await options.evaluate(`!$('switchToHostedBtn').hidden`);
      if (canSwitch) {
        await options.click('#switchToHostedBtn');
        await options.waitFor(`$('engineStatusText').textContent === '免費內建 AI · 運作中'`, { label: 'switched back to hosted' });
      }
    });

    await step('j) zero service worker errors, zero console errors, zero CSP violations', { needs: ['extension'] }, async () => {
      current = null;
      const optCsp = options ? await options.evaluate('window.__e2eCsp || []') : [];
      assert.deepEqual(optCsp, [], 'options.html CSP violations');
      assert.deepEqual(browser.cspViolations, [], 'CSP violations across pages');
      assert.deepEqual(browser.pageErrors, [], 'console/exception errors across pages');
      assert.deepEqual(browser.swErrors, [], 'service worker errors');
    });
  } finally {
    await cleanup();
    assert.ok(!fs.existsSync(browser.profile) || process.env.E2E_KEEP_PROFILE === '1', 'temp profile removed');
  }
});
