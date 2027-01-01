'use strict';
// Loads the real extension/background.js (and, through its importScripts
// call, shared.js + lib/*) into a fresh vm context with a fake `chrome`, then
// drives it through runtime.onMessage / runtime.onConnect exactly like the
// popup, the options page and content scripts do.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EXT, createMemoryStorage, fakeResponse, anthropicReply } = require('./helpers.js');

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const BASE = 'chrome-extension://' + EXT_ID + '/';
const KEY = 'sk-ant-api03-BACKGROUNDTESTKEY000';

const PAGE = { id: EXT_ID, url: BASE + 'options.html#general' };
const POPUP = { id: EXT_ID, url: BASE + 'popup.html' };
const CONTENT = { id: EXT_ID, url: 'https://www.netflix.com/watch/81234567', tab: { id: 7 }, frameId: 0 };
const FOREIGN = { id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', url: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/x.html' };

const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function event() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn), removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } };
}

const unrefd = (fn) => (...args) => { const t = fn(...args); if (t && t.unref) t.unref(); return t; };

/**
 * Boots background.js. `api` (anything shaped like the Anthropic API) answers
 * every non-extension fetch: (url, init, body) -> Response.
 */
function loadBackground(opts) {
  const o = opts || {};
  const storage = o.storage || createMemoryStorage(o.initial);
  const fetchCalls = [];
  const tabs = o.tabs || [];
  const created = [];
  const updated = [];
  const tabMessages = [];
  const alarms = [];

  const onMessage = event();
  const onConnect = event();
  const onInstalled = event();
  const storageChanged = event();
  storage.onChanged.push((changes, area) => storageChanged.listeners.forEach((fn) => fn(changes, area)));

  async function fakeFetch(url, init) {
    url = String(url);
    if (url.startsWith(BASE)) {
      const file = path.join(EXT, url.slice(BASE.length));
      if (!fs.existsSync(file)) return fakeResponse(404, 'not found');
      return fakeResponse(200, fs.readFileSync(file, 'utf8'));
    }
    let body;
    try { body = init && init.body ? JSON.parse(init.body) : undefined; } catch (e) { body = init.body; }
    fetchCalls.push({ url, init, body });
    if (!o.api) throw new TypeError('Failed to fetch');
    return o.api(url, init, body, fetchCalls.length);
  }

  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => BASE + String(p || '').replace(/^\//, ''),
      getManifest: () => JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')),
      getPlatformInfo: async () => ({ os: 'mac', arch: 'arm' }),
      onMessage, onConnect, onInstalled
    },
    storage: { local: storage, onChanged: storageChanged },
    alarms: {
      create: (name, info) => { alarms.push({ name, info }); },
      clear: async () => true,
      onAlarm: event()
    },
    tabs: {
      query: async (q) => {
        const urls = [].concat(q && q.url ? q.url : []);
        if (!urls.length) return tabs.slice();
        const toRe = (pat) => new RegExp('^' + pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        return tabs.filter((t) => urls.some((u) => toRe(u).test(t.url)));
      },
      create: async (props) => { created.push(plain(props)); return Object.assign({ id: 100 + created.length }, props); },
      update: async (id, props) => { updated.push(plain({ id, props })); return Object.assign({ id }, props); },
      sendMessage: async (id, msg) => { tabMessages.push({ id, msg: plain(msg) }); return undefined; }
    },
    windows: { update: async () => ({}) }
  };

  const sandbox = {
    chrome,
    console,
    crypto: globalThis.crypto,
    fetch: fakeFetch,
    setTimeout: unrefd(setTimeout),
    setInterval: unrefd(setInterval),
    clearTimeout, clearInterval, queueMicrotask, structuredClone,
    URL, AbortController, AbortSignal, Headers, Blob, TextEncoder, TextDecoder,
    navigator: { language: 'zh-TW', languages: ['zh-TW'] },
    module: { exports: {} },
    addEventListener: () => {}
  };
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  sandbox.importScripts = (...files) => {
    for (const f of files) {
      const file = path.join(EXT, f);
      vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    }
  };
  const bgFile = path.join(EXT, 'background.js');
  vm.runInContext(fs.readFileSync(bgFile, 'utf8'), context, { filename: bgFile });

  /** chrome.runtime.sendMessage as seen from `sender`. */
  function send(msg, sender) {
    return new Promise((resolve) => {
      let answered = false;
      let async = false;
      const sendResponse = (res) => { if (!answered) { answered = true; resolve(plain(res)); } };
      for (const fn of onMessage.listeners) {
        const r = fn(msg, sender || PAGE, sendResponse);
        if (r === true) async = true;
        if (answered) return;
      }
      if (!async && !answered) resolve(undefined);
    });
  }

  /** chrome.runtime.connect({name}) from a tab or page. */
  function connect(name, sender) {
    const received = [];
    const waiters = [];
    const onMsg = event();
    const onDisc = event();
    const port = {
      name,
      sender: sender || CONTENT,
      postMessage: (m) => {
        const msg = plain(m);
        received.push(msg);
        for (const w of waiters.slice()) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
      },
      onMessage: onMsg,
      onDisconnect: onDisc,
      disconnect: () => onDisc.listeners.forEach((fn) => fn())
    };
    onConnect.listeners.forEach((fn) => fn(port));
    return {
      received,
      post: (m) => onMsg.listeners.forEach((fn) => fn(m)),
      disconnect: port.disconnect,
      waitFor(pred, ms) {
        const hit = received.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timed out; got ' + JSON.stringify(received))), ms || 3000);
          waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
        });
      }
    };
  }

  return {
    context, sandbox, storage, chrome, send, connect, fetchCalls, created, updated, tabMessages, alarms,
    exports: sandbox.module.exports,
    get MSVocab() { return sandbox.MSVocab; },
    onInstalled
  };
}

/** Storage seeded with a working Anthropic engine (key + consent). */
function readyStorage(extra) {
  return createMemoryStorage(Object.assign({
    config: { cloud: { provider: 'anthropic', model: '', baseURL: '' }, cloudConsent: { anthropic: 1 }, engine: 'cloud' },
    secrets: { anthropic: KEY }
  }, extra || {}));
}

/** Storage seeded with explicit cloud engine but no key/consent (to test engine-not-ready). */
function unconfiguredCloudStorage(extra) {
  return createMemoryStorage(Object.assign({
    config: { cloud: { provider: 'anthropic', model: '', baseURL: '' }, cloudConsent: {}, engine: 'cloud' },
    secrets: {}
  }, extra || {}));
}

const VOCAB_REPLY = JSON.stringify([
  { word: 'reluctant', lemma: 'reluctant', pos: 'adjective', cefr: 'C1', definitionEn: 'unwilling', translation: '不情願的', example: 'She was reluctant to admit her mistake in front of everyone.', exampleTranslation: '她不願在大家面前承認錯誤。' },
  { word: 'meticulous', lemma: 'meticulous', pos: 'adjective', cefr: 'B2', definitionEn: 'very careful', translation: '一絲不苟的', example: 'He kept meticulous records of every experiment he ran.', exampleTranslation: '他把每次實驗都記錄得一絲不苟。' },
  { word: 'the', lemma: 'the', pos: 'article', cefr: 'A1', definitionEn: 'article', translation: '這', example: 'The cat sat on the mat all afternoon.', exampleTranslation: '貓整個下午坐在墊子上。' }
]);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
test('background.js boots: every library loaded, listeners registered synchronously', () => {
  const bg = loadBackground();
  assert.equal(bg.sandbox.__multisubBackgroundReady, true);
  for (const name of ['MS', 'MSLang', 'MSConfig', 'MSLexicon', 'MSPrompts', 'MSCloudLLM', 'MSHostedLLM', 'MSTranslator', 'MSVocab']) {
    assert.ok(bg.sandbox[name], name + ' loaded');
  }
  assert.equal(bg.chrome.runtime.onMessage.listeners.length, 2, 'boot diagnostics + real router');
  assert.equal(bg.chrome.runtime.onConnect.listeners.length, 1);
  assert.equal(bg.chrome.runtime.onInstalled.listeners.length, 1);
  assert.equal(bg.chrome.storage.onChanged.listeners.length, 1);
  assert.equal(bg.chrome.alarms.onAlarm.listeners.length, 1);
  assert.equal(typeof bg.exports.engineTestAndSave, 'function');
});

test('onInstalled(install) opens options.html#welcome; update does not', async () => {
  const bg = loadBackground();
  bg.onInstalled.listeners.forEach((fn) => fn({ reason: 'update' }));
  bg.onInstalled.listeners.forEach((fn) => fn({ reason: 'install' }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(bg.created, [{ url: BASE + 'options.html#welcome' }]);
});

test('unknown or malformed messages are not answered', async () => {
  const bg = loadBackground();
  assert.equal(await bg.send({ type: 'nope' }), undefined);
  assert.equal(await bg.send(null), undefined);
  assert.equal(await bg.send({ type: 5 }), undefined);
});

// ---------------------------------------------------------------------------
// ping-native / set-prefs
// ---------------------------------------------------------------------------
test('ping-native: styles + engine status, never the key', async () => {
  const bg = loadBackground({ storage: readyStorage() });
  const res = await bg.send({ type: 'ping-native' }, CONTENT);
  assert.equal(res.ok, true);
  assert.deepEqual(res.styles, plain(bg.sandbox.MSConfig.defaultStyles()));
  assert.equal(res.engine.active, 'cloud');
  assert.equal(res.engine.provider, 'anthropic');
  assert.equal(res.engine.providerName, 'Anthropic Claude');
  assert.equal(res.engine.model, 'claude-haiku-5-5');
  assert.equal(res.prefs, undefined);
  assert.ok(!JSON.stringify(res).includes(KEY));

  const empty = loadBackground();
  const r2 = await empty.send({ type: 'ping-native' }, POPUP);
  assert.equal(r2.ok, true);
  assert.equal(r2.engine.active, 'hosted');
  assert.equal(r2.engineReady, true);
  assert.equal(r2.engine.hasKey, false);
  assert.equal(r2.hostedUsage.totalLines, 0);

  const cloudUnready = loadBackground({ storage: unconfiguredCloudStorage() });
  const r3 = await cloudUnready.send({ type: 'ping-native' }, POPUP);
  assert.equal(r3.ok, true);
  assert.equal(r3.engine.active, undefined);
  assert.equal(r3.engineReady, false);
});

test('set-prefs: newest wins, missing fields keep stored values, settings follow', async () => {
  const bg = loadBackground({ initial: { settings: { prefsUpdatedAt: 0, fontScale: 1.4 } } });
  assert.deepEqual(await bg.send({ type: 'set-prefs', prefs: { mode: 'translate' } }), { ok: false, error: 'bad-request' });
  assert.deepEqual(await bg.send({ type: 'set-prefs' }), { ok: false, error: 'bad-request' });

  const r1 = await bg.send({ type: 'set-prefs', prefs: { mode: 'annotate', targetLang: 'ja', annotateLevel: 'C1', updatedAt: 1000 } }, POPUP);
  assert.deepEqual(r1, { ok: true, prefs: { updatedAt: 1000, mode: 'annotate', targetLang: 'ja', annotateLevel: 'C1' } });
  const settings = bg.storage.data.get('settings');
  assert.equal(settings.mode, 'annotate');
  assert.equal(settings.targetLang, 'ja');
  assert.equal(settings.prefsUpdatedAt, 1000);
  assert.equal(settings.fontScale, 1.4, 'other settings kept');

  const older = await bg.send({ type: 'set-prefs', prefs: { mode: 'netflix', updatedAt: 500 } });
  assert.equal(older.prefs.mode, 'annotate', 'older update ignored');

  const partial = await bg.send({ type: 'set-prefs', prefs: { mode: 'translate', updatedAt: 2000 } });
  assert.deepEqual(partial.prefs, { updatedAt: 2000, mode: 'translate', targetLang: 'ja', annotateLevel: 'C1' });
  assert.equal(bg.storage.data.get('config').prefs.mode, 'translate');

  const ping = await bg.send({ type: 'ping-native' });
  assert.equal(ping.prefs.mode, 'translate');
});

// ---------------------------------------------------------------------------
// engine-test-and-save
// ---------------------------------------------------------------------------
test('engine-test-and-save: does NOT save anything when the test fails', async () => {
  const bg = loadBackground({ api: () => fakeResponse(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }) });
  const res = await bg.send({ type: 'engine-test-and-save', provider: 'anthropic', model: '', apiKey: KEY, consentAccepted: true });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'auth-failed');
  assert.ok(!res.detail.includes(KEY));
  assert.equal(bg.fetchCalls.length, 1);
  assert.equal(bg.storage.data.has('secrets'), false, 'key not saved');
  assert.equal(bg.storage.data.has('config'), false, 'config/consent not saved');
  assert.equal(bg.tabMessages.length, 0);
});

test('engine-test-and-save: rate limit / network failures also leave storage alone', async () => {
  const storage = readyStorage();
  const before = JSON.stringify(storage.snapshot());
  const bg = loadBackground({ storage, api: () => { throw new TypeError('Failed to fetch'); } });
  const res = await bg.send({ type: 'engine-test-and-save', provider: 'openai', model: 'gpt-6-luna', apiKey: 'sk-openai-newkey-123456', consentAccepted: true });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'network');
  assert.equal(JSON.stringify(storage.snapshot()), before, 'working Anthropic engine untouched');
});

test('engine-test-and-save: success saves config + secret + consent and broadcasts', async () => {
  const tabs = [{ id: 7, url: 'https://www.netflix.com/watch/81234567' }, { id: 8, url: 'https://example.com/' }];
  const bg = loadBackground({ tabs, api: () => anthropicReply('我真不敢相信你竟然在背後這樣對我。') });
  const res = await bg.send({ type: 'engine-test-and-save', provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: '  ' + KEY + '\n', consentAccepted: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(typeof res.latencyMs, 'number');
  assert.equal(res.sample, '我真不敢相信你竟然在背後這樣對我。');
  assert.equal(res.engine.active, 'cloud');
  assert.ok(!JSON.stringify(res).includes(KEY));

  const call = bg.fetchCalls[0];
  assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(call.init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(call.init.headers['x-api-key'], KEY);
  assert.equal(call.body.messages[0].content.endsWith("I can't believe you did that behind my back."), true, 'only the fixed test sentence is sent');

  assert.deepEqual(bg.storage.data.get('secrets'), { anthropic: KEY });
  const config = bg.storage.data.get('config');
  assert.deepEqual(config.cloud, { provider: 'anthropic', model: 'claude-haiku-5-5', baseURL: '' });
  assert.equal(typeof config.cloudConsent.anthropic, 'number');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(bg.tabMessages.map((m) => [m.id, m.msg.type]), [[7, 'engine-changed']], 'only Netflix tabs are told');
  assert.ok(!JSON.stringify(bg.tabMessages).includes(KEY));

  // The saved key is reused when nothing is typed.
  const again = await bg.send({ type: 'engine-test-and-save', provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: '', useSavedKey: true });
  assert.equal(again.ok, true);
  assert.equal(bg.fetchCalls[1].init.headers['x-api-key'], KEY);
  assert.equal(bg.fetchCalls[1].body.model, 'claude-sonnet-5-5');
  assert.equal(bg.storage.data.get('config').cloud.model, 'claude-sonnet-5-5');
});

test('engine-test-and-save: validation gates run before any request', async () => {
  const bg = loadBackground({ api: () => anthropicReply('x') });
  assert.equal((await bg.send({ type: 'engine-test-and-save', provider: 'skynet' })).error, 'bad-request');
  assert.equal((await bg.send({ type: 'engine-test-and-save', provider: 'anthropic', apiKey: '' })).error, 'key-required');
  const consent = await bg.send({ type: 'engine-test-and-save', provider: 'anthropic', apiKey: KEY, consentAccepted: false });
  assert.equal(consent.error, 'consent-required');
  assert.match(consent.detail, /Anthropic Claude/);
  const badURL = await bg.send({ type: 'engine-test-and-save', provider: 'custom', baseURL: 'http://user:pw@evil.com/v1', model: 'm', consentAccepted: true });
  assert.equal(badURL.error, 'bad-url');
  assert.equal((await bg.send({ type: 'engine-test-and-save', provider: 'custom', baseURL: 'http://localhost:11434/v1', model: ' ', consentAccepted: true })).error, 'model-required');
  const customConsent = await bg.send({ type: 'engine-test-and-save', provider: 'custom', baseURL: 'http://localhost:11434/v1', model: 'qwen' });
  assert.equal(customConsent.error, 'consent-required');
  assert.match(customConsent.detail, /http:\/\/localhost:11434\/v1/);
  assert.equal(bg.fetchCalls.length, 0);
  assert.equal(bg.storage.data.size, 0);
});

test('engine-test-and-save: custom endpoint records per-address consent, no key needed', async () => {
  const bg = loadBackground({
    api: () => fakeResponse(200, { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '<think>…</think>我不敢相信。' } }] })
  });
  const res = await bg.send({ type: 'engine-test-and-save', provider: 'custom', baseURL: 'http://LOCALHOST:11434/v1/', model: 'qwen2.5:14b', apiKey: '', consentAccepted: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.sample, '我不敢相信。');
  assert.equal(bg.fetchCalls[0].url, 'http://localhost:11434/v1/chat/completions');
  const config = bg.storage.data.get('config');
  assert.equal(config.cloud.provider, 'custom');
  assert.equal(config.cloud.baseURL, 'http://LOCALHOST:11434/v1/');
  assert.deepEqual(Object.keys(config.cloudConsent), ['custom:http://localhost:11434/v1']);
  assert.equal(res.engine.active, 'cloud');
});

// ---------------------------------------------------------------------------
// engine-remove-key / engine-get / engine-list-models
// ---------------------------------------------------------------------------
test('engine-remove-key: drops the key, keeps consent, engine no longer ready', async () => {
  const bg = loadBackground({ storage: readyStorage() });
  assert.equal((await bg.send({ type: 'engine-get' })).engine.active, 'cloud');
  const res = await bg.send({ type: 'engine-remove-key', provider: 'anthropic' });
  assert.equal(res.ok, true);
  assert.equal(res.engine.active, undefined);
  assert.deepEqual(bg.storage.data.get('secrets'), {});
  assert.equal(bg.storage.data.get('config').cloudConsent.anthropic, 1, 'consent stays');
  assert.equal((await bg.send({ type: 'engine-remove-key', provider: 'x' })).error, 'bad-request');
});

test('engine-remove-key for custom clears the saved custom address', async () => {
  const bg = loadBackground({
    initial: { config: { cloud: { provider: 'custom', baseURL: 'http://localhost:1234/v1', model: 'm' }, cloudConsent: { 'custom:http://localhost:1234/v1': 5 } }, secrets: { custom: 'lm' } }
  });
  await bg.send({ type: 'engine-remove-key', provider: 'custom' });
  assert.deepEqual(bg.storage.data.get('config').cloud, { provider: 'custom', model: '', baseURL: '' });
  assert.deepEqual(bg.storage.data.get('secrets'), {});
});

test('engine-get reports which providers have keys, never the keys', async () => {
  const bg = loadBackground({ storage: readyStorage() });
  const res = await bg.send({ type: 'engine-get' }, POPUP);
  assert.equal(res.ok, true);
  assert.deepEqual(res.hasKeys, { anthropic: true, openai: false, openrouter: false, gemini: false, custom: false });
  assert.deepEqual(res.cloudConsent, { anthropic: 1 });
  assert.equal(res.onboardingCompleted, false);
  assert.ok(!JSON.stringify(res).includes(KEY));
});

test('engine-list-models uses the typed or saved key and filters', async () => {
  const bg = loadBackground({ storage: readyStorage(), api: () => fakeResponse(200, { data: [{ id: 'claude-haiku-5-5' }, { id: 'claude-opus-5-5' }] }) });
  const res = await bg.send({ type: 'engine-list-models', provider: 'anthropic', apiKey: '', useSavedKey: true });
  assert.deepEqual(res, { ok: true, models: ['claude-haiku-5-5', 'claude-opus-5-5'] });
  assert.equal(bg.fetchCalls[0].init.headers['x-api-key'], KEY);
  assert.equal((await bg.send({ type: 'engine-list-models', provider: 'openai', apiKey: '' })).error, 'key-required');
});

// ---------------------------------------------------------------------------
// styles-save / onboarding
// ---------------------------------------------------------------------------
test('styles-save normalizes and persists config.styles', async () => {
  const bg = loadBackground({ storage: readyStorage() });
  const res = await bg.send({ type: 'styles-save', styles: { textColor: '#ffcc00', boldEnabled: true, lineHeight: 'tall', hacker: '<script>' } });
  assert.equal(res.ok, true);
  assert.equal(res.styles.textColor, '#ffcc00');
  assert.equal(res.styles.boldEnabled, true);
  assert.equal(res.styles.lineHeight, 1.35);
  assert.equal('hacker' in res.styles, false);
  const stored = bg.storage.data.get('config');
  assert.deepEqual(stored.styles, res.styles);
  assert.deepEqual(stored.cloudConsent, { anthropic: 1 }, 'other config untouched');
  assert.equal((await bg.send({ type: 'ping-native' }, CONTENT)).styles.textColor, '#ffcc00');
});

test('onboarding-complete sets the flag', async () => {
  const bg = loadBackground();
  await bg.send({ type: 'onboarding-complete' });
  assert.equal(bg.storage.data.get('config').onboardingCompleted, true);
});

// ---------------------------------------------------------------------------
// Cache management
// ---------------------------------------------------------------------------
function seededCache() {
  return {
    settings: { prefsUpdatedAt: 0 },
    'ms:81234567:zh-TW:en': { v: 1, translations: ['一', '二', null], savedAt: 2000, targetLang: 'zh-TW', sourceLang: 'en' },
    'ms:gl:81234567:zh-TW:en': { v: 1, glossary: { Hopper: '霍普' }, savedAt: 2500 },
    'ms:an:81234567:zh-TW:en': { v: 1, level: 'B1', annotations: [[], [], [], []], savedAt: 1000 },
    'mstitle:81234567:zh-TW:en': { seriesTitle: 'Stranger Things', episodeTitle: 'Chapter One', seasonNumber: 1 },
    'ms:an:99999:ja:en': { v: 1, level: 'B2', annotations: [[], []], savedAt: 3000 },
    'vocab:81234567': { movieId: '81234567', words: [] }
  };
}

test('cache-list groups translate/glossary/annotate/title entries per episode', async () => {
  const bg = loadBackground({ initial: seededCache() });
  const res = await bg.send({ type: 'cache-list' });
  assert.equal(res.ok, true);
  const byId = Object.fromEntries(res.entries.map((e) => [e.movieId, e]));
  assert.deepEqual(Object.keys(byId).sort(), ['81234567', '99999']);
  const st = byId['81234567'];
  assert.equal(st.seriesTitle, 'Stranger Things');
  assert.equal(st.episodeTitle, 'Chapter One');
  assert.equal(st.seasonNumber, 1);
  assert.equal(st.targetLang, 'zh-TW');
  assert.equal(st.sourceLang, 'en');
  assert.equal(st.lineCount, 3, 'translation line count wins over annotations');
  assert.equal(st.savedAt, 2500);
  assert.ok(st.bytes > 50);
  assert.equal(byId['99999'].lineCount, 2);
  assert.equal(byId['99999'].seriesTitle, null);
});

test('cache-delete removes one episode group (all four keys) and leaves the rest', async () => {
  const bg = loadBackground({ initial: seededCache() });
  assert.deepEqual(await bg.send({ type: 'cache-delete', groups: [{ movieId: '81234567', targetLang: 'zh-TW', sourceLang: 'en' }] }), { ok: true });
  const keys = [...bg.storage.data.keys()].sort();
  assert.deepEqual(keys, ['ms:an:99999:ja:en', 'settings', 'vocab:81234567']);
  const list = await bg.send({ type: 'cache-list' });
  assert.deepEqual(list.entries.map((e) => e.movieId), ['99999']);
});

test('P-1/P-8: the cache index reads all of storage once, then follows storage.onChanged', async () => {
  const storage = createMemoryStorage(seededCache());
  let fullReads = 0;
  const get = storage.get.bind(storage);
  storage.get = (keys) => { if (keys == null) fullReads++; return get(keys); };
  const bg = loadBackground({ storage });
  const first = (await bg.send({ type: 'cache-list' })).entries;
  const reads = fullReads;
  for (let i = 0; i < 5; i++) assert.deepEqual((await bg.send({ type: 'cache-list' })).entries, first);
  assert.equal(fullReads, reads, 'no further storage.local.get(null) after the first listing');

  // Same answer as a fresh full scan, after writes and removals.
  await storage.set({ 'ms:777:zh-TW:en': { v: 1, translations: ['a', 'b'], savedAt: 9000 } });
  await storage.remove(['ms:an:99999:ja:en']);
  await storage.set({ 'mstitle:777:zh-TW:en': { seriesTitle: 'New Show', episodeTitle: 'Pilot', seasonNumber: 2 } });
  const after = (await bg.send({ type: 'cache-list' })).entries;
  const sortRows = (rows) => JSON.stringify(rows.slice().sort((x, y) => x.movieId.localeCompare(y.movieId)));
  assert.equal(sortRows(after), sortRows(bg.exports.buildCacheIndex(storage.snapshot())));
  assert.deepEqual(after.map((e) => e.movieId).sort(), ['777', '81234567']);
  assert.equal(after.find((e) => e.movieId === '777').seriesTitle, 'New Show');
  assert.equal(fullReads, reads, 'still no second full read');

  // pruneCache reuses the summaries: stale schema entries go, no full read.
  await storage.set({ 'ms:old:zh-TW:en': { v: 0, translations: ['x'], savedAt: 1 } });
  await bg.exports.pruneCache();
  assert.equal(storage.data.has('ms:old:zh-TW:en'), false);
  assert.equal(fullReads, reads);
  // A returned listing is a copy: mutating it doesn't corrupt the memo.
  after[0].movieId = 'mutated';
  assert.ok(!(await bg.send({ type: 'cache-list' })).entries.some((e) => e.movieId === 'mutated'));
});

test('cache-delete clearAll wipes ms:* and mstitle:* only', async () => {
  const bg = loadBackground({ initial: seededCache() });
  await bg.send({ type: 'cache-delete', clearAll: true });
  assert.deepEqual([...bg.storage.data.keys()].sort(), ['settings', 'vocab:81234567']);
  assert.deepEqual((await bg.send({ type: 'cache-list' })).entries, []);
});

// ---------------------------------------------------------------------------
// fromExtensionPage
// ---------------------------------------------------------------------------
test('content scripts and other extensions are blocked from every sensitive handler', async () => {
  const bg = loadBackground({ storage: readyStorage(), api: () => anthropicReply('x') });
  bg.storage.data.set('ms:1:zh-TW:en', { v: 1, translations: ['x'], savedAt: 1 });
  const before = JSON.stringify(bg.storage.snapshot());
  const sensitive = [
    { type: 'engine-get' },
    { type: 'engine-use-hosted' },
    { type: 'engine-test-and-save', provider: 'anthropic', apiKey: 'sk-ant-attacker-key-1234567', consentAccepted: true },
    { type: 'engine-remove-key', provider: 'anthropic' },
    { type: 'engine-list-models', provider: 'anthropic', useSavedKey: true },
    { type: 'hosted-refresh-quota' },
    { type: 'hosted-test', targetLang: 'zh-TW' },
    { type: 'hosted-usage-get' },
    { type: 'styles-save', styles: { textColor: '#000000' } },
    { type: 'cache-list' },
    { type: 'cache-delete', clearAll: true },
    { type: 'onboarding-complete' },
    { type: 'vocab-list' },
    { type: 'vocab-statuses' },
    { type: 'vocab-retry', movieId: '1' },
    { type: 'vocab-delete-episode', movieId: '1' },
    { type: 'vocab-delete-word', movieId: '1', lemma: 'x' },
    { type: 'vocab-dismiss-failed', movieId: '1' }
  ];
  for (const sender of [CONTENT, FOREIGN, { id: EXT_ID }, { id: EXT_ID, url: 'https://evil.example/' + BASE }, undefined]) {
    for (const msg of sensitive) {
      const res = await new Promise((resolve) => {
        let done = false;
        for (const fn of bg.chrome.runtime.onMessage.listeners) fn(msg, sender, (r) => { if (!done) { done = true; resolve(plain(r)); } });
        if (!done) resolve('no-sync-answer');
      });
      assert.deepEqual(res, { ok: false, error: 'forbidden' }, msg.type + ' from ' + JSON.stringify(sender));
    }
  }
  assert.equal(bg.fetchCalls.length, 0);
  assert.equal(JSON.stringify(bg.storage.snapshot()), before, 'nothing changed');

  // ...while the content-script API stays open.
  assert.equal((await bg.send({ type: 'ping-native' }, CONTENT)).ok, true);
  assert.equal((await bg.send({ type: 'vocab-status', movieId: '1' }, CONTENT)).state, 'none');
  // and the extension's own pages are allowed
  assert.equal((await bg.send({ type: 'cache-list' }, PAGE)).ok, true);
  assert.equal((await bg.send({ type: 'engine-get' }, POPUP)).ok, true);
});

test('fromExtensionPage export', () => {
  const bg = loadBackground();
  const f = bg.exports.fromExtensionPage;
  assert.equal(f(PAGE), true);
  assert.equal(f(POPUP), true);
  assert.equal(f(CONTENT), false);
  assert.equal(f(FOREIGN), false);
  assert.equal(f(null), false);
  assert.equal(f({ id: EXT_ID, url: 5 }), false);
});

// ---------------------------------------------------------------------------
// open-options
// ---------------------------------------------------------------------------
test('open-options focuses an existing options tab or opens one at the hash', async () => {
  const bg = loadBackground();
  assert.deepEqual(await bg.send({ type: 'open-options', hash: '#vocab' }, POPUP), { ok: true });
  assert.deepEqual(bg.created, [{ url: BASE + 'options.html#vocab' }]);
  await bg.send({ type: 'open-options', hash: '#about' }, POPUP);
  assert.equal(bg.created[1].url, BASE + 'options.html#about');
  await bg.send({ type: 'open-options', hash: 'not-a-page' }, POPUP);
  assert.equal(bg.created[2].url, BASE + 'options.html#general');

  const withTab = loadBackground({ tabs: [{ id: 42, windowId: 3, url: BASE + 'options.html#cache' }] });
  await withTab.send({ type: 'open-options', hash: 'styles' }, POPUP);
  assert.deepEqual(withTab.updated, [{ id: 42, props: { url: BASE + 'options.html#styles', active: true } }]);
  assert.equal(withTab.created.length, 0);
});

// ---------------------------------------------------------------------------
// organize-vocab / vocab-status lifecycle
// ---------------------------------------------------------------------------
const VOCAB_LINES = [
  'She was reluctant to talk about it.',
  'He keeps meticulous notes.',
  'The cat is on the mat.',
  'Nobody understands the instructions.',
  'Stay calm.',
  "Don't touch anything.",
  'Welcome back to the laboratory.',
  'Everything depends on this experiment.',
  'We need to figure out what happened.',
  'I was reluctant at first.'
];

function vocabPayload(extra) {
  return Object.assign({ movieId: '81234567', seriesTitle: 'Test Show', episodeTitle: 'Pilot', seasonNumber: 1, sourceLang: 'en', targetLang: 'zh-TW', lines: VOCAB_LINES }, extra || {});
}

async function pollStatus(bg, movieId, want, ms) {
  const until = Date.now() + (ms || 3000);
  let last;
  while (Date.now() < until) {
    last = await bg.send({ type: 'vocab-status', movieId }, CONTENT);
    if (want.includes(last.state)) return last;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('vocab-status stuck at ' + JSON.stringify(last));
}

test('organize-vocab -> vocab-status running -> done; words saved; listed for the options page', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const bg = loadBackground({ storage: readyStorage(), api: async () => { await gate; return anthropicReply(VOCAB_REPLY); } });

  assert.deepEqual(await bg.send({ type: 'vocab-status', movieId: '81234567' }, CONTENT), { ok: true, movieId: '81234567', state: 'none' });
  const res = await bg.send({ type: 'organize-vocab', payload: vocabPayload() }, CONTENT);
  assert.equal(res.ok, true);
  assert.equal(res.movieId, '81234567');
  assert.ok(['queued', 'running'].includes(res.state), res.state);
  assert.ok(bg.alarms.some((a) => a.name === 'multisub-keepalive'), 'keepalive alarm while working');

  const running = await pollStatus(bg, '81234567', ['running']);
  assert.equal(running.title, 'Test Show - Pilot');
  assert.equal(running.total, 1);
  assert.equal(bg.MSVocab.isBusy(), true);

  // A second click while running just reports the running job.
  const dup = await bg.send({ type: 'organize-vocab', payload: vocabPayload() }, CONTENT);
  assert.equal(dup.state, 'running');

  release();
  const done = await pollStatus(bg, '81234567', ['done', 'failed']);
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.equal(done.wordCount, 2, '"the" (stopword) filtered');
  assert.equal(done.done, 1);
  assert.equal(bg.fetchCalls.length, 1, 'one segment for 10 lines');
  assert.match(bg.fetchCalls[0].body.messages[0].content, /10\. I was reluctant at first\./);

  const file = bg.storage.data.get('vocab:81234567');
  assert.equal(file.seriesTitle, 'Test Show');
  assert.equal(file.episodeTitle, 'Pilot');
  const reluctant = file.words.find((w) => w.lemma === 'reluctant');
  assert.equal(reluctant.cefr, 'B2', 'word list overrides model CEFR');
  assert.equal(reluctant.cueIndex, 0);
  assert.equal(file.words.find((w) => w.lemma === 'meticulous').cueIndex, 1);
  assert.equal(bg.storage.data.has('vocab_pending:81234567'), false, 'staged transcript removed after success');

  const list = await bg.send({ type: 'vocab-list' }, PAGE);
  assert.deepEqual(list.episodes.map((e) => e.movieId), ['81234567']);
  const statuses = await bg.send({ type: 'vocab-statuses' }, PAGE);
  assert.equal(statuses.statuses[0].state, 'done');

  assert.deepEqual(await bg.send({ type: 'vocab-delete-word', movieId: '81234567', lemma: 'MeticuLous' }, PAGE), { ok: true, remaining: 1 });
  assert.deepEqual(await bg.send({ type: 'vocab-delete-episode', movieId: '81234567' }, PAGE), { ok: true });
  assert.equal(bg.storage.data.has('vocab:81234567'), false);
  assert.equal((await bg.send({ type: 'vocab-status', movieId: '81234567' }, CONTENT)).state, 'none');
  await bg.MSVocab.idle();
  assert.equal(bg.MSVocab.isBusy(), false);
});

test('organize-vocab without an engine fails fast with engine-not-ready; retry works once configured', async () => {
  const storage = unconfiguredCloudStorage();
  const bg = loadBackground({ storage, api: () => anthropicReply(VOCAB_REPLY) });
  const res = await bg.send({ type: 'organize-vocab', payload: vocabPayload({ movieId: 'abc_1' }) }, CONTENT);
  assert.equal(res.ok, true);
  assert.equal(res.state, 'failed');
  const st = await bg.send({ type: 'vocab-status', movieId: 'abc_1' }, POPUP);
  assert.equal(st.state, 'failed');
  assert.equal(st.code, 'engine-not-ready');
  assert.equal(bg.fetchCalls.length, 0);
  const rows = (await bg.send({ type: 'vocab-statuses' }, PAGE)).statuses;
  assert.equal(rows[0].canRetry, true);
  assert.equal(rows[0].seriesTitle, 'Test Show');

  await storage.set({ config: { engine: 'cloud', cloud: { provider: 'anthropic' }, cloudConsent: { anthropic: 1 } }, secrets: { anthropic: KEY } });
  const retry = await bg.send({ type: 'vocab-retry', movieId: 'abc_1' }, PAGE);
  assert.equal(retry.ok, true);
  const done = await pollStatus(bg, 'abc_1', ['done']);
  assert.equal(done.wordCount, 2);

  assert.deepEqual(await bg.send({ type: 'vocab-dismiss-failed', movieId: 'abc_1' }, PAGE), { ok: true });
});

test('organize-vocab: bad payloads, non-English sources, provider failures', async () => {
  const bg = loadBackground({ storage: readyStorage(), api: () => fakeResponse(401, { error: { message: 'invalid x-api-key' } }) });
  assert.deepEqual(await bg.send({ type: 'organize-vocab', payload: { movieId: '../etc', lines: ['x'] } }, CONTENT), { ok: false, error: 'bad-request' });
  assert.deepEqual(await bg.send({ type: 'organize-vocab', payload: vocabPayload({ lines: [] }) }, CONTENT), { ok: false, error: 'bad-request' });
  assert.deepEqual(await bg.send({ type: 'vocab-status', movieId: 'bad id!' }, CONTENT), { ok: false, error: 'bad-request' });

  const ja = await bg.send({ type: 'organize-vocab', payload: vocabPayload({ movieId: 'ja1', sourceLang: 'ja' }) }, CONTENT);
  assert.equal(ja.state, 'failed');
  const jaStatus = await bg.send({ type: 'vocab-status', movieId: 'ja1' }, CONTENT);
  assert.equal(jaStatus.code, 'non-english');

  await bg.send({ type: 'organize-vocab', payload: vocabPayload({ movieId: 'auth1' }) }, CONTENT);
  const failed = await pollStatus(bg, 'auth1', ['failed']);
  assert.equal(failed.code, 'auth-failed');
  assert.match(failed.message, /^整理失敗：API Key 無效/);
  assert.ok(!failed.message.includes(KEY));
  assert.equal(bg.storage.data.has('vocab_pending:auth1'), true, 'transcript kept for 「重試」');
});

test('organize-vocab with openOptions:true opens options.html#vocab', async () => {
  const bg = loadBackground({ storage: readyStorage(), api: () => anthropicReply(VOCAB_REPLY) });
  await bg.send({ type: 'organize-vocab', payload: vocabPayload({ movieId: 'open1' }), openOptions: true }, POPUP);
  assert.deepEqual(bg.created, [{ url: BASE + 'options.html#vocab' }]);
  await pollStatus(bg, 'open1', ['done']);
});

// ---------------------------------------------------------------------------
// Port jobs (the content script's runtime.connect({name:'multisub'}))
// ---------------------------------------------------------------------------
test('translate job over a port: progress + done, cached in storage, second run from cache', async () => {
  const bg = loadBackground({
    storage: readyStorage(),
    api: (url, init, body) => {
      const n = (body.messages[0].content.match(/^\d+\. /gm) || []).length;
      return anthropicReply(Array.from({ length: n }, (_, i) => (i + 1) + '. 譯文' + (i + 1)).join('\n'));
    }
  });
  const port = bg.connect('multisub');
  port.post({ type: 'job', kind: 'translate', movieId: '81234567', targetLang: 'zh-TW', sourceLang: 'en', lines: ['One.', 'Two.', 'Three.'], referenceLines: ['一。', null, '三。'], startIndex: 0 });
  const done = await port.waitFor((m) => m.type === 'done' || m.type === 'error');
  assert.equal(done.type, 'done', JSON.stringify(port.received));
  const progress = port.received.filter((m) => m.type === 'progress');
  assert.ok(progress.length >= 1);
  assert.deepEqual(progress.flatMap((p) => p.items), ['譯文1', '譯文2', '譯文3']);
  assert.match(bg.fetchCalls[0].body.messages[0].content, /\[Official\] 一。/);
  const cached = bg.storage.data.get('ms:81234567:zh-TW:en');
  assert.deepEqual(cached.translations, ['譯文1', '譯文2', '譯文3']);
  assert.equal(cached.v, 1);

  // Regression: a tab that joins right after 'done' was posted (before the
  // finished job is unregistered) used to get the progress replay but never
  // 'done', and waited forever.
  const late = bg.connect('multisub');
  late.post({ type: 'job', kind: 'translate', movieId: '81234567', targetLang: 'zh-TW', sourceLang: 'en', lines: ['One.', 'Two.', 'Three.'] });
  await late.waitFor((m) => m.type === 'done', 1000);
  assert.deepEqual(late.received.find((m) => m.type === 'progress').items, ['譯文1', '譯文2', '譯文3']);

  await new Promise((r) => setTimeout(r, 20));
  const again = bg.connect('multisub');
  again.post({ type: 'job', kind: 'translate', movieId: '81234567', targetLang: 'zh-TW', sourceLang: 'en', lines: ['One.', 'Two.', 'Three.'] });
  const fromCache = await again.waitFor((m) => m.type === 'done');
  assert.equal(fromCache.fromCache, true);
  assert.equal(bg.fetchCalls.length, 1, 'no second request');
});

test('a translation cached before lines were ordered top to bottom: only the reordered lines are asked for again', async () => {
  const bg = loadBackground({
    storage: readyStorage(),
    api: (url, init, body) => {
      const n = (body.messages[0].content.match(/^\d+\. /gm) || []).length;
      return anthropicReply(Array.from({ length: n }, (_, i) => (i + 1) + '. 譯文' + (i + 1)).join('\n'));
    }
  });
  const key = 'ms:92:zh-TW:en';
  bg.storage.data.set(key, { v: 1, translations: ['甲', '下\n上'], savedAt: 1, targetLang: 'zh-TW', sourceLang: 'en' });
  const ask = async (extra) => {
    const port = bg.connect('multisub');
    port.post(Object.assign({ type: 'job', kind: 'translate', movieId: '92', sourceLang: 'en', targetLang: 'zh-TW',
      lines: ['a', 'up\ndown'], referenceLines: null, startIndex: 0 }, extra));
    const done = await port.waitFor((m) => m.type === 'done');
    await new Promise((r) => setTimeout(r, 20));
    return { done, first: port.received.find((m) => m.type === 'progress').items };
  };
  assert.deepEqual((await ask({})).first, ['甲', '下\n上'], 'an older inject.js sends the old order, which this cache fits');
  assert.equal((await ask({ reordered: [] })).done.fromCache, true, 'nothing reordered in this episode');
  assert.equal(bg.fetchCalls.length, 0);
  assert.deepEqual((await ask({ reordered: [1] })).first, ['甲', null]);
  assert.match(bg.storage.data.get(key).translations[1], /^譯文/);
  assert.equal(bg.storage.data.get(key).ordered, true);
  const calls = bg.fetchCalls.length;
  assert.equal((await ask({ reordered: [1] })).done.fromCache, true, 'trusted from then on');
  assert.equal(bg.fetchCalls.length, calls);
});

test('two tabs on the same episode share one running job', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const bg = loadBackground({ storage: readyStorage(), api: async () => { await gate; return anthropicReply('1. 甲\n2. 乙'); } });
  const job = { type: 'job', kind: 'translate', movieId: '42', targetLang: 'zh-TW', sourceLang: 'en', lines: ['A.', 'B.'] };
  const a = bg.connect('multisub');
  const b = bg.connect('multisub');
  a.post(job);
  await new Promise((r) => setTimeout(r, 10));
  b.post(job);
  release();
  await Promise.all([a.waitFor((m) => m.type === 'done'), b.waitFor((m) => m.type === 'done')]);
  assert.equal(bg.fetchCalls.length, 1);
  assert.deepEqual(b.received.filter((m) => m.type === 'progress').flatMap((m) => m.items), ['甲', '乙']);
});

test('annotate job over a port and engine-not-ready error over a port', async () => {
  const bg = loadBackground({
    storage: readyStorage(),
    api: () => anthropicReply('[{"i":1,"term":"reluctant","gloss":"不情願"},{"i":2,"term":"meticulous","gloss":"一絲不苟"}]')
  });
  const port = bg.connect('multisub');
  port.post({ type: 'job', kind: 'annotate', movieId: '5', targetLang: 'zh-TW', sourceLang: 'en', level: 'B1', lines: ['She was reluctant.', 'Meticulous work.'] });
  await port.waitFor((m) => m.type === 'done');
  const items = port.received.filter((m) => m.type === 'progress').flatMap((m) => m.items);
  assert.deepEqual(items, [[{ term: 'reluctant', gloss: '不情願' }], [{ term: 'meticulous', gloss: '一絲不苟' }]]);
  assert.equal(bg.storage.data.get('ms:an:5:zh-TW:en').level, 'B1');

  const none = loadBackground({ storage: unconfiguredCloudStorage() });
  const p2 = none.connect('multisub');
  p2.post({ type: 'job', kind: 'translate', movieId: '6', targetLang: 'zh-TW', lines: ['Hi.'] });
  const err = await p2.waitFor((m) => m.type === 'error');
  assert.equal(err.code, 'engine-not-ready');
  assert.equal(none.fetchCalls.length, 0);
  assert.equal(none.storage.data.has('ms:6:zh-TW:unknown'), false);
});

// ---------------------------------------------------------------------------
// Built-in Free Hosted AI handlers & port flow
// ---------------------------------------------------------------------------
test('hosted handlers: register-signals, refresh-quota, hosted-test, usage-get, engine-use-hosted, quota-exceeded', async () => {
  const quota = { limit: 6, used: 1, remaining: 5, episodesLeft: 5, moviesLeft: 2, resetAt: '2026-12-13T00:00:00Z' };
  const exhausted = { limit: 6, used: 6, remaining: 0, episodesLeft: 0, moviesLeft: 0, resetAt: '2026-12-13T00:00:00Z' };
  let failQuota = false;
  let failRegion = false;

  const bg = loadBackground({
    api: (url, init, body) => {
      if (url.endsWith('/v1/register')) return fakeResponse(200, { ok: true, token: 'tok_bg', quota });
      if (url.endsWith('/v1/quota')) return fakeResponse(200, { ok: true, quota });
      if (url.endsWith('/v1/test')) return fakeResponse(200, { ok: true, latencyMs: 30, sample: '你好世界', model: 'hosted-fast', quota });
      if (url.endsWith('/v1/translate')) {
        if (failRegion) return fakeResponse(429, { ok: false, error: 'quota-exceeded', detail: '此地區不支援免費 AI，請改用自備金鑰（自己的 API Key）。', reason: 'region-unsupported' });
        if (failQuota) return fakeResponse(429, { ok: false, error: 'quota-exceeded', detail: 'Daily limit', quota: exhausted });
        return fakeResponse(200, {
          ok: true,
          translations: body.lines.map((l) => '譯:' + l),
          model: 'hosted-fast',
          cached: false,
          usage: { inputTokens: 80, outputTokens: 40, estimatedCostUsd: 0.0002 },
          quota
        });
      }
      return fakeResponse(404, { ok: false, error: 'bad-request' });
    }
  });

  // H-3: before consent nothing reaches the hosted server.
  const pre = await bg.send({ type: 'hosted-register-signals', signals: { hasWindowSignals: true, screenWidth: 1, screenHeight: 1, timezone: 'UTC' } }, CONTENT);
  assert.equal(pre.consentRequired, true);
  assert.equal((await bg.send({ type: 'hosted-refresh-quota' }, PAGE)).error, 'consent-required');
  assert.equal((await bg.send({ type: 'hosted-test' }, PAGE)).error, 'consent-required');
  const p0 = bg.connect('multisub');
  p0.post({ type: 'job', kind: 'translate', movieId: '81230000', targetLang: 'zh-TW', sourceLang: 'en', lines: ['Hi'] });
  assert.equal((await p0.waitFor((m) => m.type === 'error' || m.type === 'done')).code, 'consent-required');
  assert.equal(bg.fetchCalls.filter((c) => c.url.includes('workers.dev')).length, 0, 'no request before consent');
  assert.equal((await bg.send({ type: 'engine-get' }, PAGE)).engine.needsConsent, true);
  const consent = await bg.send({ type: 'hosted-consent' }, PAGE);
  assert.equal(consent.ok, true);
  assert.equal(consent.engine.ready, true);
  assert.ok(bg.storage.data.get('config').hostedConsent > 0);
  assert.equal((await bg.send({ type: 'hosted-consent' }, CONTENT)).error, 'forbidden', 'only extension pages may consent');

  // Register device signals from content script
  const reg = await bg.send({
    type: 'hosted-register-signals',
    signals: { hasWindowSignals: true, screenWidth: 1440, screenHeight: 900, timezone: 'Asia/Taipei' }
  }, CONTENT);
  assert.equal(reg.ok, true);
  assert.equal(reg.upgraded, true);
  assert.equal(reg.quota.remaining, 5);

  // Refresh quota & test hosted engine from options page
  const qRes = await bg.send({ type: 'hosted-refresh-quota' }, PAGE);
  assert.equal(qRes.ok, true);
  assert.equal(qRes.quota.remaining, 5);

  const tRes = await bg.send({ type: 'hosted-test', targetLang: 'zh-TW' }, PAGE);
  assert.equal(tRes.ok, true);
  assert.equal(tRes.sample, '你好世界');

  // Translate job over port using default hosted engine
  const port = bg.connect('multisub');
  port.post({ type: 'job', kind: 'translate', movieId: '81234567', totalCues: 300, targetLang: 'zh-TW', sourceLang: 'en', lines: ['Hello', 'World'] });
  const done = await port.waitFor((m) => m.type === 'done' || m.type === 'error');
  assert.equal(done.type, 'done');
  assert.deepEqual(port.received.filter((m) => m.type === 'progress').flatMap((m) => m.items), ['譯:Hello', '譯:World']);

  const usageRes = await bg.send({ type: 'hosted-usage-get' }, PAGE);
  assert.equal(usageRes.ok, true);
  assert.equal(usageRes.usage.totalLines, 2);
  assert.equal(usageRes.usage.totalEpisodes, 1);

  // Quota exceeded stops job fatally
  failQuota = true;
  const pQuota = bg.connect('multisub');
  pQuota.post({ type: 'job', kind: 'translate', movieId: '99999999', targetLang: 'zh-TW', sourceLang: 'en', lines: ['Hi'] });
  const err = await pQuota.waitFor((m) => m.type === 'error');
  assert.equal(err.code, 'quota-exceeded');

  // No free AI in this country: its own code all the way to the page, asked once.
  const regionCalls = bg.fetchCalls.length;
  failRegion = true;
  const pRegion = bg.connect('multisub');
  pRegion.post({ type: 'job', kind: 'translate', movieId: '99999998', targetLang: 'zh-TW', sourceLang: 'en', lines: ['Hi'] });
  assert.equal((await pRegion.waitFor((m) => m.type === 'error')).code, 'region-unsupported');
  const pLine = bg.connect('multisub');
  pLine.post({ type: 'line', kind: 'translate', movieId: '99999998', targetLang: 'zh-TW', text: 'Hi' });
  assert.equal((await pLine.waitFor((m) => m.type === 'line-result')).code, 'region-unsupported');
  assert.equal(bg.fetchCalls.length, regionCalls + 2, 'one request each, no retries');

  // Switch from cloud back to hosted via engine-use-hosted
  const bgCloud = loadBackground({ storage: readyStorage() });
  assert.equal((await bgCloud.send({ type: 'engine-get' }, PAGE)).engine.active, 'cloud');
  const switched = await bgCloud.send({ type: 'engine-use-hosted' }, PAGE);
  assert.equal(switched.ok, true);
  assert.equal(switched.engine.active, 'hosted');
  assert.equal(bgCloud.storage.data.get('config').engine, 'hosted');
});

test('ports with another name are ignored', () => {
  const bg = loadBackground();
  const port = bg.connect('something-else');
  port.post({ type: 'job', kind: 'translate', movieId: '1', lines: ['x'] });
  assert.deepEqual(port.received, []);
});

test('normalizeCode folds free-form codes into known ones', () => {
  const { normalizeCode } = loadBackground().exports;
  assert.equal(normalizeCode('auth-failed'), 'auth-failed');
  assert.equal(normalizeCode('translate-failed: x'), 'provider-error');
  assert.equal(normalizeCode('cancelled'), 'provider-error');
  assert.equal(normalizeCode(''), 'provider-error');
  assert.equal(normalizeCode('bad-url'), 'bad-url');
});

test('hosted 429 rate-limited (per-minute limit): the job waits Retry-After and finishes, no error shown', async () => {
  const quota = { limit: 6, used: 2, remaining: 4, episodesLeft: 4, moviesLeft: 2, resetAt: '2026-12-13T00:00:00Z' };
  let translateCalls = 0;
  let limitedAt = 0;
  let sentInWindow = 0;
  const bg = loadBackground({
    initial: { config: { engine: 'hosted', hostedConsent: Date.now() } },
    api: (url, init, body) => {
      if (url.endsWith('/v1/register')) return fakeResponse(200, { ok: true, token: 'tok_rl', quota });
      if (url.endsWith('/v1/quota')) return fakeResponse(200, { ok: true, quota });
      if (url.endsWith('/v1/translate')) {
        translateCalls++;
        if (translateCalls === 1) {
          limitedAt = Date.now();
          return fakeResponse(429, { ok: false, error: 'rate-limited', detail: 'too many requests, slow down', quota }, { 'retry-after': '1' });
        }
        if (Date.now() - limitedAt < 1000) sentInWindow++;
        return fakeResponse(200, { ok: true, translations: body.lines.map((l) => '譯:' + l), model: 'm', cached: false,
          usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.0001 }, quota });
      }
      return fakeResponse(404, { ok: false, error: 'bad-request' });
    }
  });
  const port = bg.connect('multisub');
  port.post({ type: 'job', kind: 'translate', movieId: '81239999', totalCues: 300, targetLang: 'zh-TW', sourceLang: 'en', lines: ['Hello', 'World'] });
  const end = await port.waitFor((m) => m.type === 'done' || m.type === 'error', 8000);
  assert.equal(end.type, 'done', JSON.stringify(end));
  assert.equal(translateCalls, 2);
  assert.equal(sentInWindow, 0, 'nothing sent inside the Retry-After window');
});
