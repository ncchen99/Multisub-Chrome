// Real Chrome end-to-end suite for MultiSub for Chrome v1.1.3.
//
//   node tests/e2e/chrome-e2e.test.mjs
//
// Zero dependencies: Node 24's built-in WebSocket speaks the Chrome DevTools
// Protocol to a real Google Chrome with the unpacked extension loaded.
// Covers:
//   - First-run consent dialog: decline -> BYOK only (built-in locked behind
//     「需要先同意使用條款」), then agree -> built-in AI (live /v1/test, /v1/translate)
//   - Subtitle mode three-way picker, custom dropdown keyboard + ARIA, quota meter
//   - E2E_SHOTS=<dir> saves screenshots of the settings page and popup (light + dark)
//   - Minimalist 3-tab + #about UI (usage cost stats & Buy Me a Coffee link)
//   - Flat popup (3 modes, quota meter, size & position sliders, no 已就緒 label)
//   - Styles presets & collapsed #advancedStyles
//   - 自備金鑰 option BYOK flow (using $ANTHROPIC_API_KEY or .env if present)
//   - Translate, Annotate, Vocab extraction, and #cache hash compatibility
//   - ZERO service worker errors, ZERO page console errors, ZERO CSP violations.
//
// Environment:
//   CHROME_PATH        Chrome binary (default: /Applications/Google Chrome.app/…)
//   ANTHROPIC_API_KEY  API key (default: read from /Users/ncchen/Documents/Multisub/.env)
//   E2E_HEADED=1       show the browser window (default: --headless=new)
//   E2E_KEEP_PROFILE=1 keep the temp profile for debugging
//   E2E_SHOTS=<dir>    save UI screenshots there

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
const SHOTS = process.env.E2E_SHOTS || '';
const VERSION = '1.1.3';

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

  /** A trusted key press (keydown + keyup) on whatever has focus. */
  async press(key) {
    const codes = { ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Enter: 13, Escape: 27, Home: 36, End: 35, Tab: 9, ' ': 32 };
    const base = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: codes[key] || 0, nativeVirtualKeyCode: codes[key] || 0 };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (key === 'Enter') await this.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /** Saves a screenshot to E2E_SHOTS (no-op without it). `full` captures the whole page. */
  async shot(name, { full = false, dark = false, width, height } = {}) {
    if (!SHOTS) return null;
    await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
    if (width) await this.send('Emulation.setDeviceMetricsOverride', { width, height: height || 800, deviceScaleFactor: 2, mobile: false });
    await sleep(350);
    const params = { format: 'png' };
    if (full) {
      const m = await this.send('Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
    }
    const { data } = await this.send('Page.captureScreenshot', params, 20000);
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, name + '.png');
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    if (width) await this.send('Emulation.clearDeviceMetricsOverride');
    await this.send('Emulation.setEmulatedMedia', { features: [] });
    return file;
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

test('MultiSub v' + VERSION + ' in real Chrome (consent dialog, hosted AI, settings UI, BYOK)', { skip, timeout: 15 * 60 * 1000 }, async (t) => {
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

    await step('0) extension v' + VERSION + ' loads with service worker and MSHostedLLM', { provides: 'extension' }, async () => {
      const id = await browser.ensureExtension();
      t.diagnostic('extension ' + id + ' loaded via ' + browser.loadedVia);
      assert.match(id, /^[a-p]{32}$/);
      assert.equal(id, browser.expectedId, 'unpacked extension id derives from its path');
      const manifest = await browser.worker.evaluate('chrome.runtime.getManifest()');
      assert.equal(manifest.name, 'MultiSub');
      assert.equal(manifest.version, VERSION);
      assert.equal(manifest.manifest_version, 3);
      const ready = await browser.worker.evaluate(
        'globalThis.__multisubBackgroundReady === true && typeof MSHostedLLM === "object" && typeof MSTranslator === "object" && typeof MSVocab === "object"'
      );
      assert.equal(ready, true, 'background.js ran to completion (all importScripts loaded)');
    });

    // -----------------------------------------------------------------------
    // a) Default Free Hosted AI out of the box (live /v1/test + /v1/translate)
    // -----------------------------------------------------------------------
    await step('a) first-run consent dialog: decline → BYOK only, built-in locked; agree via 「需要先同意使用條款」 → live hosted AI', { needs: ['extension'], provides: 'hosted' }, async () => {
      options = current = await browser.openPage(browser.url('options.html#general'), 'options');
      await options.waitFor(`!document.getElementById('panel-general').hidden && $('consentDialog').open`, { label: 'consent dialog shown on first open' });

      const navTabs = await options.evaluate(`[...document.querySelectorAll('.nav-item')].map((a) => a.dataset.tab)`);
      assert.deepEqual(navTabs, ['general', 'styles', 'vocab', 'about'], '3 main tabs + about');
      assert.equal(await options.evaluate(`document.getElementById('welcomeTip')`), null, 'the old banner is gone');

      const dlg = await options.evaluate(`({
        text: $('consentDialog').textContent,
        modal: $('consentDialog').matches(':modal'),
        focus: document.activeElement && document.activeElement.id,
        labelled: $('consentDialog').getAttribute('aria-labelledby')
      })`);
      assert.match(dlg.text, /multisub-api\.ncchen99\.workers\.dev/);
      assert.match(dlg.text, /30 天/);
      assert.match(dlg.text, /雜湊/);
      assert.equal(dlg.modal, true);
      assert.equal(dlg.focus, 'consentAgreeBtn');
      assert.equal(dlg.labelled, 'consentTitle');
      await options.shot('03-consent-dialog', { width: 1280, height: 860 });
      await options.shot('03b-consent-dialog-dark', { width: 1280, height: 860, dark: true });

      // H-3: nothing reaches the hosted service before consent.
      const blocked = await options.evaluate(`chrome.runtime.sendMessage({ type: 'hosted-test' })`);
      assert.equal(blocked.error, 'consent-required', 'hosted test refused before consent');

      // --- Decline: built-in locked, BYOK shown, decision remembered ---
      await options.click('#consentDeclineBtn');
      const declined = await options.waitFor(`(() => {
        if ($('consentDialog').open) return null;
        return {
          locked: document.querySelector('.engine-option[data-engine="hosted"]').classList.contains('locked'),
          gate: !$('hostedConsentGateBtn').hidden,
          gateText: $('hostedConsentGateBtn').textContent.trim(),
          hostedDisabled: $('engineOptHosted').getAttribute('aria-disabled'),
          byokChecked: $('engineOptByok').getAttribute('aria-checked'),
          byokShown: !$('byokPanel').hidden,
          hostedShown: !$('hostedPanel').hidden,
          pill: $('engineStatusPill').hidden ? '' : $('engineStatusText').textContent
        };
      })()`, { label: 'declined state' });
      assert.deepEqual(declined, {
        locked: true, gate: true, gateText: '需要先同意使用條款', hostedDisabled: 'true',
        byokChecked: 'true', byokShown: true, hostedShown: false,
        pill: '還沒設定 AI 引擎：同意內建 AI，或填入自己的金鑰'
      });
      const cfg = await options.evaluate(`${storageGet('config')}.then((s) => ({ engine: s.config.engine, consent: s.config.hostedConsent, declined: typeof s.config.hostedDeclined }))`);
      assert.deepEqual(cfg, { engine: 'cloud', consent: null, declined: 'number' });
      assert.equal((await options.evaluate(`chrome.runtime.sendMessage({ type: 'hosted-test' })`)).error, 'consent-required', 'still refused after declining');
      // Clicking the locked built-in option opens the same notice instead of switching.
      await options.click('#engineOptHosted');
      await options.waitFor(`$('consentDialog').open`, { label: 'locked option reopens the notice' });
      await options.press('Escape');
      await options.waitFor(`!$('consentDialog').open && !$('byokPanel').hidden`, { label: 'Esc closes without a decision' });
      await options.shot('04-declined-byok', { full: true, width: 1280, height: 900 });

      // A reload doesn't ask again once the user answered.
      const again = await browser.openPage(browser.url('options.html#general'), 'options (after decline)');
      await again.waitFor(`!document.getElementById('panel-general').hidden && !$('hostedConsentGateBtn').hidden`, { label: 'reloaded' });
      await sleep(600);
      assert.equal(await again.evaluate(`$('consentDialog').open`), false, 'no dialog after a decision');
      await browser.cdp.send('Target.closeTarget', { targetId: again.targetId });

      // --- Agree through the 「需要先同意使用條款」 button ---
      await options.click('#hostedConsentGateBtn');
      await options.waitFor(`$('consentDialog').open`, { label: 'gate reopens the notice' });
      await options.click('#consentAgreeBtn');
      const agreed = await options.waitFor(`(() => {
        if ($('consentDialog').open || $('hostedPanel').hidden) return null;
        return {
          locked: document.querySelector('.engine-option[data-engine="hosted"]').classList.contains('locked'),
          gate: !$('hostedConsentGateBtn').hidden,
          inUse: !$('hostedActiveBadge').hidden,
          pillHidden: $('engineStatusPill').hidden,
          byokOpen: !$('byokPanel').hidden,
          cacheOpen: $('advancedCache').open,
          switchHidden: $('switchToHostedBtn').hidden,
          body: document.body.innerText
        };
      })()`, { label: 'hosted consent recorded' });
      assert.equal(agreed.locked, false);
      assert.equal(agreed.gate, false);
      assert.equal(agreed.inUse, true, '使用中 tag on the built-in option');
      assert.equal(agreed.pillHidden, true, 'no status shown while everything works');
      assert.ok(!/已就緒|運作中/.test(agreed.body), 'no ready/running labels');
      assert.equal(agreed.byokOpen, false);
      assert.equal(agreed.cacheOpen, false, 'cache drawer collapsed by default');
      assert.equal(agreed.switchHidden, true);
      const cfg2 = await options.evaluate(`${storageGet('config')}.then((s) => ({ engine: s.config.engine, consent: typeof s.config.hostedConsent, declined: s.config.hostedDeclined }))`);
      assert.deepEqual(cfg2, { engine: 'hosted', consent: 'number', declined: null });

      // Quota meter: percent used, live from /v1/quota.
      const meter = await options.waitFor(`(() => {
        const t = $('quotaSummaryText').textContent;
        const bar = $('quotaProgressBar');
        return /^已用 \\d+%$/.test(t) ? { t, role: bar.getAttribute('role'), now: bar.getAttribute('aria-valuenow'), max: bar.getAttribute('aria-valuemax') } : null;
      })()`, { timeout: 30000, interval: 250, label: 'live quota meter' });
      assert.equal(meter.role, 'progressbar');
      assert.equal(meter.max, '100');
      assert.equal(meter.t, '已用 ' + meter.now + '%');
      t.diagnostic('live quota: ' + meter.t);

      // Click 測試連線 against live https://multisub-api.ncchen99.workers.dev/v1/test
      await options.click('#hostedTestBtn');
      const testRes = await options.waitFor(`(() => {
        const box = document.getElementById('toast');
        if (box.hidden || box.dataset.kind === 'info') return null;
        return { cls: box.dataset.kind, text: box.textContent.trim(), role: box.getAttribute('role') };
      })()`, { timeout: 45000, interval: 250, label: 'live hosted test result' });
      assert.equal(testRes.cls, 'ok', 'live /v1/test failed: ' + testRes.text);
      assert.equal(testRes.role, 'status', 'result is a status toast');
      await options.evaluate(`clearTimeout(toastState.timer)`);
      await options.shot('04b-toast-test-ok', { width: 1280, height: 900 });
      await options.shot('04c-toast-test-ok-dark', { width: 1280, height: 900, dark: true });
      await options.evaluate(`armToast(1600)`);
      await options.waitFor(`document.getElementById('toast').hidden || null`, { timeout: 6000, interval: 100, label: 'toast leaves on its own' });
      const m = /^連線正常（(\d+) ms，試譯「([\s\S]+)」）$/.exec(testRes.text);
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
    // a2) Subtitle mode picker + custom dropdowns (keyboard, ARIA)
    // -----------------------------------------------------------------------
    await step('a2) options#general: three-way mode picker and keyboard-driven custom dropdowns', { needs: ['extension', 'hosted'] }, async () => {
      current = options;
      const modes = await options.evaluate(`[...document.querySelectorAll('#genMode [role=radio]')].map((b) => ({
        id: b.dataset.mode, title: b.querySelector('.mode-title').textContent, on: b.getAttribute('aria-checked'), preview: !!b.querySelector('.mode-screen')
      }))`);
      assert.deepEqual(modes.map((m) => m.id), ['netflix', 'translate', 'annotate']);
      assert.deepEqual(modes.map((m) => m.title), ['Netflix 雙語', 'AI 翻譯', '生字標註']);
      assert.ok(modes.every((m) => m.preview), 'each option has a subtitle preview');
      assert.equal(modes.find((m) => m.on === 'true').id, 'netflix');
      assert.equal(await options.evaluate(`document.querySelectorAll('select:not(.ms-native)').length`), 0, 'no native <select> is visible');
      assert.equal(await options.evaluate(`$('genLevelRow').hidden`), true, 'level row only for annotate');
      await options.shot('05-mode-picker', { width: 1280, height: 900 });

      await options.click('#genMode [data-mode="translate"]');
      await options.waitFor(`${storageGet('settings')}.then((s) => s.settings && s.settings.mode === 'translate')`, { label: 'translate saved' });
      // Arrow keys move and select (radio group).
      await options.press('ArrowRight');
      await options.waitFor(`document.activeElement.dataset.mode === 'annotate' && document.activeElement.getAttribute('aria-checked') === 'true' && !$('genLevelRow').hidden`, { label: 'arrow → annotate' });
      await options.waitFor(`${storageGet('settings')}.then((s) => s.settings.mode === 'annotate')`, { label: 'annotate saved' });

      // Custom dropdown: combobox + listbox, ↓ opens, ↓ moves, Enter picks, Esc cancels.
      const combo = '#genAnnotateLevel-combo';
      const aria = await options.evaluate(`(() => {
        const c = document.querySelector(${JSON.stringify(combo)});
        const list = document.getElementById(c.getAttribute('aria-controls'));
        const label = document.getElementById(c.getAttribute('aria-labelledby'));
        return { role: c.getAttribute('role'), popup: c.getAttribute('aria-haspopup'), expanded: c.getAttribute('aria-expanded'),
          listRole: list.getAttribute('role'), options: list.querySelectorAll('[role=option]').length, label: label && label.textContent, value: c.textContent.trim() };
      })()`);
      assert.deepEqual(aria, { role: 'combobox', popup: 'listbox', expanded: 'false', listRole: 'listbox', options: 4, label: '難字程度', value: 'B1 中級' });
      await options.evaluate(`document.querySelector(${JSON.stringify(combo)}).focus()`);
      await options.press('ArrowDown');
      const opened = await options.waitFor(`(() => {
        const c = document.querySelector(${JSON.stringify(combo)});
        if (c.getAttribute('aria-expanded') !== 'true') return null;
        const active = document.getElementById(c.getAttribute('aria-activedescendant'));
        return { active: active && active.textContent, selected: active && active.getAttribute('aria-selected'), focus: document.activeElement === c };
      })()`, { label: 'listbox opened' });
      assert.deepEqual(opened, { active: 'B1 中級', selected: 'true', focus: true });
      await options.press('ArrowDown');
      await options.shot('06-dropdown-open', { width: 1280, height: 900 });
      await options.shot('06b-dropdown-open-dark', { width: 1280, height: 900, dark: true });
      await options.press('Enter');
      await options.waitFor(`document.querySelector(${JSON.stringify(combo)}).getAttribute('aria-expanded') === 'false' && $('genAnnotateLevel').value === 'B2'`, { label: 'Enter picks B2' });
      await options.waitFor(`${storageGet('settings')}.then((s) => s.settings.annotateLevel === 'B2')`, { label: 'B2 saved' });
      await options.press('ArrowDown');
      await options.press('End');
      await options.press('Escape');
      await options.waitFor(`document.querySelector(${JSON.stringify(combo)}).getAttribute('aria-expanded') === 'false' && $('genAnnotateLevel').value === 'B2'`, { label: 'Esc closes without changing' });
      // Mouse still works, and a programmatic value set updates the label.
      await options.click('#genTargetLang-combo');
      await options.waitFor(`$('genTargetLang-combo').getAttribute('aria-expanded') === 'true'`, { label: 'click opens' });
      await options.press('Escape');
      await options.evaluate(`$('genAnnotateLevel').value = 'C1'`);
      assert.equal(await options.evaluate(`$('genAnnotateLevel-combo').textContent.trim()`), 'C1 高級');
      await options.evaluate(`$('genAnnotateLevel').value = 'B2'`);

      // Back to Netflix mode for the steps that follow.
      await options.click('#genMode [data-mode="netflix"]');
      await options.waitFor(`${storageGet('settings')}.then((s) => s.settings.mode === 'netflix')`, { label: 'netflix saved' });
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
      // US$0 is right when the server answered from its shared cache (the
      // sentence then says why); anything else keeps enough digits to read.
      assert.match(about.costText, /^(US\$0（NT\$0）|(不到 )?US\$\d+\.\d{2,4}（.+）)$/, 'cost shown in USD: ' + about.costText);
      if (about.costText.startsWith('US$0（')) assert.match(about.sentence, /共用結果|為 US\$0/, about.sentence);
      assert.match(about.sentence, /MultiSub 免費 AI 已為你處理了/, about.sentence);
      assert.equal(about.supportHref, EXPECTED_SUPPORT_URL);
      assert.equal(about.supportTarget, '_blank');
      assert.match(about.supportRel, /noopener/);
      assert.equal(about.version, 'v' + VERSION);
      t.diagnostic('about stats: ' + about.linesText + ', ' + about.epsText + ', ' + about.costText);
    });

    // -----------------------------------------------------------------------
    // c) Minimalist Popup: 3 modes + Free AI quota chip + prefs sync
    // -----------------------------------------------------------------------
    await step('c) popup: flat layout, 3 modes, quota meter (graphite → amber → red at 100%), no ready label, syncs with options', { needs: ['extension', 'hosted'] }, async () => {
      const popup = current = await browser.openPage(browser.url('popup.html'), 'popup');
      await popup.evaluate(`document.body.style.width = '332px'`);
      await popup.waitFor(`!document.body.classList.contains('loading') && document.querySelectorAll('#modeSwitch [role=radio]').length === 3`, { label: 'popup ready' });
      const modes = await popup.evaluate(`[...document.querySelectorAll('#modeSwitch [role=radio]')].map((b) => ({ id: b.dataset.mode, text: b.textContent, on: b.getAttribute('aria-checked') }))`);
      assert.deepEqual(modes.map((m) => m.text), ['Netflix 字幕', 'AI 翻譯', '生字標註']);
      assert.equal(modes.find((m) => m.id === 'netflix').on, 'true', 'Netflix mode is the default');

      const meter = await popup.waitFor(`(() => {
        const box = $('quotaMeter');
        const bar = $('quotaMeterBar');
        return !box.hidden && /^已用 \\d+%$/.test($('quotaMeterText').textContent)
          ? { text: $('quotaMeterText').textContent, role: bar.getAttribute('role'), now: bar.getAttribute('aria-valuenow'), full: box.classList.contains('full') } : null;
      })()`, { timeout: 15000, label: 'popup quota meter' });
      assert.equal(meter.role, 'progressbar');
      assert.equal(meter.text, '已用 ' + meter.now + '%');
      t.diagnostic('popup quota meter: ' + meter.text);
      const quiet = await popup.evaluate(`({
        body: document.body.innerText,
        pill: !!document.getElementById('headerPill'),
        status: getComputedStyle(document.querySelector('.status-line')).display,
        alerts: [...document.querySelectorAll('.alert')].filter((a) => !a.hidden).length,
        merged: !!document.getElementById('mergedMode'), drag: !!document.getElementById('dragMode'),
        cards: document.querySelectorAll('.card').length,
        nativeSelects: document.querySelectorAll('select:not(.ms-native)').length
      })`);
      assert.ok(!/已就緒/.test(quiet.body), 'no 已就緒 label');
      assert.equal(quiet.pill, false);
      assert.equal(quiet.status, 'none', 'no status line while nothing needs saying');
      assert.equal(quiet.alerts, 0, 'no alert while everything works');
      assert.equal(quiet.merged || quiet.drag, false, 'merged/drag settings removed');
      assert.equal(quiet.cards, 0, 'single-layer layout');
      assert.equal(quiet.nativeSelects, 0);
      await popup.shot('07-popup', { width: 332, height: 520 });
      await popup.shot('07b-popup-dark', { width: 332, height: 520, dark: true });

      // Size & position: sliders with a live preview.
      await popup.click('#displaySettings > summary');
      await popup.waitFor(`$('displaySettings').open`, { label: 'display settings open' });
      await popup.evaluate(`(() => { const r = $('fontScale'); r.value = '1.5'; r.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await popup.evaluate(`(() => { const r = $('bottomOffset'); r.value = '25'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      const display = await popup.waitFor(`(() => {
        const l = $('displayPreviewLines');
        return $('fontScaleValue').textContent === '150%' && $('bottomOffsetValue').textContent === '25%'
          ? { size: l.style.fontSize, bottom: l.style.bottom } : null;
      })()`, { label: 'display preview follows sliders' });
      assert.deepEqual(display, { size: '16.5px', bottom: '25%' });
      await popup.waitFor(`${storageGet('settings')}.then((s) => s.settings && s.settings.fontScale === 1.5 && s.settings.bottomOffset === 25)`, { label: 'display saved' });
      await popup.shot('08-popup-size-position', { width: 332, height: 640 });
      await popup.click('#resetDisplay');
      await popup.waitFor(`${storageGet('settings')}.then((s) => s.settings.fontScale === 1 && s.settings.bottomOffset === 10)`, { label: 'display reset' });
      await popup.click('#displaySettings > summary');

      // 100% used turns the meter red; the 「用完」 alert waits for a real refusal.
      // Pin the quota (the popup's own refresh would overwrite it) and the light theme for the colour checks.
      await popup.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      const full = await popup.evaluate(`(() => {
        let pinned = Object.assign({}, view.quota, { limit: 6, remaining: 0, used: 6 });
        Object.defineProperty(view, 'quota', { configurable: true, get: () => pinned, set: () => {} });
        window.__pinQuota = (q) => { pinned = Object.assign({}, pinned, q); };
        renderQuotaChip();
        const box = $('quotaMeter');
        return { text: $('quotaMeterText').textContent, now: $('quotaMeterBar').getAttribute('aria-valuenow'), full: box.classList.contains('full'),
          alert: !$('quotaExceededBanner').hidden };
      })()`);
      assert.deepEqual({ text: full.text, now: full.now, full: full.full, alert: full.alert }, { text: '已用 100%', now: '100', full: true, alert: false });
      await popup.waitFor(`getComputedStyle($('quotaMeterFill')).backgroundColor === 'rgb(216, 31, 42)'`, { label: 'brand red at 100%' });
      await popup.shot('09-popup-quota-full', { width: 332, height: 520 });
      await popup.shot('09b-popup-quota-full-dark', { width: 332, height: 520, dark: true });
      await popup.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      const refused = await popup.evaluate(`(() => {
        view.status = { onWatchPage: true, status: 'error', errorCode: 'quota-exceeded' };
        renderQuotaChip();
        return !$('quotaExceededBanner').hidden;
      })()`);
      assert.equal(refused, true, 'alert once a job is actually refused');
      const partial = await popup.evaluate(`(() => {
        view.status = null;
        window.__pinQuota({ limit: 6, remaining: 4, used: 2 });
        renderQuotaChip();
        return { text: $('quotaMeterText').textContent, full: $('quotaMeter').classList.contains('full'), alert: !$('quotaExceededBanner').hidden };
      })()`);
      assert.deepEqual(partial, { text: '已用 33%', full: false, alert: false });
      await popup.waitFor(`getComputedStyle($('quotaMeterFill')).backgroundColor === 'rgb(87, 87, 95)'`, { label: 'graphite with room left' });
      const low = await popup.evaluate(`(() => {
        window.__pinQuota({ limit: 6, remaining: 2, used: 4 });
        renderQuotaChip();
        return { text: $('quotaMeterText').textContent, low: $('quotaMeter').classList.contains('low') };
      })()`);
      assert.deepEqual(low, { text: '已用 67%', low: true });
      await popup.waitFor(`getComputedStyle($('quotaMeterFill')).backgroundColor === 'rgb(180, 83, 9)'`, { label: 'amber from two thirds' });
      await popup.shot('09c-popup-quota-partial', { width: 332, height: 520 });
      await popup.send('Emulation.setEmulatedMedia', { features: [] });

      // Level selector hidden unless annotate mode
      assert.equal(await popup.evaluate(`$('levelField').hidden`), true);
      await popup.click('#modeSwitch [data-mode="annotate"]');
      await popup.waitFor(`!$('levelField').hidden`, { label: 'level selector visible in annotate mode' });

      await popup.click('#modeSwitch [data-mode="translate"]');
      const prefs = await popup.waitFor(`${storageGet(['settings', 'config'])}.then((s) => s.settings && s.settings.mode === 'translate' && s.config.prefs && s.config.prefs.mode === 'translate' ? { mode: s.settings.mode, at: s.config.prefs.updatedAt } : null)`, { label: 'mode persisted' });
      assert.ok(prefs.at > 0);
      await options.waitFor(`document.querySelector('#genMode [data-mode="translate"]').getAttribute('aria-checked') === 'true'`, { label: 'options page synced' });

      const popupCsp = await popup.evaluate('window.__e2eCsp || []');
      assert.deepEqual(popupCsp, [], 'no CSP violations on popup.html');
      await browser.cdp.send('Target.closeTarget', { targetId: popup.targetId });
      current = options;
    });

    // -----------------------------------------------------------------------
    // d) Minimalist #styles: 5 presets + collapsed #advancedStyles
    // -----------------------------------------------------------------------
    await step('d) options#styles: 5 visual presets + collapsed advanced styles persist', { needs: ['extension'] }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#styles'`);
      await options.waitFor(`!document.getElementById('panel-styles').hidden`, { label: 'styles panel' });

      const initStyles = await options.evaluate(`({
        presets: [...document.querySelectorAll('#stylePresets .preset-card')].map((b) => b.dataset.preset),
        advOpen: $('advancedStyles').open,
        color: getComputedStyle($('previewLinePrimary')).color,
        bold: $('styleBold').checked
      })`);
      assert.deepEqual(initStyles.presets, ['netflix', 'classic', 'minimal', 'cinema', 'focus']);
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
    // e) 自備金鑰 flow (when ANTHROPIC_API_KEY is available)
    // -----------------------------------------------------------------------
    await step('e) options#general: 自備金鑰 option configures real Anthropic BYOK', { needs: ['extension'], provides: 'byok' }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#general'`);
      await options.waitFor(`!document.getElementById('panel-general').hidden`, { label: 'general panel' });

      if (!apiKey) {
        t.diagnostic('ANTHROPIC_API_KEY not set; verifying the BYOK option opens cleanly and continuing on hosted AI');
        await options.click('#engineOptByok');
        await options.waitFor(`!$('byokPanel').hidden`, { label: 'BYOK panel shown' });
        assert.equal(await options.evaluate(`$('aiProvider').value`), 'anthropic');
        return;
      }

      await options.click('#engineOptByok');
      await options.waitFor(`!$('byokPanel').hidden && $('engineOptByok').getAttribute('aria-checked') === 'true'`, { label: 'BYOK panel shown' });
      assert.equal(await options.evaluate(`$('aiProvider-combo').textContent.trim()`), 'Anthropic Claude', 'custom dropdown shows the provider');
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
        const box = document.getElementById('toast');
        if (box.hidden || box.dataset.kind === 'info') return null;
        return { cls: box.dataset.kind, text: box.textContent.trim(), role: box.getAttribute('role') };
      })()`, { timeout: 90000, interval: 250, label: 'BYOK test result' });
      assert.equal(result.cls, 'ok', 'BYOK test failed: ' + result.text);
      const m = /^連線正常，已儲存（(\d+) ms，試譯「([\s\S]+)」）$/.exec(result.text);
      assert.ok(m, 'latency + sample shown: ' + result.text);
      assert.match(m[2], CJK, 'sample is a Chinese translation');
      t.diagnostic('BYOK engine test: ' + m[1] + ' ms → 「' + m[2] + '」');

      await options.waitFor(`!$('byokActiveBadge').hidden && $('hostedActiveBadge').hidden && $('engineStatusPill').hidden`, { label: 'BYOK in use, no status pill' });

      const ui = await options.evaluate(`({
        key: $('aiApiKey').value,
        body: document.body.innerText,
        hint: $('savedKeyHint').hidden ? '' : $('savedKeyHint').textContent,
        remove: !$('removeKeyBtn').hidden,
        hostedTile: $('engineOptHosted').getAttribute('aria-disabled')
      })`);
      assert.equal(ui.key, '', 'key field cleared after saving');
      assert.ok(!ui.body.includes(apiKey), 'key never rendered');
      assert.match(ui.hint, /已儲存 Anthropic Claude 的 API Key/);
      assert.equal(ui.remove, true);
      assert.equal(ui.hostedTile, 'false', 'built-in option stays available after consenting');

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
        const card = [...document.querySelectorAll('.cache-series')].find((c) => c.querySelector('.cache-series-head').textContent === ${JSON.stringify(SERIES)});
        if (!card) return null;
        const r = [...card.querySelectorAll('.cache-row')].find((x) => x.querySelector('.cache-row-title').textContent === 'Pilot');
        if (!r) return null;
        r.querySelector('button').setAttribute('data-e2e', 'delete-pilot');
        return { meta: r.querySelector('.cache-row-meta').textContent, summary: $('cacheSummary').textContent, clearAll: !$('clearAllCacheBtn').disabled };
      })()`, { label: 'cache row inside #advancedCache' });
      assert.match(row.meta, /英文 → 繁體中文/);
      assert.match(row.meta, /6 句/);
      assert.match(row.summary, /^共 1 筆/);
      assert.equal(row.clearAll, true);

      await options.click('[data-e2e="delete-pilot"]');
      await options.waitFor(`!document.querySelector('.cache-row') && !$('cacheEmptyState').hidden && $('cacheSummaryPill').textContent === '0 筆'`, { label: 'cache emptied' });

      // Back to the built-in AI if BYOK is in use: pick the option, then 改用內建 AI.
      if (await options.evaluate(`!$('byokActiveBadge').hidden`)) {
        await options.click('#engineOptHosted');
        await options.waitFor(`!$('hostedPanel').hidden && !$('switchToHostedBtn').hidden`, { label: 'switch button shown' });
        await options.click('#switchToHostedBtn');
        await options.waitFor(`!$('hostedActiveBadge').hidden && $('switchToHostedBtn').hidden && $('engineStatusPill').hidden`, { label: 'switched back to hosted' });
      }
    });

    await step('i2) screenshots of the settings page (light + dark)', { needs: ['extension'] }, async () => {
      if (!SHOTS) return;
      current = options;
      await options.evaluate(`location.hash = '#general'`);
      await options.waitFor(`!document.getElementById('panel-general').hidden`, { label: 'general panel' });
      await options.evaluate(`window.scrollTo(0, 0)`);
      await options.shot('01-settings-general', { full: true, width: 1280, height: 900 });
      await options.shot('01b-settings-general-dark', { full: true, width: 1280, height: 900, dark: true });
      await options.evaluate(`location.hash = '#styles'`);
      await options.waitFor(`!document.getElementById('panel-styles').hidden`, { label: 'styles panel' });
      await options.shot('02-settings-styles', { full: true, width: 1280, height: 900 });
      await options.evaluate(`location.hash = '#vocab'`);
      await options.waitFor(`!document.getElementById('panel-vocab').hidden`, { label: 'vocab panel' });
      await options.shot('02b-settings-vocab', { full: true, width: 1280, height: 900 });
      await options.shot('02c-settings-vocab-dark', { full: true, width: 1280, height: 900, dark: true });
      await options.evaluate(`location.hash = '#about'`);
      await options.waitFor(`!document.getElementById('panel-about').hidden`, { label: 'about panel' });
      await options.shot('02d-settings-about', { full: true, width: 1280, height: 900 });
      await options.evaluate(`location.hash = '#general'`);
      await options.shot('10-settings-narrow', { full: true, width: 420, height: 900 });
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
