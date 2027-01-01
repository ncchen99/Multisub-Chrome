// Toolbar popup for MultiSub. Loaded after shared.js and ui-select.js.
// Normal operation shows no status at all; only problems (and light
// progress while a job runs) are surfaced.
'use strict';

const api = typeof browser !== 'undefined' ? browser : chrome;
const MS = globalThis.MS;
const $ = (id) => document.getElementById(id);

const AUTO_TRACK_VALUE = '__auto__';
const STATUS_POLL_MS = 2000;
const ENGINE_POLL_MS = 4000;
const FIRST_PING_WAIT_MS = 2500;
const NETFLIX_URL = /^https?:\/\/([^/]+\.)?netflix\.com\//i;

let settings = MS.mergeSettings(null);

const view = {
  tab: null,
  isNetflix: false,
  hasPermission: true,
  status: null,
  statusFailed: false,
  statusDetail: '',
  engineOk: null,
  engineDetail: '',
  engine: null,
  quota: null,
  bannerKey: '',
  statusKey: '',
  tracksKey: ''
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function send(msg) {
  try {
    return (await api.runtime.sendMessage(msg)) ||
      { ok: false, error: 'native-unavailable', detail: '背景服務沒有回應' };
  } catch (e) {
    return { ok: false, error: 'native-unavailable', detail: String((e && e.message) || e) };
  }
}

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function saveSettingsNow() {
  return api.storage.local.set({ settings: MS.storedSettings(settings) }).catch(() => {});
}

let saveTimer = null;
function saveSettingsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettingsNow, 150);
}

function sendPrefs() {
  send({ type: 'set-prefs', prefs: MS.prefsOf(settings) });
}

function setPrefs(patch) {
  settings = Object.assign({}, settings, patch, { prefsUpdatedAt: Date.now() });
  saveSettingsNow().then(refreshTabSoon);
  sendPrefs();
  render();
}

let refreshTabTimers = [];
function refreshTabSoon() {
  for (const t of refreshTabTimers) clearTimeout(t);
  refreshTabTimers = [80, 500].map((ms) => setTimeout(refreshTab, ms));
}

function previewDisplay() {
  if (!view.tab || !view.isNetflix) return;
  try {
    Promise.resolve(api.tabs.sendMessage(view.tab.id, {
      type: 'preview-display', fontScale: settings.fontScale, bottomOffset: settings.bottomOffset
    })).catch(() => {});
  } catch (e) { /* tab gone */ }
}

function stylesEqual(a, b) {
  return Object.keys(MS.DEFAULT_STYLES).every((k) => (a || {})[k] === (b || {})[k]);
}

api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    settings = MS.mergeSettings(changes.settings.newValue);
    render();
  }
  if (changes.config || changes.hostedAuth) {
    refreshEngine();
  }
});

// ---------------------------------------------------------------------------
// Static controls
// ---------------------------------------------------------------------------
function buildStaticControls() {
  for (const lang of MS.LANGUAGES) $('targetLang').appendChild(option(lang.code, lang.label));
  for (const level of MS.LEVELS) $('annotateLevel').appendChild(option(level.id, level.label));
  MSSelect.enhanceAll(document);

  const seg = $('modeSwitch');
  for (const m of MS.MODES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.mode = m.id;
    b.textContent = m.short;
    b.title = m.label;
    b.addEventListener('click', () => {
      if (settings.mode !== m.id) setPrefs({ mode: m.id });
    });
    seg.appendChild(b);
  }
  radioKeys(seg, (btn) => { if (settings.mode !== btn.dataset.mode) setPrefs({ mode: btn.dataset.mode }); });
}

function radioKeys(group, choose) {
  group.addEventListener('keydown', (e) => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (!(e.key in keys)) return;
    const buttons = Array.from(group.querySelectorAll('[role="radio"]'));
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = buttons[(i + keys[e.key] + buttons.length) % buttons.length];
    choose(next);
    next.focus();
  });
}

function setRadioGroup(group, selectedId) {
  for (const b of group.querySelectorAll('[role="radio"]')) {
    const on = b.dataset.mode === selectedId;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render() {
  $('enabled').checked = settings.enabled;
  renderMain();
  renderQuotaChip();
  renderDisplaySettings();
  renderStatus();
  renderBanner();
}

function renderMain() {
  setRadioGroup($('modeSwitch'), settings.mode);
  $('targetLang').value = settings.targetLang;
  $('annotateLevel').value = settings.annotateLevel;
  $('levelField').hidden = settings.mode !== 'annotate';
}

// Quota meter: share of today's free credits used. Green while some are
// left, red at 100%. The 「額度用完」 alert only shows when a job was
// actually refused: a title already unlocked today keeps working at 100%.
function quotaUsedPercent(q) {
  if (!q || typeof q.limit !== 'number' || q.limit <= 0 || typeof q.remaining !== 'number') return null;
  const used = Math.max(0, Math.min(q.limit, q.limit - q.remaining));
  return Math.round((used / q.limit) * 100);
}

function renderQuotaChip() {
  const meter = $('quotaMeter');
  const banner = $('quotaExceededBanner');
  const eng = view.engine;
  const hosted = !!(eng && view.engineOk === true && eng.active === 'hosted' && !eng.needsConsent);
  // No free AI in this country: nothing to meter, and no reset to wait for.
  const region = hosted && !!(view.status && view.status.errorCode === 'region-unsupported');
  const pct = hosted && !region ? quotaUsedPercent(view.quota) : null;
  meter.hidden = pct == null;
  if (pct != null) {
    $('quotaMeterText').textContent = '已用 ' + pct + '%';
    $('quotaMeterFill').style.width = pct + '%';
    const bar = $('quotaMeterBar');
    bar.setAttribute('aria-valuenow', String(pct));
    bar.setAttribute('aria-valuetext', '已用 ' + pct + '%');
    meter.classList.toggle('full', pct >= 100);
    meter.classList.toggle('low', pct >= 66 && pct < 100);
  }
  const refused = region || (hosted && !!(view.status && view.status.errorCode === 'quota-exceeded'));
  banner.hidden = !refused;
  if (refused) {
    $('quotaExceededText').textContent = region ? MS.errorText('region-unsupported') + '。'
      : '今日免費額度已用完' + resetTimeText(view.quota) + '。';
  }
}

function resetTimeText(q) {
  try {
    const t = q && q.resetAt ? new Date(q.resetAt) : null;
    if (t && !Number.isNaN(t.getTime())) return '，' + t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' 重置';
  } catch (e) { /* ignore */ }
  return '，明天重置';
}

function renderDisplaySettings() {
  if (document.activeElement !== $('fontScale')) $('fontScale').value = settings.fontScale;
  if (document.activeElement !== $('bottomOffset')) $('bottomOffset').value = settings.bottomOffset;
  renderDisplayValues();
}

function renderDisplayValues() {
  $('fontScaleValue').textContent = Math.round(settings.fontScale * 100) + '%';
  $('bottomOffsetValue').textContent = settings.bottomOffset + '%';
  const lines = $('displayPreviewLines');
  lines.style.fontSize = (11 * settings.fontScale).toFixed(1) + 'px';
  lines.style.bottom = Math.max(2, settings.bottomOffset) + '%';
}

// Empty text hides the status line. `busy` adds a small spinner.
function setStatus(text, cls, action, busy) {
  text = text || '';
  const key = text + '|' + (cls || '') + '|' + (action ? action.label : '') + '|' + !!busy;
  if (key === view.statusKey) return;
  view.statusKey = key;
  const node = $('statusText');
  node.textContent = text;
  node.className = 'status-text' + (cls ? ' ' + cls : '');
  $('statusSpinner').hidden = !(busy && text);
  const button = $('statusAction');
  button.hidden = !action;
  if (action) {
    button.textContent = action.label;
    button.onclick = action.run;
  } else {
    button.onclick = null;
  }
}

function renderStatus() {
  if (!settings.enabled || !view.hasPermission || !view.isNetflix) { setStatus(''); return; }
  const st = view.status;
  if (!st || !st.onWatchPage) { setStatus(''); return; }
  if (st.mode && st.mode !== settings.mode) { setStatus('切換中…', '', null, true); return; }
  const lang = MS.languageName(settings.targetLang);
  const progress = st.totalCues ? ' ' + st.translatedCount + ' / ' + st.totalCues : '';
  switch (st.status) {
    case 'waiting-tracks':
    case 'fetching':
      setStatus('讀取字幕中…', '', null, true);
      return;
    case 'ready':
      if (st.secondState === 'none') {
        setStatus('這部片沒有官方' + lang + '字幕', '', {
          label: '改用 AI 翻譯', run: () => setPrefs({ mode: 'translate' })
        });
      } else if (st.secondState === 'failed') {
        setStatus('官方' + lang + '字幕讀取失敗', 'err', { label: '重新整理', run: reloadNetflixTab });
      } else {
        setStatus('');
      }
      return;
    case 'translating':
      setStatus('翻譯中' + progress, '', null, true);
      return;
    case 'annotating':
      setStatus('標註中' + progress, '', null, true);
      return;
    case 'done':
      if (st.partialMissing > 0 && st.totalCues) {
        setStatus('還有 ' + st.partialMissing + ' 句稍後補上', '', null, true);
      } else {
        setStatus('');
      }
      return;
    case 'passthrough':
      setStatus('');
      return;
    case 'fallback':
      if (settings.mode === 'netflix') {
        setStatus('沒抓到字幕，請重新整理頁面', 'err', { label: '重新整理', run: reloadNetflixTab });
      } else if (st.errorCode && !['quota-exceeded', 'region-unsupported'].includes(st.errorCode)) {
        setStatus(MS.errorText(st.errorCode), 'err');
      } else {
        setStatus('');
      }
      return;
    case 'error':
      if (st.errorCode === 'quota-exceeded' || st.errorCode === 'region-unsupported') {
        setStatus(''); // the quota alert says it
      } else if (st.errorCode === 'consent-required') {
        setStatus('使用內建 AI 前需要你的同意', 'err', { label: '前往同意', run: () => openOptionsAndClose('general') });
      } else if (st.errorCode === 'engine-not-ready') {
        setStatus('還沒設定 AI 引擎', 'err', { label: '前往設定', run: () => openOptionsAndClose('general') });
      } else {
        setStatus(MS.errorText(st.errorCode), 'err');
      }
      return;
    default:
      setStatus('');
  }
}

function renderBanner() {
  let text = '';
  let action = null;
  if (!view.hasPermission) {
    text = 'MultiSub 還沒有 Netflix 的存取權限';
    action = { label: '允許存取', run: requestNetflixAccess };
  } else if (view.isNetflix && view.statusFailed) {
    text = '重新整理 Netflix 分頁後才會啟用';
    action = { label: '重新整理', run: reloadNetflixTab };
  } else if (view.engineOk === false) {
    text = MS.errorText('native-unavailable') + (view.engineDetail ? '（' + view.engineDetail + '）' : '');
  } else if (view.engineOk === true && view.engine && view.engine.active === 'hosted' && view.engine.needsConsent) {
    text = '使用內建 AI 前，需要先同意資料使用說明';
    action = { label: '前往同意', run: () => openOptionsAndClose('general') };
  } else if (view.engineOk === true && view.engine && !view.engine.active) {
    text = '還沒設定 AI 引擎。內建 AI 或自備金鑰擇一即可';
    action = { label: '前往設定', run: () => openOptionsAndClose('general') };
  }
  const key = text + '|' + (action ? action.label : '');
  if (key === view.bannerKey) return;
  view.bannerKey = key;
  $('banner').hidden = !text;
  $('bannerText').textContent = text;
  const button = $('bannerAction');
  button.hidden = !action;
  button.textContent = action ? action.label : '';
  button.onclick = action ? action.run : null;
}

// ---------------------------------------------------------------------------
// Netflix tab and diagnostics
// ---------------------------------------------------------------------------
async function activeTab() {
  try {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  } catch (e) {
    return null;
  }
}

async function hasNetflixAccess() {
  try {
    if (!api.permissions || !api.permissions.contains) return true;
    return await api.permissions.contains({ origins: MS.NETFLIX_ORIGINS.slice() });
  } catch (e) {
    return true;
  }
}

function requestNetflixAccess() {
  let request;
  try {
    request = api.permissions.request({ origins: MS.NETFLIX_ORIGINS.slice() });
  } catch (e) {
    return;
  }
  Promise.resolve(request).then(async (granted) => {
    if (!granted) return;
    view.hasPermission = true;
    renderBanner();
    let tabs = [];
    try { tabs = await api.tabs.query({ url: MS.NETFLIX_ORIGINS.slice() }); } catch (e) { /* ignore */ }
    for (const t of tabs) api.tabs.reload(t.id).catch(() => {});
  }).catch(() => {});
}

function reloadNetflixTab() {
  if (view.tab) api.tabs.reload(view.tab.id).catch(() => {});
}

async function refreshTab() {
  const tab = await activeTab();
  view.tab = tab;
  view.hasPermission = await hasNetflixAccess();
  let status = null;
  let detail = '';
  if (tab) {
    try {
      status = await api.tabs.sendMessage(tab.id, { type: 'get-status' });
      if (!status) detail = '分頁沒有回應';
    } catch (e) {
      status = null;
      detail = String((e && e.message) || e);
    }
  }
  view.statusDetail = status ? '' : detail;
  view.isNetflix = !!status || !!(tab && tab.url && NETFLIX_URL.test(tab.url));
  view.statusFailed = view.isNetflix && !status;
  view.status = status || null;
  const showNetflix = !view.isNetflix && view.hasPermission;
  $('openNetflix').hidden = !showNetflix;
  $('openNetflixSep').hidden = !showNetflix;
  $('vocabSection').hidden = !(status && status.onWatchPage);
  renderBanner();
  renderQuotaChip();
  renderStatus();
  renderTracks();
  updateOrganizeVocab();
}

function renderTracks() {
  const st = view.status;
  const tracks = st && st.onWatchPage && Array.isArray(st.tracks) ? st.tracks : [];
  $('trackField').hidden = !tracks.length;
  if (!tracks.length) return;
  const select = $('sourceTrack');
  const key = tracks.map((t) => t.id).join(',');
  if (key !== view.tracksKey) {
    view.tracksKey = key;
    select.textContent = '';
    select.appendChild(option(AUTO_TRACK_VALUE, '跟隨 Netflix'));
    for (const t of tracks) {
      select.appendChild(option(t.id, t.label + (t.forced ? '（強制）' : '') + (/closed/i.test(t.trackType) ? '（CC）' : '')));
    }
  }
  if (!MSSelect.isBusy(select)) {
    select.value = st.sourceMode === 'manual' && st.activeTrackId ? st.activeTrackId : AUTO_TRACK_VALUE;
  }
}

async function onTrackPicked() {
  if (!view.tab) return;
  const value = $('sourceTrack').value;
  try {
    if (value === AUTO_TRACK_VALUE) await api.tabs.sendMessage(view.tab.id, { type: 'set-track-auto' });
    else await api.tabs.sendMessage(view.tab.id, { type: 'set-track', trackId: value });
  } catch (e) { /* tab gone */ }
}

async function notifyEngineChanged() {
  let tabs = [];
  try { tabs = await api.tabs.query({ url: MS.NETFLIX_ORIGINS.slice() }); } catch (e) { /* ignore */ }
  if (!tabs.length && view.tab && view.isNetflix) tabs = [view.tab];
  for (const t of tabs) api.tabs.sendMessage(t.id, { type: 'engine-changed' }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Engine & Quota
// ---------------------------------------------------------------------------
function engineSignature(engine) {
  if (!engine) return 'none';
  return [engine.active, engine.provider, engine.model, engine.hasKey, engine.baseURL].join('|');
}

async function refreshEngine() {
  const res = await send({ type: 'ping-native' });
  const wasOk = view.engineOk;
  view.engineOk = !!(res && res.ok);
  view.engineDetail = view.engineOk ? '' : [res && res.error, res && res.detail].filter(Boolean).join('：');
  if (view.engineOk) {
    let next = settings;
    if (res.styles && !stylesEqual(res.styles, settings.styles)) {
      next = Object.assign({}, next, { styles: Object.assign({}, MS.DEFAULT_STYLES, res.styles) });
    }
    const rec = MS.reconcilePrefs(next, res.prefs);
    if (rec.adopt) next = Object.assign({}, rec.adopt, { styles: next.styles });
    if (next !== settings) {
      settings = next;
      saveSettingsNow();
      render();
    }
    if (rec.push) sendPrefs();
    const changed = engineSignature(res.engine) !== engineSignature(view.engine);
    const known = view.engine !== null;
    view.engine = res.engine || null;
    if (res.quota) view.quota = res.quota;
    if (changed || wasOk !== true || res.quota) renderQuotaChip();
    if (changed && known && view.engine && view.engine.active) notifyEngineChanged();
  } else if (wasOk !== false) {
    renderQuotaChip();
  }
  renderBanner();
}

async function registerSignalsAndRefreshQuota() {
  try {
    const signals = MS.collectDeviceSignals && MS.collectDeviceSignals();
    if (signals) {
      const reg = await send({ type: 'hosted-register-signals', signals: signals });
      if (reg && reg.quota) {
        view.quota = reg.quota;
        renderQuotaChip();
      }
    }
    if (view.engine && view.engine.active === 'hosted' && !view.quota) {
      const q = await send({ type: 'hosted-refresh-quota' });
      if (q && q.ok && q.quota) {
        view.quota = q.quota;
        renderQuotaChip();
      }
    }
  } catch (e) { /* best effort */ }
}

async function openOptionsPage(hash) {
  return send({ type: 'open-options', hash: hash || 'general' });
}

async function openOptionsAndClose(hash) {
  const res = await openOptionsPage(hash);
  if (res && res.ok) window.close();
  return res;
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------
const vocabView = {
  movieId: null,
  status: null,
  inFlight: false,
  openNote: '',
  openNoteErr: false
};
const VOCAB_ACTIVE_STATES = ['handing-off', 'queued', 'running'];

function vocabActive() {
  return !!vocabView.status && VOCAB_ACTIVE_STATES.includes(vocabView.status.state);
}

function updateOrganizeVocab() {
  const st = view.status;
  const movieId = st && st.onWatchPage && st.movieId ? String(st.movieId) : null;
  if (movieId !== vocabView.movieId) {
    vocabView.movieId = movieId;
    vocabView.status = null;
    if (movieId) refreshVocabStatus();
  } else if (movieId && vocabActive() && vocabView.status.state !== 'handing-off') {
    refreshVocabStatus();
  }
  renderOrganizeVocab();
}

function renderOrganizeVocab() {
  const button = $('organizeVocab');
  const hint = $('organizeVocabHint');
  const st = view.status;
  const tracks = st && st.onWatchPage && Array.isArray(st.tracks) ? st.tracks : [];
  const active = tracks.find((t) => t.id === st.activeTrackId);
  const english = !!active && MS.normalizeBcp47(active.language) === 'en';
  button.disabled = !english || vocabActive();
  const reason = '生詞本只支援英文字幕';
  if (!english && tracks.length) {
    hint.textContent = reason;
    hint.className = 'hint';
  } else if (english && hint.textContent === reason) {
    hint.textContent = '';
  }
  renderVocabStatus();
}

function vocabStatusLines(status) {
  const wait = '約需 1–2 分鐘，可以繼續看片';
  switch (status.state) {
    case 'handing-off':
      return { text: '正在送出本集字幕…', busy: true };
    case 'queued':
      return { text: '排隊等待整理中…', sub: wait, busy: true };
    case 'running': {
      if (!(status.done > 0)) return { text: '準備整理單字…', sub: wait, busy: true };
      const count = status.total > 0 ? '（' + status.done + '/' + status.total + '）' : '…';
      return { text: '整理中' + count, sub: wait, busy: true };
    }
    case 'done':
      return { text: '整理好了：' + (status.wordCount || 0) + ' 個單字', cls: 'ok', open: true };
    case 'failed':
      return { text: organizeVocabErrorText(status.code, status.message), cls: 'err' };
    default:
      return null;
  }
}

function renderVocabStatus() {
  const lines = vocabView.status ? vocabStatusLines(vocabView.status) : null;
  $('vocabStatus').hidden = !lines;
  if (!lines) return;
  $('vocabSpinner').hidden = !lines.busy;
  const text = $('vocabStatusText');
  text.textContent = lines.text;
  text.className = 'vocab-status-text' + (lines.cls ? ' ' + lines.cls : '');
  const sub = $('vocabStatusSub');
  const note = lines.open && vocabView.openNote;
  sub.textContent = note || lines.sub || '';
  sub.className = 'vocab-status-sub' + (note && vocabView.openNoteErr ? ' err' : '');
  $('openVocab').hidden = !lines.open;
}

async function refreshVocabStatus() {
  const movieId = vocabView.movieId;
  if (!movieId || vocabView.inFlight) return;
  vocabView.inFlight = true;
  let res;
  try {
    res = await send({ type: 'vocab-status', movieId: movieId });
  } finally {
    vocabView.inFlight = false;
  }
  if (movieId !== vocabView.movieId || (vocabView.status && vocabView.status.state === 'handing-off')) return;
  if (!res || !res.ok) return;
  const next = res.state === 'none' ? null : res;
  if (!next || !vocabView.status || next.state !== vocabView.status.state) {
    vocabView.openNote = '';
    vocabView.openNoteErr = false;
  }
  vocabView.status = next;
  renderOrganizeVocab();
}

function organizeVocabErrorText(code, detail) {
  const again = '再整理一次';
  switch (code) {
    case 'non-english': return '生詞本只支援英文字幕';
    case 'no-episode': return '等字幕載入後再試一次';
    case 'open-failed': return '無法開啟生詞本頁面，請重試';
    case 'tab-unreachable': return '連不到 Netflix 分頁';
    case 'native-unavailable': return MS.errorText(code);
    case 'quota-exceeded':
    case 'region-unsupported': return MS.errorText(code);
    case 'engine-not-ready': return '還沒設定 AI 引擎。請先到設定頁設定好後' + again;
    case 'consent-required': return '使用免費 AI 前請先到設定頁同意，之後' + again;
    case 'rate-limited': return 'AI 請求太頻繁，等一分鐘再整理一次';
    case 'auth-failed':
    case 'provider-quota':
    case 'network':
    case 'provider-error':
      return '整理失敗：' + MS.errorText(code);
    case 'vocab-empty': return '沒整理出單字，可能是 AI 服務連不上，稍後' + again;
    case 'vocab-interrupted': return '整理到一半中斷了，' + again + '就好';
    case 'vocab-not-started': return '整理未能開始，請' + again;
    default: return detail || '整理失敗，請再試一次（' + (code || 'unknown') + '）';
  }
}

async function onOrganizeVocab() {
  const hint = $('organizeVocabHint');
  hint.textContent = '';
  hint.className = 'hint';
  if (!view.tab) return;
  vocabView.status = { state: 'handing-off' };
  vocabView.openNote = '';
  renderOrganizeVocab();
  let res;
  try {
    res = await api.tabs.sendMessage(view.tab.id, { type: 'organize-vocab' });
  } catch (e) {
    res = { ok: false, error: 'tab-unreachable' };
  }
  if (!res || !res.ok) {
    vocabView.status = null;
    hint.textContent = organizeVocabErrorText(res && res.error, res && res.detail);
    hint.className = 'hint err';
    renderOrganizeVocab();
    return;
  }
  vocabView.status = { state: 'queued' };
  renderOrganizeVocab();
  refreshVocabStatus();
}

async function onOpenVocab() {
  const res = await openOptionsAndClose('vocab');
  if (!res || !res.ok) {
    vocabView.openNoteErr = true;
    vocabView.openNote = '無法開啟生詞本頁面';
    renderVocabStatus();
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function bindEvents() {
  $('enabled').addEventListener('change', (e) => {
    settings = Object.assign({}, settings, { enabled: e.target.checked });
    saveSettingsNow();
    render();
  });

  $('openSettingsGear').addEventListener('click', () => openOptionsAndClose('general'));
  $('quotaByokBtn').addEventListener('click', () => openOptionsAndClose('general'));

  $('targetLang').addEventListener('change', (e) => setPrefs({ targetLang: e.target.value }));
  $('annotateLevel').addEventListener('change', (e) => setPrefs({ annotateLevel: e.target.value }));

  $('fontScale').addEventListener('input', (e) => {
    settings = Object.assign({}, settings, { fontScale: parseFloat(e.target.value) });
    renderDisplayValues();
    previewDisplay();
    saveSettingsSoon();
  });
  $('bottomOffset').addEventListener('input', (e) => {
    settings = Object.assign({}, settings, { bottomOffset: parseInt(e.target.value, 10) });
    renderDisplayValues();
    previewDisplay();
    saveSettingsSoon();
  });
  for (const id of ['fontScale', 'bottomOffset']) {
    $(id).addEventListener('change', () => {
      clearTimeout(saveTimer);
      saveSettingsNow();
    });
  }
  $('resetDisplay').addEventListener('click', () => {
    settings = Object.assign({}, settings, {
      fontScale: MS.DEFAULT_SETTINGS.fontScale, bottomOffset: MS.DEFAULT_SETTINGS.bottomOffset
    });
    renderDisplaySettings();
    previewDisplay();
    saveSettingsNow();
  });
  $('sourceTrack').addEventListener('change', onTrackPicked);
  $('organizeVocab').addEventListener('click', onOrganizeVocab);
  $('openVocab').addEventListener('click', onOpenVocab);
  $('openOptions').addEventListener('click', () => openOptionsAndClose('general'));
  $('openNetflix').addEventListener('click', () => {
    api.tabs.create({ url: 'https://www.netflix.com/' }).catch(() => {});
    window.close();
  });
}

async function init() {
  buildStaticControls();
  bindEvents();
  try {
    const res = await api.storage.local.get('settings');
    settings = MS.mergeSettings(res && res.settings);
  } catch (e) { /* defaults */ }
  await Promise.race([Promise.all([refreshEngine(), refreshTab()]), sleep(FIRST_PING_WAIT_MS)]);
  render();
  document.body.classList.remove('loading');
  registerSignalsAndRefreshQuota();
  setInterval(refreshTab, STATUS_POLL_MS);
  setInterval(refreshEngine, ENGINE_POLL_MS);
}

init();
