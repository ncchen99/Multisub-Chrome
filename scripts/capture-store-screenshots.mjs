#!/usr/bin/env node
// Captures authentic 1280x800 RGB JPEG screenshots of MultiSub for Chrome
// (Welcome, AI Engine settings, Subtitle Styles preview, Vocabulary Book, Popup)
// for the Chrome Web Store listing. Zero external dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const EXTENSION_DIR = path.join(REPO_ROOT, 'extension');
const OUT_DIR = path.join(REPO_ROOT, 'docs', 'store-assets');
fs.mkdirSync(OUT_DIR, { recursive: true });

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multisub-shots-'));

const child = spawn(CHROME, [
  '--headless=new',
  '--enable-unsafe-extension-debugging',
  '--remote-debugging-pipe',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--window-size=1280,800',
  `--user-data-dir=${profileDir}`,
  'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

const pipeIn = child.stdio[3];
const pipeOut = child.stdio[4];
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

async function saveShot(sessionId, name) {
  await sleep(500);
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const tmpPng = path.join(profileDir, name + '.png');
  const outJpg = path.join(OUT_DIR, name + '.jpg');
  fs.writeFileSync(tmpPng, Buffer.from(data, 'base64'));
  execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', tmpPng, '--out', outJpg], { stdio: 'ignore' });
  console.log('Saved', outJpg);
}

try {
  const { id: extId } = await send('Extensions.loadUnpacked', { path: EXTENSION_DIR });
  console.log('Loaded extension:', extId);

  const { targetId } = await send('Target.createTarget', { url: `chrome-extension://${extId}/options.html#general` });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await sleep(800);

  // Seed realistic demo state (NO real API key — fake demo marker only)
  await send('Runtime.evaluate', {
    awaitPromise: true,
    expression: `(async () => {
      await chrome.storage.local.set({
        config: {
          engine: 'auto',
          cloud: { provider: 'anthropic', model: 'claude-haiku-5-5', baseURL: '' },
          cloudConsent: { anthropic: Date.now() },
          onboardingCompleted: true,
          styles: {
            textColor: '#ffffff',
            backgroundColor: '#000000',
            backgroundOpacity: 0.55,
            outlineEnabled: true,
            outlineColor: '#000000',
            fontFamily: '"Netflix Sans", "Helvetica Neue", "Segoe UI", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif',
            lineHeight: 1.35,
            boldEnabled: false
          }
        },
        secrets: { anthropic: 'sk-ant-demo-placeholder-not-real' },
        settings: {
          enabled: true,
          mode: 'annotate',
          targetLang: 'zh-TW',
          annotateLevel: 'B1',
          fontScale: 1,
          bottomOffset: 10,
          mergedMode: true,
          prefsUpdatedAt: Date.now()
        },
        'vocab:80100172': {
          movieId: '80100172',
          seriesTitle: 'Stranger Things',
          episodeTitle: 'S1 E1: The Vanishing of Will Byers',
          seasonNumber: 1,
          sourceLang: 'en',
          targetLang: 'zh-TW',
          createdAt: new Date().toISOString(),
          words: [
            { word: 'reluctant', lemma: 'reluctant', pos: 'adjective', cefr: 'B2', definitionEn: 'unwilling and hesitant', translation: '不情願的、猶豫的', example: 'Despite the pressure from his colleagues, he was reluctant to sign the contract.', exampleTranslation: '儘管同事施加壓力，他仍然不願簽署這份合約。', cueIndex: 2 },
            { word: 'scrutinize', lemma: 'scrutinize', pos: 'verb', cefr: 'C1', definitionEn: 'examine or inspect closely and thoroughly', translation: '仔細審查、細看', example: 'The detective decided to scrutinize every detail of the security footage.', exampleTranslation: '偵探決定仔細檢視監視器畫面的每一個細節。', cueIndex: 5 },
            { word: 'meticulous', lemma: 'meticulous', pos: 'adjective', cefr: 'C2', definitionEn: 'showing great attention to detail; very careful and precise', translation: '一絲不苟的、極為仔細的', example: 'Her meticulous preparation ensured the experiment ran without a single hitch.', exampleTranslation: '她一絲不苟的準備確保了實驗毫無差錯地進行。', cueIndex: 8 },
            { word: 'jeopardize', lemma: 'jeopardize', pos: 'verb', cefr: 'B2', definitionEn: 'put someone or something into a situation in which there is a danger of loss or failure', translation: '危及、損害', example: 'Leaking confidential documents could jeopardize the entire investigation.', exampleTranslation: '洩漏機密文件可能會危及整個調查行動。', cueIndex: 11 },
            { word: 'ambiguous', lemma: 'ambiguous', pos: 'adjective', cefr: 'B2', definitionEn: 'open to more than one interpretation; not having one obvious meaning', translation: '模稜兩可的、含糊不清的', example: 'The witness gave an ambiguous answer that left the jury puzzled.', exampleTranslation: '證人給出了一個模稜兩可的回答，讓陪審團感到困惑。', cueIndex: 14 }
          ]
        }
      });
    })()`
  }, sessionId);

  // 1. General & AI Engine
  await send('Page.navigate', { url: `chrome-extension://${extId}/options.html#general` }, sessionId);
  await sleep(900);
  await saveShot(sessionId, '01-options-general');

  // 2. Subtitle Styles Live Preview
  await send('Page.navigate', { url: `chrome-extension://${extId}/options.html#styles` }, sessionId);
  await sleep(700);
  await saveShot(sessionId, '02-options-styles');

  // 3. Vocabulary Book (CEFR + pronunciation)
  await send('Page.navigate', { url: `chrome-extension://${extId}/options.html#vocab` }, sessionId);
  await sleep(700);
  await saveShot(sessionId, '03-options-vocab');

  // 4. Welcome / 3-mode overview
  await send('Page.navigate', { url: `chrome-extension://${extId}/options.html#welcome` }, sessionId);
  await sleep(700);
  await saveShot(sessionId, '04-options-welcome');

  // 5. Small promo tile (440x280) rendered cleanly via HTML
  const promoHtml = `data:text/html;charset=utf-8,` + encodeURIComponent(`<!DOCTYPE html>
  <html><body style="margin:0;width:440px;height:280px;display:flex;flex-direction:column;align-items:center;justify-content:center;background:linear-gradient(135deg,#18181b 0%,#27272a 100%);color:#fff;font-family:-apple-system,BlinkMacSystemFont,'PingFang TC','Microsoft JhengHei',sans-serif;text-align:center;">
    <svg width="72" height="72" viewBox="0 0 64 64" style="margin-bottom:10px;">
      <rect x="6" y="24" width="52" height="14" rx="5" fill="#ffffff"/>
      <rect x="14" y="40" width="36" height="12" rx="5" fill="#e5232f"/>
    </svg>
    <div style="font-size:32px;font-weight:800;letter-spacing:-0.02em;">MultiSub</div>
    <div style="margin-top:8px;font-size:15px;color:#d4d4d8;">Netflix 雙語字幕 · AI 翻譯 · 生字標註</div>
    <div style="margin-top:16px;display:flex;gap:8px;font-size:11px;">
      <span style="padding:4px 10px;border-radius:99px;background:rgba(255,255,255,0.12);">Windows &amp; macOS</span>
      <span style="padding:4px 10px;border-radius:99px;background:rgba(229,35,47,0.35);color:#fca5a5;">BYOK &amp; Ollama</span>
    </div>
  </body></html>`);
  await send('Emulation.setDeviceMetricsOverride', { width: 440, height: 280, deviceScaleFactor: 1, mobile: false }, sessionId);
  await send('Page.navigate', { url: promoHtml }, sessionId);
  await sleep(500);
  await saveShot(sessionId, 'promo-440x280');

} finally {
  try { child.kill('SIGKILL'); } catch (e) {}
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
}
