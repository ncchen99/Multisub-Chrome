#!/usr/bin/env node
// Real-Chrome check that bilingual subtitles keep their order when four lines
// are on screen at once (two original + two second-language lines).
//
//   node tests/e2e/subtitle-order.e2e.mjs            # check only
//   SHOTS=<dir> node tests/e2e/subtitle-order.e2e.mjs  # also save screenshots
//
// A user saw both bilingual modes draw such subtitles upside down: Netflix
// sends them as one cue per line with the same timing, the lower line first
// (tests/fixtures/dialogue). Headless Chrome loads the unpacked extension
// and a mock Netflix watch page (tests/fixtures/netflix-watch.html) served
// from 127.0.0.1 as https://www.netflix.com (--host-resolver-rules; a
// throwaway self-signed certificate, since netflix.com is HSTS-preloaded), so
// inject.js and content.js run exactly as on Netflix. No AI is called:
// netflix mode needs none, and translate mode finds its translations in the
// storage cache background.js reads before asking any engine.
//
// The last scenario is the built-in AI refusing a country it isn't offered
// in: the service's address is mapped to this file's server as well, which
// answers as the real one does there. No scenario reaches the real service.
//
// Environment: CHROME_PATH (default: /Applications/Google Chrome.app/…),
// SHOTS (directory for PNG screenshots), SHOT_SUFFIX, EXT (extension dir),
// E2E_HEADED=1.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const EXT_DIR = process.env.EXT || path.join(ROOT, 'extension');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.env.SHOTS || '';
const SHOT_SUFFIX = process.env.SHOT_SUFFIX || ''; // e.g. "-before" for a run against an older build
const MOVIE_ID = '80000001';

if (!fs.existsSync(CHROME)) {
  console.log('skip: Google Chrome not found at ' + CHROME);
  process.exit(0);
}

// --- Fixture server -------------------------------------------------------
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multisub-order-'));
const keyFile = path.join(profileDir, 'key.pem');
const certFile = path.join(profileDir, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.netflix.com',
  '-addext', 'subjectAltName=DNS:www.netflix.com,DNS:multisub-api.ncchen99.workers.dev', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
const ORIGIN = 'https://www.netflix.com';
// The running scenario's: which fixture set, and whether the extension finds
// the original's track empty and has to read Netflix's own subtitle instead.
let set = 'dialogue';
let emptyPrimary = false;
const apiCalls = [];
const files = {
  '/subs/en.vtt': () => [path.join(FIXTURES, set, 'en.vtt'), 'text/vtt;charset=utf-8'],
  '/subs/zh-Hant.dfxp': () => [path.join(FIXTURES, set, 'zh-Hant.dfxp'), 'application/ttml+xml'],
  '/subs/zh-Hant-forced.dfxp': () => [path.join(FIXTURES, 'zh-Hant-forced.dfxp'), 'application/ttml+xml']
};
const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
  const url = new URL(req.url, ORIGIN);
  const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'access-control-allow-origin': '*' }); res.end(body); };
  if (url.pathname.startsWith('/v1/')) { // the built-in AI, seen from an unsupported country
    apiCalls.push(url.pathname);
    const quota = { limit: 6, used: 0, remaining: 6, episodesLeft: 6, moviesLeft: 3, resetAt: '2099-01-01T00:00:00.000Z' };
    if (url.pathname === '/v1/register') return send('application/json', JSON.stringify({ ok: true, token: 'fake', quota }));
    if (url.pathname === '/v1/quota') return send('application/json', JSON.stringify({ ok: true, quota }));
    res.writeHead(429, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify({ ok: false, error: 'quota-exceeded', detail: '此地區不支援免費 AI，請改用自備金鑰（自己的 API Key）。', reason: 'region-unsupported' }));
  }
  if (url.pathname === '/manifest') {
    const manifest = fs.readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf8')
      .replace(/\{\{MOVIE_ID\}\}/g, MOVIE_ID)
      .replace(/\{\{URL:([^}]+)\}\}/g, (_, p) => ORIGIN + (emptyPrimary && p === '/subs/en.vtt' ? '/subs/empty.vtt' : p));
    return send('application/json', manifest);
  }
  if (url.pathname === '/subs/empty.vtt') return send('text/vtt;charset=utf-8', 'WEBVTT\n');
  if (files[url.pathname]) {
    const [file, type] = files[url.pathname]();
    return send(type, fs.readFileSync(file));
  }
  if (url.pathname.startsWith('/watch/')) {
    const fx = { movieId: MOVIE_ID, manifestURL: ORIGIN + '/manifest', manifestMethod: 'POST', subsURL: ORIGIN + '/subs/en.vtt', video: null };
    const html = fs.readFileSync(path.join(FIXTURES, 'netflix-watch.html'), 'utf8')
      .replace(/\/\*FIXTURE\*\/[\s\S]*?\/\*END\*\//, '/*FIXTURE*/' + JSON.stringify(fx) + '/*END*/');
    return send('text/html;charset=utf-8', html);
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// --- Chrome over --remote-debugging-pipe -----------------------------------
const chrome = spawn(CHROME, [
  ...(process.env.E2E_HEADED ? [] : ['--headless=new']),
  '--enable-unsafe-extension-debugging', '--remote-debugging-pipe',
  '--no-first-run', '--no-default-browser-check', '--disable-sync', '--mute-audio',
  '--window-size=1280,720', `--user-data-dir=${profileDir}`,
  `--host-resolver-rules=MAP www.netflix.com 127.0.0.1:${port}, MAP multisub-api.ncchen99.workers.dev 127.0.0.1:${port}`,
  '--ignore-certificate-errors', // the service worker's requests too
  'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
const pipeIn = chrome.stdio[3];
const pipeOut = chrome.stdio[4];
let nextId = 1;
const pending = new Map();
let buf = Buffer.alloc(0);
pipeOut.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  let idx;
  while ((idx = buf.indexOf(0)) !== -1) {
    const raw = buf.subarray(0, idx).toString('utf8');
    buf = buf.subarray(idx + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }
});
function send(method, params = {}, sessionId) {
  const id = nextId++;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    pipeIn.write(JSON.stringify(payload) + '\0');
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function evaluate(sessionId, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
  return r.result.value;
}
async function openTab(url, width = 1280, height = 720) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Page.navigate', { url }, sessionId);
  return { targetId, sessionId };
}

// What the overlay shows, read top to bottom by where each line is drawn.
const OBSERVE = `(() => {
  const o = document.querySelector('#multisub-overlay');
  if (!o) return null;
  const shown = (el) => !!el && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;
  const lines = (el) => shown(el) ? Array.from(el.querySelectorAll('.ms-line')).map((l) => l.textContent) : [];
  const visual = Array.from(o.querySelectorAll('.ms-line')).filter((l) => shown(l.parentElement))
    .map((l) => ({ top: l.getBoundingClientRect().top, text: l.textContent })).sort((a, b) => a.top - b.top).map((l) => l.text);
  const px = (el) => parseFloat(getComputedStyle(el).fontSize);
  const t = o.querySelector('#multisub-text');
  const org = o.querySelector('#multisub-original');
  return { original: lines(org), text: lines(t), visual, scale: Math.round(px(t) / px(org) * 100) / 100,
    hint: shown(o.querySelector('#multisub-hint')) ? o.querySelector('#multisub-hint').textContent : '',
    bg: getComputedStyle(t).backgroundColor, nativeHidden: document.documentElement.classList.contains('multisub-native-hidden') };
})()`;

const SCENARIOS = [
  {
    name: 'netflix', mode: 'netflix',
    checkpoints: [
      { time: 6, shot: 'subtitle-order-fix-chrome-mode1-netflix-dialogue',
        original: ['-Did you touch the machine?', '-No, I swear.'], text: ['－你碰了機器嗎？', '－我發誓沒有。'] },
      { time: 10, shot: 'subtitle-order-fix-chrome-mode1-netflix-two-line',
        original: ['Nobody understands', 'the instructions.'], text: ['沒有人看得懂', '這些說明。'] }
    ]
  },
  {
    name: 'translate', mode: 'translate',
    cache: ['歡迎回到實驗室。', '－你碰過那台機器嗎？\n－我發誓沒有。', '沒有人看得懂\n這些說明。', '保持冷靜。'],
    checkpoints: [
      { time: 6, shot: 'subtitle-order-fix-chrome-mode2-translate-dialogue',
        original: ['-Did you touch the machine?', '-No, I swear.'], text: ['－你碰過那台機器嗎？', '－我發誓沒有。'] },
      { time: 10, shot: 'subtitle-order-fix-chrome-mode2-translate-two-line',
        original: ['Nobody understands', 'the instructions.'], text: ['沒有人看得懂', '這些說明。'] }
    ]
  },
  {
    // Cues up together without sharing their timing; the DFXP has its
    // positions on the <p>s, as Netflix's older files do.
    name: 'netflix, overlap', mode: 'netflix', set: 'overlap',
    checkpoints: [
      { time: 5.5, original: ['NO ENTRY'], text: ['禁止進入'] },
      { time: 7, original: ['NO ENTRY', "We can't go in there."], text: ['禁止進入', '我們不能進去。'] },
      { time: 13, shot: 'subtitle-order-fix-chrome-mode1-netflix-overlap',
        original: ['-Hurry up!', '-Wait for me!'], text: ['－快一點！', '－等等我！'] },
      { time: 19, original: ['-Nobody heard it?', '-No.'], text: ['－沒人聽到嗎？', '－沒有。'] }
    ]
  },
  {
    // Netflix's own line boxes, lower one first in the DOM and hidden by the
    // overlay. No engine is set up, so there is no second line.
    name: 'translate, page fallback', mode: 'translate', emptyPrimary: true,
    checkpoints: [
      { time: 6, original: ['-Did you touch the machine?', '-No, I swear.'], text: [] },
      { time: 10, original: ['Nobody understands', 'the instructions.'], text: [] }
    ]
  },
  {
    name: 'translate, free AI not offered in this country', mode: 'translate', region: true,
    checkpoints: [
      { time: 6, shot: 'region-unsupported-chrome-page', original: ['-Did you touch the machine?', '-No, I swear.'], text: [],
        hint: 'MultiSub：此地區不支援免費 AI，請改用自備金鑰' }
    ]
  }
];

let failures = 0;

// The popup, looking at the tab that was just refused. It opens as a tab of
// its own here, so "the active tab" is answered with the Netflix one.
async function checkRegionPopup(extId) {
  const label = 'popup, free AI not offered in this country';
  const popup = await openTab(`chrome-extension://${extId}/popup.html`, 332, 520);
  try {
    await sleep(800);
    await evaluate(popup.sessionId, `(async () => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (q) => query(q.active ? { url: 'https://www.netflix.com/*' } : q);
      await refreshTab();
      return true;
    })()`);
    await sleep(8000); // longer than background.js's retry delays (2 s, 6 s)
    const seen = await evaluate(popup.sessionId, `({
      alert: $('quotaExceededBanner').hidden ? '' : $('quotaExceededText').textContent,
      button: $('quotaByokBtn').getClientRects().length ? $('quotaByokBtn').textContent : '',
      meter: !$('quotaMeter').hidden, body: document.body.innerText })`);
    assert.equal(seen.alert, '此地區不支援免費 AI，請改用自備金鑰。', label);
    assert.equal(seen.button, '改用自己的金鑰', label + ': the way to your own key');
    assert.equal(seen.meter, false, label + ': no quota meter');
    assert.ok(!/重置|額度/.test(seen.body), label + ': nothing about a reset\n' + seen.body);
    const asked = apiCalls.filter((p) => p !== '/v1/register' && p !== '/v1/quota');
    assert.deepEqual(asked, ['/v1/translate'], label + ': asked once, no retry');
    console.log('ok   ' + label + ': ' + seen.alert + ' [' + seen.button + ']');
  } catch (e) {
    failures++;
    console.log('FAIL ' + label + '\n     ' + e.message);
  }
  if (SHOTS) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' }, popup.sessionId);
    fs.writeFileSync(path.join(SHOTS, 'region-unsupported-chrome-popup.png'), Buffer.from(data, 'base64'));
  }
  await send('Target.closeTarget', { targetId: popup.targetId });
}
try {
  // The throwaway certificate (netflix.com's HSTS rules out plain http).
  await send('Security.setIgnoreCertificateErrors', { ignore: true });
  const { id: extId } = await send('Extensions.loadUnpacked', { path: EXT_DIR });
  // The extension's own page, for its storage.
  const extPage = await openTab(`chrome-extension://${extId}/popup.html`, 400, 300);
  await sleep(800);
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  for (const sc of SCENARIOS) {
    set = sc.set || 'dialogue';
    emptyPrimary = !!sc.emptyPrimary;
    const storage = {
      settings: { enabled: true, mode: sc.mode, targetLang: 'zh-TW', annotateLevel: 'B1', fontScale: 1, bottomOffset: 10, prefsUpdatedAt: Date.now() },
      welcomeShown: true
    };
    if (sc.region) storage.config = { engine: 'hosted', hostedConsent: Date.now() };
    if (sc.cache) {
      storage['ms:' + MOVIE_ID + ':zh-TW:en'] = { v: 1, translations: sc.cache, savedAt: Date.now(), targetLang: 'zh-TW', sourceLang: 'en',
        ordered: true }; // as this version writes it; an older entry's reordered lines would be asked for again
    }
    await evaluate(extPage.sessionId, `chrome.storage.local.clear().then(() => chrome.storage.local.set(${JSON.stringify(storage)})).then(() => true)`);
    const tab = await openTab(`${ORIGIN}/watch/${MOVIE_ID}`);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(await evaluate(tab.sessionId, '!!(window.__fixture && window.__fixture.manifestFetched)').catch(() => false))) await sleep(100);
    if (process.env.DEBUG_ORDER) console.log(await evaluate(tab.sessionId, "location.href + ' | ' + document.title + ' | ' + document.body.innerText.slice(0, 200)").catch((e) => String(e)));
    for (const cp of sc.checkpoints) {
      await evaluate(tab.sessionId, `window.__fixture.seek(${cp.time}).then(() => true)`);
      let seen = null;
      const until = Date.now() + 12000;
      do {
        await sleep(150);
        seen = await evaluate(tab.sessionId, OBSERVE);
      } while (Date.now() < until && !(seen && JSON.stringify(seen.original) === JSON.stringify(cp.original) &&
        JSON.stringify(seen.text) === JSON.stringify(cp.text) && (!cp.hint || seen.hint === cp.hint)));
      const label = `${sc.name} @ ${cp.time}s`;
      try {
        assert.ok(seen, 'no overlay');
        assert.deepEqual(seen.original, cp.original, label + ': original line order');
        assert.deepEqual(seen.text, cp.text, label + ': second-language line order');
        assert.deepEqual(seen.visual, [...cp.original, ...cp.text], label + ': on-screen order, top to bottom');
        if (cp.hint) assert.equal(seen.hint, cp.hint, label + ': hint');
        if (cp.text.length) assert.equal(seen.scale, 0.8, label + ': second language at 80%');
        assert.equal(seen.bg, 'rgba(0, 0, 0, 0)', label + ': no background box (Netflix-style soft outline)');
        assert.equal(seen.nativeHidden, true, label + ': Netflix\'s own line hidden');
        console.log('ok   ' + label + ': ' + seen.visual.join(' / '));
      } catch (e) {
        failures++;
        console.log('FAIL ' + label + '\n     ' + e.message + '\n     seen: ' + JSON.stringify(seen));
      }
      if (SHOTS && cp.shot) {
        await sleep(300);
        const { data } = await send('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
        const out = path.join(SHOTS, cp.shot + SHOT_SUFFIX + '.png');
        fs.writeFileSync(out, Buffer.from(data, 'base64'));
        console.log('     screenshot ' + out);
      }
    }
    if (sc.region) await checkRegionPopup(extId);
    await send('Target.closeTarget', { targetId: tab.targetId });
  }
} catch (e) {
  failures++;
  console.log('FAIL setup: ' + (e && e.stack || e));
} finally {
  try { await send('Browser.close'); } catch (e) { /* already gone */ }
  chrome.kill();
  server.close();
  await sleep(500);
  try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* temp dir */ }
}
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall subtitle-order checks passed');
process.exit(failures ? 1 : 0);
