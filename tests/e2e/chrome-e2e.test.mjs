// Real Chrome end-to-end suite for MultiSub for Chrome.
//
//   node tests/e2e/chrome-e2e.test.mjs
//
// Zero dependencies: Node 24's built-in WebSocket speaks the Chrome DevTools
// Protocol to a real Google Chrome with the unpacked extension loaded, and
// every AI call goes to the REAL Anthropic API with the key from
// $ANTHROPIC_API_KEY or /Users/ncchen/Documents/Multisub/.env.
//
// Environment:
//   CHROME_PATH        Chrome binary (default: /Applications/Google Chrome.app/…)
//   ANTHROPIC_API_KEY  API key (default: read from the .env above)
//   E2E_HEADED=1       show the browser window (default: --headless=new)
//   E2E_KEEP_PROFILE=1 keep the temp profile for debugging
//
// Loading the extension: branded Google Chrome ignores --load-extension
// since Chrome 137, so the flag is passed for builds that still honour it
// and, when no MultiSub service worker shows up, the extension is installed
// through CDP's Extensions.loadUnpacked over --remote-debugging-pipe (which
// needs --enable-unsafe-extension-debugging). Everything else runs over the
// browser's WebSocket endpoint (--remote-debugging-port=0).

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
const MOVIE_ID = 'e2e-81234567';
const VOCAB_MOVIE_ID = 'e2e-vocab-1';
const SERIES = 'MultiSub E2E';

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
  // The fixture has 5 cues; a 6th (no official line) checks that lines
  // without a reference are translated too.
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
    this.cdp = null; // main (WebSocket) connection
    this.pipe = null; // --remote-debugging-pipe connection
    this.extensionId = null;
    this.loadedVia = null;
    this.swErrors = [];
  }

  async launch() {
    const headed = process.env.E2E_HEADED === '1';
    const args = [
      '--user-data-dir=' + this.profile,
      '--remote-debugging-port=0',
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      // Honoured by Chromium/older Chrome only. Deliberately no
      // --disable-extensions-except: in current Chrome it blocks the
      // CDP-installed copy (ERR_BLOCKED_BY_CLIENT).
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
    if (wsURL) {
      this.cdp = await CDP.overWebSocket(wsURL);
    } else {
      // No HTTP endpoint (shouldn't happen): run everything over the pipe.
      this.cdp = this.pipe;
    }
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

  /** Finds the MultiSub service worker; installs the extension through CDP when the flag was ignored. */
  async ensureExtension() {
    const expectedId = unpackedExtensionId(fs.realpathSync(EXT_DIR));
    const ourManifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
    const checked = new Map(); // targetId -> Session | false
    // Chrome's own component extensions run service workers too: a worker is
    // ours only if its manifest is our manifest.
    const findWorker = async (id) => {
      for (const t of await this.targets()) {
        if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
        if (id && new URL(t.url).host !== id) continue;
        if (!checked.has(t.targetId)) {
          // A worker that is still starting can fail to answer: only a
          // definite manifest mismatch is remembered, errors are retried.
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
      // An MV3 worker starts on demand: an extension page messaging it wakes it.
      let waker = null;
      try {
        const { targetId } = await this.cdp.send('Target.createTarget', { url: 'chrome-extension://' + res.id + '/popup.html' });
        waker = targetId;
      } catch { /* the worker may come up on its own */ }
      const until2 = Date.now() + 15000;
      while (!found && Date.now() < until2) {
        found = await findWorker(res.id);
        if (!found) await sleep(250);
      }
      if (!found) {
        const list = (await this.targets()).map((t) => t.type + ' ' + t.url).join('\n  ');
        let probe = '';
        if (waker) {
          try {
            const s = await this.attach(waker, 'waker');
            probe = JSON.stringify(await s.evaluate(`(async () => {
              const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : null;
              let ping;
              try { ping = await chrome.runtime.sendMessage({ type: 'ping-native' }); } catch (e) { ping = 'error: ' + e.message; }
              return {
                href: location.href, title: document.title, runtime: typeof (globalThis.chrome && chrome.runtime && chrome.runtime.id),
                text: document.body ? document.body.innerText.slice(0, 200) : null, ping,
                regs: regs && regs.map((r) => ({ scope: r.scope, active: r.active && r.active.state, installing: !!r.installing, waiting: !!r.waiting }))
              };
            })()`));
          } catch (e) { probe = 'probe failed: ' + e.message; }
        }
        throw new Error('Extension ' + res.id + ' installed but its service worker never showed up.\n  page probe: ' + probe +
          '\n  last worker probe error: ' + (this.lastProbeError || '-') + '\n  targets:\n  ' + list);
      }
      if (waker) await this.cdp.send('Target.closeTarget', { targetId: waker }).catch(() => {});
    }
    this.extensionId = new URL(found.target.url).host;
    this.expectedId = expectedId;
    this.worker = found.session;
    this.worker.label = 'service worker';
    // Collect every error the service worker reports from now on.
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

  /** Opens a new tab at `url` and waits for its document to finish loading. */
  async openPage(url, label) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const s = await this.attach(targetId, label || url);
    await s.send('Page.enable');
    await s.send('Runtime.enable');
    await s.send('Page.navigate', { url });
    await s.waitFor(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, { timeout: 20000, label: 'load ' + url });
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

/** Runs a port job from an extension page, the way content.js does. */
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
const skip = !chromePath ? 'Google Chrome not found (set CHROME_PATH)'
  : !apiKey ? 'no ANTHROPIC_API_KEY (env or ' + ENV_FILE + ')' : false;

test('MultiSub in real Chrome against the real Anthropic API', { skip, timeout: 15 * 60 * 1000 }, async (t) => {
  const browser = new Browser(chromePath);
  let options = null; // the options.html tab, reused across steps
  let current = null; // page to screenshot when a step fails
  const cleanup = async () => { await browser.close(); };
  process.once('SIGINT', () => { cleanup().finally(() => process.exit(130)); });

  // Steps record what they provide; a step whose prerequisite failed is
  // skipped instead of failing with a confusing follow-on error.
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

    await step('extension loads with its service worker', { provides: 'extension' }, async () => {
      const id = await browser.ensureExtension();
      t.diagnostic('extension ' + id + ' loaded via ' + browser.loadedVia);
      assert.match(id, /^[a-p]{32}$/);
      assert.equal(id, browser.expectedId, 'unpacked extension id derives from its path');
      const manifest = await browser.worker.evaluate('chrome.runtime.getManifest()');
      assert.equal(manifest.name, 'MultiSub');
      assert.equal(manifest.manifest_version, 3);
      const ready = await browser.worker.evaluate('globalThis.__multisubBackgroundReady === true && typeof MSTranslator === "object" && typeof MSVocab === "object"');
      assert.equal(ready, true, 'background.js ran to completion (all importScripts loaded)');
    });

    // -----------------------------------------------------------------------
    // a) AI engine: real key, consent, 測試並儲存
    // -----------------------------------------------------------------------
    await step('a) options#general: test & save the real Anthropic key', { needs: ['extension'], provides: 'engine' }, async () => {
      options = current = await browser.openPage(browser.url('options.html#general'), 'options');
      await options.waitFor(`!document.getElementById('panel-general').hidden && document.getElementById('engineStatusText').textContent !== '載入中…'`, { label: 'general panel' });
      const before = await options.evaluate(`({ provider: $('aiProvider').value, model: $('aiModelSelect').value, pill: $('engineStatusText').textContent, consent: $('aiConsentCheck').checked })`);
      assert.equal(before.provider, 'anthropic');
      assert.equal(before.model, 'claude-haiku-5-5');
      assert.equal(before.pill, '尚未設定 AI 引擎');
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
      })()`, { timeout: 90000, interval: 250, label: 'test result' });
      assert.equal(result.cls, 'result-box ok', 'test failed: ' + result.text);
      const m = /回應時間 (\d+) ms，試譯：「([\s\S]+)」/.exec(result.text);
      assert.ok(m, 'latency + sample shown: ' + result.text);
      assert.ok(Number(m[1]) > 0, 'latency in ms');
      assert.match(m[2], CJK, 'sample is a Chinese translation');
      t.diagnostic('engine test: ' + m[1] + ' ms → 「' + m[2] + '」');

      const pill = await options.waitFor(`$('engineStatusPill').className === 'status-pill ok' && $('engineStatusText').textContent`, { label: 'ready pill' });
      assert.match(pill, /^就緒：Anthropic Claude · claude-haiku-5-5$/);

      const ui = await options.evaluate(`({ key: $('aiApiKey').value, body: document.body.innerText, hint: $('savedKeyHint').hidden ? '' : $('savedKeyHint').textContent, remove: !$('removeKeyBtn').hidden })`);
      assert.equal(ui.key, '', 'key field cleared after saving');
      assert.ok(!ui.body.includes(apiKey), 'key never rendered');
      assert.match(ui.hint, /已儲存 Anthropic Claude 的 API Key/);
      assert.equal(ui.remove, true);

      const stored = await options.evaluate(`${storageGet(['config', 'secrets'])}.then((s) => ({
        provider: s.config.cloud.provider, model: s.config.cloud.model,
        consent: typeof s.config.cloudConsent.anthropic, keySaved: s.secrets.anthropic === ${JSON.stringify(apiKey)}
      }))`);
      assert.deepEqual(stored, { provider: 'anthropic', model: 'claude-haiku-5-5', consent: 'number', keySaved: true });
    });

    // -----------------------------------------------------------------------
    // b) Subtitle styles
    // -----------------------------------------------------------------------
    await step('b) options#styles: color + bold update the live preview and persist', { needs: ['extension'] }, async () => {
      if (!options) options = await browser.openPage(browser.url('options.html#styles'), 'options');
      current = options;
      await options.evaluate(`location.hash = '#styles'`);
      await options.waitFor(`!document.getElementById('panel-styles').hidden`, { label: 'styles panel' });
      const before = await options.evaluate(`({ color: getComputedStyle($('previewLinePrimary')).color, weight: getComputedStyle($('previewLinePrimary')).fontWeight, bold: $('styleBold').checked })`);
      assert.equal(before.color, 'rgb(255, 255, 255)');
      assert.equal(before.bold, false);

      // A color picker commits by firing `input` on the <input type=color>.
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

      // A fresh page load restores the saved styles.
      const fresh = current = await browser.openPage(browser.url('options.html#styles'), 'options (reload)');
      const restored = await fresh.waitFor(`$('styleTextColorHex').textContent === '#FFCC00' && ({ bold: $('styleBold').checked, color: getComputedStyle($('previewLinePrimary')).color })`, { label: 'restored styles' });
      assert.deepEqual(restored, { bold: true, color: 'rgb(255, 204, 0)' });
      await browser.cdp.send('Target.closeTarget', { targetId: fresh.targetId });
      current = options;
    });

    // -----------------------------------------------------------------------
    // c) Popup
    // -----------------------------------------------------------------------
    await step('c) popup: three modes, switch to AI 翻譯, engine summary', { needs: ['extension', 'engine'] }, async () => {
      const popup = current = await browser.openPage(browser.url('popup.html'), 'popup');
      await popup.waitFor(`!document.body.classList.contains('loading') && document.querySelectorAll('#modeSwitch [role=radio]').length === 3`, { label: 'popup ready' });
      const modes = await popup.evaluate(`[...document.querySelectorAll('#modeSwitch [role=radio]')].map((b) => ({ id: b.dataset.mode, text: b.textContent, on: b.getAttribute('aria-checked') }))`);
      assert.deepEqual(modes.map((m) => m.text), ['Netflix 字幕', 'AI 翻譯', '生字標註']);
      assert.equal(modes.find((m) => m.id === 'netflix').on, 'true', 'Netflix mode is the default');
      assert.equal(await popup.evaluate(`$('engineCard').hidden`), true, 'no engine card in Netflix mode');

      await popup.click('#modeSwitch [data-mode="translate"]');
      const summary = await popup.waitFor(`(() => {
        const btn = document.querySelector('#modeSwitch [data-mode="translate"]');
        if (btn.getAttribute('aria-checked') !== 'true' || $('engineCard').hidden || $('engineSummary').hidden) return null;
        return { text: $('engineSummaryText').textContent, desc: $('modeDesc').textContent };
      })()`, { timeout: 15000, label: 'engine summary' });
      assert.match(summary.text, /^Anthropic Claude · claude-haiku-5-5$/);
      assert.equal(summary.desc, MS.modeById('translate').desc);

      const prefs = await popup.waitFor(`${storageGet(['settings', 'config'])}.then((s) => s.settings && s.settings.mode === 'translate' && s.config.prefs && s.config.prefs.mode === 'translate' ? { mode: s.settings.mode, at: s.config.prefs.updatedAt } : null)`, { label: 'mode persisted' });
      assert.ok(prefs.at > 0);
      // The options page follows along through storage.onChanged.
      await options.waitFor(`$('genMode').value === 'translate'`, { label: 'options page synced' });
      await browser.cdp.send('Target.closeTarget', { targetId: popup.targetId });
      current = options;
    });

    // -----------------------------------------------------------------------
    // d) Translate job over runtime.Port('multisub')
    // -----------------------------------------------------------------------
    await step('d) translate job: 6 cues with official references → real Chinese, cached', { needs: ['extension', 'engine'], provides: 'cached' }, async () => {
      current = options;
      const { cues, reference } = loadTranslateFixture();
      assert.equal(cues.length, 6);
      assert.equal(reference.filter(Boolean).length, 5);
      const lines = cues.map((c) => c.text);
      const job = {
        type: 'job', kind: 'translate', movieId: MOVIE_ID, targetLang: 'zh-TW', sourceLang: 'en',
        lines, referenceLines: reference, starts: cues.map((c) => c.start), startIndex: 0
      };
      const title = { type: 'episode-title', movieId: MOVIE_ID, targetLang: 'zh-TW', sourceLang: 'en', seriesTitle: SERIES, episodeTitle: 'Pilot', seasonNumber: 1 };
      const { result, received } = await options.evaluate(portJobExpression([title, job], 120000), 130000);
      assert.equal(result.type, 'done', 'job ended with ' + JSON.stringify(result));
      assert.ok(!result.partial, 'no missing lines');
      assert.ok(received.some((m) => m.type === 'progress'), 'progress messages');
      const items = itemsFromProgress(received, lines.length);
      items.forEach((tr, i) => {
        assert.equal(typeof tr, 'string', 'line ' + (i + 1) + ' translated');
        assert.ok(tr.trim().length > 0, 'line ' + (i + 1) + ' non-empty');
        assert.match(tr, CJK, 'line ' + (i + 1) + ' is Chinese: ' + tr);
        assert.notEqual(tr, lines[i]);
      });
      t.diagnostic('translations: ' + items.map((x, i) => lines[i].replace(/\n/g, ' / ') + ' → ' + x.replace(/\n/g, ' / ')).join(' | '));

      const cached = await options.evaluate(`${storageGet(MS.translateKey(MOVIE_ID, 'zh-TW', 'en'))}.then((s) => s[${JSON.stringify(MS.translateKey(MOVIE_ID, 'zh-TW', 'en'))}])`);
      assert.ok(cached, 'cache entry written');
      assert.equal(cached.v, 1);
      assert.deepEqual(cached.translations, items, 'cache holds exactly what was delivered');

      // Asking again is answered from the cache.
      const again = await options.evaluate(portJobExpression([job], 20000), 30000);
      assert.equal(again.result.type, 'done');
      assert.equal(again.result.fromCache, true);
    });

    // -----------------------------------------------------------------------
    // e) Annotate job
    // -----------------------------------------------------------------------
    await step('e) annotate job: B2/C1 words get valid glosses', { needs: ['extension', 'engine'] }, async () => {
      current = options;
      const lines = [
        'She was reluctant to admit how meticulous the audit had been.',
        'The evidence is ambiguous, so we have to scrutinize every alibi.',
        "Don't jeopardize the whole operation over a hunch.",
        'Welcome back to the laboratory.'
      ];
      const job = { type: 'job', kind: 'annotate', movieId: MOVIE_ID, targetLang: 'zh-TW', sourceLang: 'en', level: 'B1', lines, starts: [0, 4, 8, 12], startIndex: 0 };
      const { result, received } = await options.evaluate(portJobExpression([job], 120000), 130000);
      assert.equal(result.type, 'done', 'job ended with ' + JSON.stringify(result));
      const items = itemsFromProgress(received, lines.length);
      assert.ok(Array.isArray(items) && items.length === lines.length);
      let total = 0;
      items.forEach((anns, i) => {
        assert.ok(Array.isArray(anns), 'line ' + (i + 1) + ' has an annotations array');
        assert.ok(anns.length <= 2, 'at most 2 glosses per line');
        for (const a of anns) {
          assert.equal(typeof a.term, 'string');
          assert.equal(typeof a.gloss, 'string');
          assert.ok(a.term.trim() && a.gloss.trim());
          assert.ok(MS.findTerm(lines[i], a.term), '"' + a.term + '" occurs in line ' + (i + 1));
          assert.match(a.gloss, CJK, 'gloss is Chinese: ' + a.gloss);
          assert.ok([...a.gloss].length <= 12, 'gloss is short: ' + a.gloss);
          total++;
        }
      });
      assert.ok(total >= 2, 'the hard lines got glosses (' + total + ')');
      t.diagnostic('annotations: ' + JSON.stringify(items));
      const cached = await options.evaluate(`${storageGet(MS.annotateKey(MOVIE_ID, 'zh-TW', 'en'))}.then((s) => s[${JSON.stringify(MS.annotateKey(MOVIE_ID, 'zh-TW', 'en'))}])`);
      assert.equal(cached.level, 'B1');
      assert.deepEqual(cached.annotations, items);
    });

    // -----------------------------------------------------------------------
    // f) Vocabulary extraction → options#vocab
    // -----------------------------------------------------------------------
    await step('f) organize-vocab → vocab-status done → word cards in options#vocab', { needs: ['extension', 'engine'] }, async () => {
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
      const payload = { movieId: VOCAB_MOVIE_ID, seriesTitle: SERIES, episodeTitle: 'Vocab Episode', seasonNumber: 1, sourceLang: 'en', targetLang: 'zh-TW', lines };
      const res = await options.evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'organize-vocab', payload })})`);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.ok(['queued', 'running'].includes(res.state), 'accepted: ' + res.state);

      const seen = new Set();
      const until = Date.now() + 150000;
      let status;
      for (;;) {
        status = await options.evaluate(`chrome.runtime.sendMessage({ type: 'vocab-status', movieId: ${JSON.stringify(VOCAB_MOVIE_ID)} })`);
        seen.add(status.state);
        if (status.state === 'done' || status.state === 'failed') break;
        if (Date.now() > until) throw new Error('vocab-status stuck: ' + JSON.stringify(status));
        await sleep(1000);
      }
      assert.equal(status.state, 'done', 'vocab job: ' + JSON.stringify(status));
      assert.ok(status.wordCount >= 3, 'words: ' + status.wordCount);
      assert.equal(status.title, SERIES + ' - Vocab Episode');
      t.diagnostic('vocab-status states seen: ' + [...seen].join(' → ') + '; ' + status.wordCount + ' words');

      const file = await options.evaluate(`${storageGet('vocab:' + VOCAB_MOVIE_ID)}.then((s) => s[${JSON.stringify('vocab:' + VOCAB_MOVIE_ID)}])`);
      assert.equal(file.words.length, status.wordCount);
      for (const w of file.words) {
        assert.ok(w.word && w.lemma && w.translation && w.definitionEn, JSON.stringify(w));
        assert.match(w.cefr, /^(A1|A2|B1|B2|C1|C2)$/);
        assert.match(w.translation, CJK);
      }

      await options.evaluate(`location.hash = '#vocab'`);
      const dom = await options.waitFor(`(() => {
        if (document.getElementById('panel-vocab').hidden) return null;
        const cards = [...document.querySelectorAll('#vocabWordCards .word-card')];
        if (!cards.length) return null;
        return {
          series: [...document.querySelectorAll('#vocabEpisodeList .series-group-title')].map((n) => n.textContent),
          episodes: [...document.querySelectorAll('#vocabEpisodeList .episode-item-title')].map((n) => n.textContent),
          heading: $('vocabEpisodeHeading').textContent,
          cards: cards.map((c) => ({
            word: c.querySelector('.word-head').textContent,
            cefr: c.querySelector('.cefr-pill').textContent,
            cefrClass: c.querySelector('.cefr-pill').className,
            translation: c.querySelector('.word-translation').textContent,
            speak: !!c.querySelector('.word-card-tools .icon-btn') && c.querySelector('.word-card-tools .icon-btn').textContent
          })),
          filters: [...document.querySelectorAll('#vocabLevelFilters .pill-btn')].map((b) => b.textContent)
        };
      })()`, { timeout: 15000, label: 'vocab word cards' });
      assert.ok(dom.series.includes(SERIES), 'series group listed: ' + JSON.stringify(dom.series));
      assert.ok(dom.episodes.includes('Vocab Episode'));
      assert.equal(dom.heading, SERIES + ' - Vocab Episode');
      assert.equal(dom.cards.length, file.words.length);
      for (const c of dom.cards) {
        assert.match(c.cefr, /^(A1|A2|B1|B2|C1|C2)$/);
        assert.ok(c.cefrClass.includes('cefr-' + c.cefr), 'color-coded badge class');
        assert.match(c.translation, CJK);
        assert.equal(c.speak, '🔊 發音', 'pronunciation button');
      }
      assert.ok(dom.filters[0].startsWith('全部 ('), 'level filter pills');
      t.diagnostic('vocab cards: ' + dom.cards.map((c) => c.word + ' ' + c.cefr).join(', '));
    });

    // -----------------------------------------------------------------------
    // g) Cache management
    // -----------------------------------------------------------------------
    await step('g) options#cache: cached episode listed, delete clears it', { needs: ['extension', 'cached'] }, async () => {
      current = options;
      await options.evaluate(`location.hash = '#cache'`);
      const row = await options.waitFor(`(() => {
        if (document.getElementById('panel-cache').hidden) return null;
        const card = [...document.querySelectorAll('.cache-series-card')].find((c) => c.querySelector('.cache-series-head').textContent === ${JSON.stringify(SERIES)});
        if (!card) return null;
        const r = [...card.querySelectorAll('.cache-row')].find((x) => x.querySelector('.cache-row-title').textContent === 'Pilot');
        if (!r) return null;
        r.querySelector('button').setAttribute('data-e2e', 'delete-pilot');
        return { meta: r.querySelector('.cache-row-meta').textContent, summary: $('cacheSummary').textContent, clearAll: !$('clearAllCacheBtn').disabled };
      })()`, { label: 'cache row' });
      assert.match(row.meta, /英文 → 繁體中文/);
      assert.match(row.meta, /6 句/);
      assert.match(row.meta, /\d+(\.\d+)? (B|KB|MB)/);
      assert.match(row.summary, /^1 筆快取/);
      assert.equal(row.clearAll, true);

      await options.click('[data-e2e="delete-pilot"]');
      await options.waitFor(`!document.querySelector('.cache-row') && !$('cacheEmptyState').hidden && $('cacheSummary').textContent === '0 筆快取'`, { label: 'cache emptied' });
      const left = await options.evaluate(`chrome.storage.local.get(null).then((all) => Object.keys(all).filter((k) => k.includes(${JSON.stringify(MOVIE_ID)})))`);
      assert.deepEqual(left, [], 'translate, annotate, glossary and title entries removed');
      const vocabKept = await options.evaluate(`${storageGet('vocab:' + VOCAB_MOVIE_ID)}.then((s) => !!s[${JSON.stringify('vocab:' + VOCAB_MOVIE_ID)}])`);
      assert.equal(vocabKept, true, 'deleting cache keeps the vocabulary book');
    });

    await step('service worker reported no errors', { needs: ['extension'] }, async () => {
      current = null;
      assert.deepEqual(browser.swErrors, []);
    });
  } finally {
    await cleanup();
    assert.ok(!fs.existsSync(browser.profile) || process.env.E2E_KEEP_PROFILE === '1', 'temp profile removed');
  }
});
