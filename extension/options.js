// MultiSub for Chrome — Minimalist Options, Styles, Vocabulary & About Dashboard.
// Loaded after shared.js, lib/language-names.js, lib/config.js, lib/cloud-llm.js.
'use strict';

// Single top-level constant for easy editing.
const SUPPORT_URL = 'https://buymeacoffee.com/ncchen';
const USD_TO_TWD = 32;

const api = typeof browser !== 'undefined' ? browser : chrome;
const MS = globalThis.MS;
const MSConfig = globalThis.MSConfig;
const MSCloudLLM = globalThis.MSCloudLLM;
const $ = (id) => document.getElementById(id);

const VALID_TABS = new Set(['general', 'styles', 'vocab', 'about']);
const CUSTOM_MODEL_OPTION = '__custom__';

const FONT_OPTIONS = [
  { title: '預設（Netflix Sans）', css: MS.DEFAULT_STYLES.fontFamily },
  { title: '系統預設', css: 'system-ui, -apple-system, "Segoe UI", "PingFang TC", "Microsoft JhengHei", sans-serif' },
  { title: '襯線體', css: 'Georgia, "Noto Serif TC", "PMingLiU", serif' }
];

const STYLE_PRESETS = [
  {
    id: 'classic',
    name: '經典雙語',
    desc: '平衡清晰白字與半透黑底',
    styles: Object.assign({}, MS.DEFAULT_STYLES)
  },
  {
    id: 'minimal',
    name: '極簡純白',
    desc: '無底框純白字，清爽不擋畫面',
    styles: {
      textColor: '#ffffff',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      outlineEnabled: true,
      outlineColor: '#000000',
      fontFamily: FONT_OPTIONS[1].css,
      lineHeight: 1.3,
      boldEnabled: false
    }
  },
  {
    id: 'cinema',
    name: '電影院',
    desc: '柔和暖金襯線字體與影院底色',
    styles: {
      textColor: '#ffd966',
      backgroundColor: '#000000',
      backgroundOpacity: 0.65,
      outlineEnabled: true,
      outlineColor: '#000000',
      fontFamily: FONT_OPTIONS[2].css,
      lineHeight: 1.4,
      boldEnabled: false
    }
  },
  {
    id: 'focus',
    name: '學習專注',
    desc: '高對比粗體深底，生字標註最清楚',
    styles: {
      textColor: '#ffffff',
      backgroundColor: '#0b1020',
      backgroundOpacity: 0.8,
      outlineEnabled: true,
      outlineColor: '#000000',
      fontFamily: FONT_OPTIONS[1].css,
      lineHeight: 1.45,
      boldEnabled: true
    }
  }
];

const state = {
  tab: 'general',
  settings: MS.mergeSettings(null),
  styles: Object.assign({}, MS.DEFAULT_STYLES),
  engineData: null, // { cloud, engineKind, hasKeys, cloudConsent, onboardingCompleted, engine, quota, hostedUsage }
  quota: null,
  hostedUsage: null,
  fetchedModels: {}, // provider -> string[]
  vocabEpisodes: [],
  vocabStatuses: [],
  selectedMovieId: null,
  selectedLevel: 'ALL',
  vocabSearch: '',
  vocabPollTimer: null,
  cacheEntries: []
};

async function send(msg) {
  try {
    return (await api.runtime.sendMessage(msg)) || { ok: false, error: 'empty-response' };
  } catch (e) {
    return { ok: false, error: 'native-unavailable', detail: String((e && e.message) || e) };
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

// ---------------------------------------------------------------------------
// Navigation (with #welcome and #cache hash compatibility)
// ---------------------------------------------------------------------------
function resolveHashRoute() {
  const raw = String(window.location.hash || '').replace(/^#/, '');
  if (raw === 'welcome') return { tab: 'general', openCache: false };
  if (raw === 'cache') return { tab: 'general', openCache: true };
  return { tab: VALID_TABS.has(raw) ? raw : 'general', openCache: false };
}

function showTab(tab, opts) {
  const target = VALID_TABS.has(tab) ? tab : 'general';
  state.tab = target;
  for (const link of document.querySelectorAll('.nav-item')) {
    const on = link.dataset.tab === state.tab;
    link.classList.toggle('active', on);
    link.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.hidden = panel.dataset.panel !== state.tab;
  }
  if (state.tab === 'general') {
    refreshEngine();
    refreshCache();
    if (opts && opts.openCache) {
      const drawer = $('advancedCache');
      if (drawer) {
        drawer.open = true;
        drawer.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }
  if (state.tab === 'vocab') refreshVocab();
  if (state.tab === 'about') refreshAboutUsage();
}

// ---------------------------------------------------------------------------
// Shared Preferences
// ---------------------------------------------------------------------------
async function savePrefs(patch) {
  state.settings = Object.assign({}, state.settings, patch, { prefsUpdatedAt: Date.now() });
  await api.storage.local.set({ settings: MS.storedSettings(state.settings) }).catch(() => {});
  await send({ type: 'set-prefs', prefs: MS.prefsOf(state.settings) });
  syncPrefControls();
}

function syncPrefControls() {
  $('genMode').value = state.settings.mode;
  $('genTargetLang').value = state.settings.targetLang;
  $('genAnnotateLevel').value = state.settings.annotateLevel;
}

function renderWelcomeTip() {
  const completed = !!(state.engineData && state.engineData.onboardingCompleted);
  $('welcomeTip').hidden = completed;
}

// ---------------------------------------------------------------------------
// AI Engine (Default Free Hosted AI + Collapsed BYOK Drawer)
// ---------------------------------------------------------------------------
function selectedProviderId() {
  return $('aiProvider').value || 'anthropic';
}

function currentConsentKey() {
  const provider = selectedProviderId();
  return MSConfig.consentKey(provider, $('aiBaseUrl').value.trim());
}

function updateEngineHeaderPill() {
  const eng = state.engineData && state.engineData.engine;
  const pill = $('engineStatusPill');
  const dot = $('navEngineDot');
  const badge = $('hostedActiveBadge');
  const switchBtn = $('switchToHostedBtn');

  $('hostedConsentBox').hidden = !(eng && eng.active === 'hosted' && eng.needsConsent);
  if (eng && eng.active === 'hosted' && eng.needsConsent) {
    pill.className = 'status-pill warn';
    $('engineStatusText').textContent = '免費內建 AI · 等待你同意後啟用';
    dot.hidden = false;
    dot.className = 'nav-dot warn';
    badge.className = 'hero-badge byok';
    badge.textContent = '尚未啟用';
    switchBtn.hidden = true;
  } else if (eng && eng.active === 'hosted') {
    pill.className = 'status-pill ok';
    $('engineStatusText').textContent = '免費內建 AI · 運作中';
    dot.hidden = false;
    dot.className = 'nav-dot';
    badge.className = 'hero-badge ok';
    badge.textContent = '運作中';
    switchBtn.hidden = true;
  } else if (eng && eng.active === 'cloud') {
    pill.className = 'status-pill ok';
    const label = [eng.providerName || eng.provider, eng.model].filter(Boolean).join(' · ');
    $('engineStatusText').textContent = '自備金鑰：' + label;
    dot.hidden = false;
    dot.className = 'nav-dot';
    badge.className = 'hero-badge byok';
    badge.textContent = '目前使用自備金鑰';
    switchBtn.hidden = false;
  } else {
    pill.className = 'status-pill warn';
    $('engineStatusText').textContent = '自備 AI 引擎尚未就緒';
    dot.hidden = false;
    dot.className = 'nav-dot warn';
    badge.className = 'hero-badge byok';
    badge.textContent = '未啟用';
    switchBtn.hidden = false;
  }
}

function renderQuotaCard() {
  const q = state.quota;
  const summary = $('quotaSummaryText');
  const resetHint = $('quotaResetHint');
  const bar = $('quotaProgressBar');
  const fill = $('quotaBarFill');

  if (!q || typeof q.limit !== 'number') {
    summary.textContent = '今日免費額度：每日 6 點（可看 6 集影集 或 3 部電影）';
    resetHint.textContent = '';
    fill.style.width = '100%';
    fill.className = 'quota-bar-fill';
    return;
  }

  const limit = Math.max(1, q.limit);
  const remaining = Math.max(0, Math.min(limit, Number(q.remaining) || 0));
  const episodesLeft = typeof q.episodesLeft === 'number' ? q.episodesLeft : remaining;
  const moviesLeft = typeof q.moviesLeft === 'number' ? q.moviesLeft : Math.floor(remaining / 2);

  summary.textContent = '今日免費額度：剩餘 ' + remaining + ' / ' + limit +
    ' 點（可看 ' + episodesLeft + ' 集影集 或 ' + moviesLeft + ' 部電影）';

  if (q.resetAt) {
    try {
      const t = new Date(q.resetAt);
      if (!Number.isNaN(t.getTime())) {
        resetHint.textContent = '下次重置：' + t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
    } catch (e) { resetHint.textContent = ''; }
  } else {
    resetHint.textContent = '';
  }

  const pct = Math.round((remaining / limit) * 100);
  bar.setAttribute('aria-valuemax', String(limit));
  bar.setAttribute('aria-valuenow', String(remaining));
  fill.style.width = pct + '%';
  fill.className = 'quota-bar-fill' + (remaining === 0 ? ' empty' : remaining <= 2 ? ' low' : '');
}

function showHostedTestResult(cls, text) {
  const box = $('hostedTestResult');
  box.className = 'result-box ' + cls;
  box.textContent = text;
  box.hidden = false;
}

async function onHostedTest() {
  const btn = $('hostedTestBtn');
  btn.disabled = true;
  btn.textContent = '測試中…';
  showHostedTestResult('info', '正在連線至 MultiSub 免費 AI 服務…');
  try {
    const res = await send({ type: 'hosted-test', targetLang: state.settings.targetLang || 'zh-TW' });
    if (!res || !res.ok) {
      if (res && res.quota) { state.quota = res.quota; renderQuotaCard(); }
      showHostedTestResult('err', '測試失敗：' + ((res && res.detail) || MS.errorText(res && res.error)));
      return;
    }
    if (res.quota) {
      state.quota = res.quota;
      renderQuotaCard();
    }
    showHostedTestResult('ok', '連線正常！（回應時間 ' + res.latencyMs + ' ms，試譯：「' + res.sample + '」）');
  } finally {
    btn.disabled = false;
    btn.textContent = '測試連線';
  }
}

async function onHostedRefreshQuota() {
  const btn = $('hostedRefreshQuotaBtn');
  btn.disabled = true;
  btn.textContent = '更新中…';
  try {
    const res = await send({ type: 'hosted-refresh-quota' });
    if (res && res.ok && res.quota) {
      state.quota = res.quota;
      renderQuotaCard();
    } else if (res && !res.ok) {
      showHostedTestResult('err', '無法取得額度：' + (res.detail || MS.errorText(res.error)));
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '重新整理額度';
  }
}

async function onHostedConsent() {
  const btn = $('hostedConsentBtn');
  btn.disabled = true;
  try {
    const res = await send({ type: 'hosted-consent' });
    if (res && res.ok) {
      showHostedTestResult('ok', '已啟用 MultiSub 免費內建 AI。打開 Netflix 影片就能使用。');
      await refreshEngine();
      send({ type: 'hosted-refresh-quota' }).then((q) => {
        if (q && q.ok && q.quota) { state.quota = q.quota; renderQuotaCard(); }
      }).catch(() => {});
    } else {
      showHostedTestResult('err', '無法儲存：' + ((res && res.detail) || MS.errorText(res && res.error)));
    }
  } finally {
    btn.disabled = false;
  }
}

async function onSwitchToHosted() {
  const res = await send({ type: 'engine-use-hosted' });
  if (res && res.ok) {
    if (res.quota) state.quota = res.quota;
    showHostedTestResult('ok', '已切回 MultiSub 免費內建 AI。');
    await refreshEngine();
  }
}

function renderProviderFields(resetModelFromSaved) {
  const provider = selectedProviderId();
  const info = MSCloudLLM.PROVIDERS[provider] || MSCloudLLM.PROVIDERS.anthropic;
  const data = state.engineData || { cloud: {}, hasKeys: {}, cloudConsent: {} };
  const isSavedProvider = data.cloud && data.cloud.provider === provider;

  $('customUrlRow').hidden = !info.needsBaseURL;
  if (info.needsBaseURL && resetModelFromSaved) {
    $('aiBaseUrl').value = (data.cloud && data.cloud.baseURL) || '';
  }

  $('aiApiKey').placeholder = info.keyPlaceholder || '';
  const keyLink = $('aiKeyLink');
  if (info.keyURL) {
    keyLink.href = info.keyURL;
    keyLink.hidden = false;
  } else {
    keyLink.hidden = true;
  }

  const hasKey = !!(data.hasKeys && data.hasKeys[provider]);
  const savedHint = $('savedKeyHint');
  if (hasKey) {
    savedHint.textContent = '已儲存 ' + info.displayName + ' 的 API Key。留空將沿用已儲存的 Key，或貼上新 Key 覆蓋。';
    savedHint.hidden = false;
  } else {
    savedHint.hidden = true;
  }
  $('removeKeyBtn').hidden = !(hasKey || (provider === 'custom' && isSavedProvider && data.cloud.baseURL));

  populateModelPicker(provider, resetModelFromSaved ? (isSavedProvider ? data.cloud.model : '') : null);
  updateConsentUI();
  validateCustomUrlField();
}

function populateModelPicker(provider, preferredModel) {
  const info = MSCloudLLM.PROVIDERS[provider] || MSCloudLLM.PROVIDERS.anthropic;
  const select = $('aiModelSelect');
  const customInput = $('aiModelCustom');
  const prevValue = preferredModel != null ? preferredModel : (select.value === CUSTOM_MODEL_OPTION ? customInput.value : select.value);

  select.textContent = '';
  const seen = new Set();

  for (const opt of info.recommended || []) {
    if (seen.has(opt.id)) continue;
    seen.add(opt.id);
    select.appendChild(option(opt.id, opt.id + ' — ' + opt.label));
  }

  const fetched = state.fetchedModels[provider] || [];
  if (fetched.length) {
    for (const id of fetched) {
      if (seen.has(id)) continue;
      seen.add(id);
      select.appendChild(option(id, id));
    }
  }

  select.appendChild(option(CUSTOM_MODEL_OPTION, '手動輸入模型 ID…'));

  const target = (prevValue || '').trim() || info.defaultModel || '';
  if (provider === 'custom') {
    if (target && seen.has(target)) {
      select.value = target;
      customInput.hidden = true;
    } else {
      select.value = CUSTOM_MODEL_OPTION;
      customInput.hidden = false;
      customInput.value = target;
    }
  } else if (target && seen.has(target)) {
    select.value = target;
    customInput.hidden = true;
  } else if (target) {
    select.value = CUSTOM_MODEL_OPTION;
    customInput.hidden = false;
    customInput.value = target;
  } else if (select.options.length > 1) {
    select.selectedIndex = 0;
    customInput.hidden = true;
  } else {
    select.value = CUSTOM_MODEL_OPTION;
    customInput.hidden = false;
  }
}

function currentModelValue() {
  const select = $('aiModelSelect');
  if (select.value === CUSTOM_MODEL_OPTION) return $('aiModelCustom').value.trim();
  return select.value.trim();
}

function validateCustomUrlField() {
  const provider = selectedProviderId();
  const errEl = $('baseUrlError');
  if (provider !== 'custom') {
    errEl.hidden = true;
    return true;
  }
  const raw = $('aiBaseUrl').value.trim();
  if (!raw) {
    errEl.hidden = true;
    return false;
  }
  const problem = MSConfig.baseURLProblem(raw);
  if (problem) {
    errEl.textContent = problem;
    errEl.hidden = false;
    return false;
  }
  errEl.hidden = true;
  return true;
}

function updateConsentUI() {
  const provider = selectedProviderId();
  const info = MSCloudLLM.PROVIDERS[provider] || MSCloudLLM.PROVIDERS.anthropic;
  const baseUrl = $('aiBaseUrl').value.trim();
  const recipient = provider === 'custom'
    ? (baseUrl ? '你填的 API 網址（' + baseUrl + '）' : '你填的 API 網址')
    : info.displayName;
  $('aiConsentText').textContent =
    '我同意使用 AI 翻譯、生字標註或生詞本時，由瀏覽器將字幕文字直接傳送給 ' + recipient + '。';

  const consentMap = (state.engineData && state.engineData.cloudConsent) || {};
  const key = currentConsentKey();
  const already = !!(key && consentMap[key] != null);
  $('aiConsentCheck').checked = already;
}

function showTestResult(cls, text) {
  const box = $('testResult');
  box.className = 'result-box ' + cls;
  box.textContent = text;
  box.hidden = false;
}

async function ensureCustomOriginPermission(baseURL) {
  const normalized = MSConfig.normalizedBaseURL(baseURL);
  if (!normalized) return { ok: false, detail: 'API 網址格式不正確。' };
  let originPattern;
  try {
    originPattern = new URL(normalized).origin + '/*';
  } catch (e) {
    return { ok: false, detail: 'API 網址格式不正確。' };
  }
  if (!api.permissions || !api.permissions.contains || !api.permissions.request) return { ok: true };
  try {
    const already = await api.permissions.contains({ origins: [originPattern] });
    if (already) return { ok: true };
    const granted = await api.permissions.request({ origins: [originPattern] });
    if (!granted) {
      return { ok: false, detail: '未授予連線到 ' + originPattern + ' 的權限，無法測試或使用此自訂端點。' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, detail: '無法請求網站連線權限：' + String((e && e.message) || e) };
  }
}

async function onTestAndSave() {
  const provider = selectedProviderId();
  const baseURL = provider === 'custom' ? $('aiBaseUrl').value.trim() : '';
  const model = currentModelValue();
  const typedKey = $('aiApiKey').value.trim();
  const hasSavedKey = !!(state.engineData && state.engineData.hasKeys && state.engineData.hasKeys[provider]);

  if (provider === 'custom') {
    const problem = MSConfig.baseURLProblem(baseURL);
    if (problem) {
      showTestResult('err', problem);
      return;
    }
    if (!model) {
      showTestResult('err', '請先填寫或載入模型名稱（例如 qwen2.5:14b）。');
      return;
    }
    const perm = await ensureCustomOriginPermission(baseURL);
    if (!perm.ok) {
      showTestResult('err', perm.detail);
      return;
    }
  }

  if (!$('aiConsentCheck').checked) {
    showTestResult('err', '請先勾選同意傳送字幕文字給所選 AI 服務。');
    return;
  }

  const btn = $('testAndSaveBtn');
  btn.disabled = true;
  btn.textContent = '測試連線中…';
  showTestResult('info', '正在送出測試句驗證設定…');

  try {
    const res = await send({
      type: 'engine-test-and-save',
      provider: provider,
      model: model,
      baseURL: baseURL,
      apiKey: typedKey,
      useSavedKey: !typedKey && hasSavedKey,
      consentAccepted: $('aiConsentCheck').checked
    });
    if (!res.ok) {
      showTestResult('err', '測試失敗：' + (res.detail || MS.errorText(res.error)));
      return;
    }
    $('aiApiKey').value = '';
    showTestResult('ok', '測試通過並已儲存！（回應時間 ' + res.latencyMs + ' ms，試譯：「' + res.sample + '」）');
    await refreshEngine();
  } finally {
    btn.disabled = false;
    btn.textContent = '測試並儲存';
  }
}

async function onRemoveKey() {
  const provider = selectedProviderId();
  const info = MSCloudLLM.PROVIDERS[provider];
  if (!window.confirm('確定要移除 ' + (info ? info.displayName : provider) + ' 已儲存的 API Key 嗎？')) return;
  const res = await send({ type: 'engine-remove-key', provider: provider });
  if (res.ok) {
    $('aiApiKey').value = '';
    showTestResult('info', '已移除 API Key。');
    await refreshEngine();
  } else {
    showTestResult('err', res.detail || '移除失敗');
  }
}

async function onLoadModels() {
  const provider = selectedProviderId();
  const baseURL = provider === 'custom' ? $('aiBaseUrl').value.trim() : '';
  const typedKey = $('aiApiKey').value.trim();
  const hasSavedKey = !!(state.engineData && state.engineData.hasKeys && state.engineData.hasKeys[provider]);
  const statusEl = $('modelsStatus');

  if (provider === 'custom') {
    const problem = MSConfig.baseURLProblem(baseURL);
    if (problem) {
      statusEl.textContent = problem;
      statusEl.hidden = false;
      return;
    }
    const perm = await ensureCustomOriginPermission(baseURL);
    if (!perm.ok) {
      statusEl.textContent = perm.detail;
      statusEl.hidden = false;
      return;
    }
  }

  statusEl.textContent = '正在載入模型清單…';
  statusEl.hidden = false;
  $('loadModelsBtn').disabled = true;
  try {
    const res = await send({
      type: 'engine-list-models',
      provider: provider,
      baseURL: baseURL,
      apiKey: typedKey,
      useSavedKey: !typedKey && hasSavedKey
    });
    if (!res.ok) {
      statusEl.textContent = '載入失敗：' + (res.detail || MS.errorText(res.error));
      return;
    }
    state.fetchedModels[provider] = Array.isArray(res.models) ? res.models : [];
    populateModelPicker(provider, null);
    statusEl.textContent = '已載入 ' + state.fetchedModels[provider].length + ' 個可用模型。';
  } finally {
    $('loadModelsBtn').disabled = false;
  }
}

async function refreshEngine() {
  const res = await send({ type: 'engine-get' });
  if (!res || !res.ok) return;
  const firstLoad = !state.engineData;
  state.engineData = res;
  if (res.quota) state.quota = res.quota;
  if (res.hostedUsage) state.hostedUsage = res.hostedUsage;
  renderWelcomeTip();
  updateEngineHeaderPill();
  renderQuotaCard();
  if (firstLoad && res.cloud && res.cloud.provider) {
    $('aiProvider').value = res.cloud.provider;
    renderProviderFields(true);
  } else {
    renderProviderFields(false);
  }
}

// ---------------------------------------------------------------------------
// Subtitle Styles & Visual Presets
// ---------------------------------------------------------------------------
function hexToRgba(hex, alpha) {
  const clean = String(hex || '#000000').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return 'rgba(0, 0, 0, ' + alpha + ')';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')';
}

function buildOutlineShadow(color) {
  return [
    '-1px -1px 0 ' + color, '0 -1px 0 ' + color, '1px -1px 0 ' + color,
    '-1px 0 0 ' + color, '1px 0 0 ' + color,
    '-1px 1px 0 ' + color, '0 1px 0 ' + color, '1px 1px 0 ' + color,
    '0 2px 4px rgba(0, 0, 0, 0.7)'
  ].join(', ');
}

function stylesMatchPreset(a, b) {
  return a.textColor.toLowerCase() === b.textColor.toLowerCase() &&
    a.backgroundColor.toLowerCase() === b.backgroundColor.toLowerCase() &&
    Math.abs(Number(a.backgroundOpacity) - Number(b.backgroundOpacity)) < 0.01 &&
    !!a.outlineEnabled === !!b.outlineEnabled &&
    a.outlineColor.toLowerCase() === b.outlineColor.toLowerCase() &&
    a.fontFamily === b.fontFamily &&
    Math.abs(Number(a.lineHeight) - Number(b.lineHeight)) < 0.01 &&
    !!a.boldEnabled === !!b.boldEnabled;
}

function buildStylePresets() {
  const grid = $('stylePresets');
  grid.textContent = '';
  for (const preset of STYLE_PRESETS) {
    const btn = el('button', 'preset-card');
    btn.type = 'button';
    btn.dataset.preset = preset.id;

    const swatch = el('div', 'preset-swatch');
    const bg = hexToRgba(preset.styles.backgroundColor, preset.styles.backgroundOpacity);
    const shadow = preset.styles.outlineEnabled ? buildOutlineShadow(preset.styles.outlineColor) : 'none';
    for (const sample of ['Hello world', '雙語字幕預覽']) {
      const line = el('span', 'preset-swatch-line', sample);
      line.style.color = preset.styles.textColor;
      line.style.backgroundColor = bg;
      line.style.fontFamily = preset.styles.fontFamily;
      line.style.fontWeight = preset.styles.boldEnabled ? '700' : '400';
      line.style.textShadow = shadow;
      swatch.appendChild(line);
    }

    btn.appendChild(swatch);
    btn.appendChild(el('span', 'preset-name', preset.name));
    btn.appendChild(el('span', 'preset-desc', preset.desc));
    btn.addEventListener('click', () => updateStyle(Object.assign({}, preset.styles)));
    grid.appendChild(btn);
  }
}

function updateActivePresetCard() {
  for (const card of document.querySelectorAll('#stylePresets .preset-card')) {
    const preset = STYLE_PRESETS.find((p) => p.id === card.dataset.preset);
    card.classList.toggle('active', !!preset && stylesMatchPreset(state.styles, preset.styles));
  }
}

function renderStyleControls() {
  const s = state.styles;
  $('styleTextColor').value = s.textColor;
  $('styleTextColorHex').textContent = s.textColor.toUpperCase();
  const knownFont = FONT_OPTIONS.some((f) => f.css === s.fontFamily);
  $('styleFontFamily').value = knownFont ? s.fontFamily : FONT_OPTIONS[0].css;
  $('styleLineHeight').value = String(s.lineHeight);
  $('styleLineHeightVal').textContent = Number(s.lineHeight).toFixed(2);
  $('styleBold').checked = !!s.boldEnabled;
  $('styleBgColor').value = s.backgroundColor;
  $('styleBgColorHex').textContent = s.backgroundColor.toUpperCase();
  $('styleBgOpacity').value = String(s.backgroundOpacity);
  $('styleBgOpacityVal').textContent = Math.round(Number(s.backgroundOpacity) * 100) + '%';
  $('styleOutlineEnabled').checked = !!s.outlineEnabled;
  $('styleOutlineColor').value = s.outlineColor;
  $('styleOutlineColor').disabled = !s.outlineEnabled;
  $('styleOutlineColorHex').textContent = s.outlineColor.toUpperCase();
  renderStylePreview();
  updateActivePresetCard();
}

function renderStylePreview() {
  const s = state.styles;
  const bg = hexToRgba(s.backgroundColor, s.backgroundOpacity);
  const shadow = s.outlineEnabled ? buildOutlineShadow(s.outlineColor) : 'none';
  for (const node of [$('previewLinePrimary'), $('previewLineSecond')]) {
    node.style.color = s.textColor;
    node.style.backgroundColor = bg;
    node.style.fontFamily = s.fontFamily;
    node.style.lineHeight = String(s.lineHeight);
    node.style.fontWeight = s.boldEnabled ? '700' : '400';
    node.style.textShadow = shadow;
  }
}

let styleSaveTimer = null;
function updateStyle(patch) {
  state.styles = Object.assign({}, state.styles, patch);
  renderStyleControls();
  clearTimeout(styleSaveTimer);
  styleSaveTimer = setTimeout(() => {
    send({ type: 'styles-save', styles: state.styles });
  }, 80);
}

// ---------------------------------------------------------------------------
// Vocabulary Book (生詞本)
// ---------------------------------------------------------------------------
function speakText(text) {
  if (!text || typeof window.speechSynthesis === 'undefined') return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    const accent = $('pronunciationAccent').value || 'en-US';
    utter.lang = accent;
    const voices = window.speechSynthesis.getVoices() || [];
    const exact = voices.find((v) => v.lang && v.lang.toLowerCase() === accent.toLowerCase());
    const fallback = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en'));
    if (exact) utter.voice = exact;
    else if (fallback) utter.voice = fallback;
    utter.rate = 0.95;
    window.speechSynthesis.speak(utter);
  } catch (e) { /* ignore speech errors */ }
}

function episodeDisplayTitle(ep) {
  return ep.episodeTitle ? ep.seriesTitle + ' - ' + ep.episodeTitle : (ep.seriesTitle || ep.movieId);
}

function renderVocabJobs() {
  const container = $('vocabJobsContainer');
  container.textContent = '';
  const visible = state.vocabStatuses.filter((s) => s.state === 'queued' || s.state === 'running' || s.state === 'failed');
  const activeCount = visible.filter((s) => s.state === 'queued' || s.state === 'running').length;

  const badge = $('navVocabBadge');
  if (activeCount > 0) {
    badge.textContent = String(activeCount);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  container.hidden = !visible.length;
  for (const job of visible) {
    const row = el('div', 'vocab-job-banner' + (job.state === 'failed' ? ' failed' : ''));
    const info = el('div', 'vocab-job-info');
    if (job.state === 'queued' || job.state === 'running') {
      info.appendChild(el('span', 'spinner'));
    }
    const textWrap = el('div');
    textWrap.appendChild(el('div', 'vocab-job-title', job.title || ('集數 ' + job.movieId)));
    let sub = '';
    if (job.state === 'queued') sub = '排隊等待整理中…';
    else if (job.state === 'running') sub = job.total > 0 ? '整理中（' + (job.done || 0) + '/' + job.total + '）' : '準備中…';
    else sub = job.message || MS.errorText(job.code);
    textWrap.appendChild(el('div', 'vocab-job-sub', sub));
    info.appendChild(textWrap);
    row.appendChild(info);

    if (job.state === 'failed') {
      const actions = el('div', 'vocab-job-actions');
      const retryBtn = el('button', 'btn btn-primary btn-sm', '重試');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        await send({ type: 'vocab-retry', movieId: job.movieId });
        refreshVocab();
      });
      const dismissBtn = el('button', 'btn btn-outline btn-sm', '移除');
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', async () => {
        await send({ type: 'vocab-dismiss-failed', movieId: job.movieId });
        refreshVocab();
      });
      actions.appendChild(retryBtn);
      actions.appendChild(dismissBtn);
      row.appendChild(actions);
    }
    container.appendChild(row);
  }

  if (activeCount > 0 && !state.vocabPollTimer) {
    state.vocabPollTimer = setInterval(refreshVocab, 2000);
  } else if (activeCount === 0 && state.vocabPollTimer) {
    clearInterval(state.vocabPollTimer);
    state.vocabPollTimer = null;
  }
}

function renderVocabEpisodes() {
  const listEl = $('vocabEpisodeList');
  listEl.textContent = '';
  const q = state.vocabSearch.trim().toLowerCase();

  const filtered = state.vocabEpisodes.filter((ep) => {
    if (!q) return true;
    if (episodeDisplayTitle(ep).toLowerCase().includes(q)) return true;
    return (ep.words || []).some((w) =>
      (w.word || '').toLowerCase().includes(q) ||
      (w.lemma || '').toLowerCase().includes(q) ||
      (w.translation || '').toLowerCase().includes(q) ||
      (w.definitionEn || '').toLowerCase().includes(q)
    );
  });

  if (!filtered.length) {
    $('vocabEmptyState').hidden = false;
    $('vocabDetailView').hidden = true;
    return;
  }

  if (!state.selectedMovieId || !filtered.some((e) => e.movieId === state.selectedMovieId)) {
    state.selectedMovieId = filtered[0].movieId;
  }

  const bySeries = new Map();
  for (const ep of filtered) {
    const key = ep.seriesTitle || '其他影片';
    if (!bySeries.has(key)) bySeries.set(key, []);
    bySeries.get(key).push(ep);
  }

  for (const [series, eps] of bySeries.entries()) {
    listEl.appendChild(el('div', 'series-group-title', series));
    for (const ep of eps) {
      const btn = el('button', 'episode-item' + (ep.movieId === state.selectedMovieId ? ' active' : ''));
      btn.type = 'button';
      btn.appendChild(el('span', 'episode-item-title', ep.episodeTitle || ep.seriesTitle || ep.movieId));
      btn.appendChild(el('span', 'episode-item-meta', (ep.words ? ep.words.length : 0) + ' 個單字 · ' + MS.languageName(ep.targetLang)));
      btn.addEventListener('click', () => {
        state.selectedMovieId = ep.movieId;
        state.selectedLevel = 'ALL';
        renderVocabEpisodes();
      });
      listEl.appendChild(btn);
    }
  }

  const selected = filtered.find((e) => e.movieId === state.selectedMovieId) || filtered[0];
  renderVocabDetail(selected);
}

function renderVocabDetail(ep) {
  $('vocabEmptyState').hidden = true;
  $('vocabDetailView').hidden = false;
  $('vocabEpisodeHeading').textContent = episodeDisplayTitle(ep);
  const created = ep.createdAt ? new Date(ep.createdAt).toLocaleString() : '';
  $('vocabEpisodeMeta').textContent = (ep.words ? ep.words.length : 0) + ' 個單字' + (created ? ' · 建立於 ' + created : '');

  const levels = ['ALL', 'A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
  const counts = { ALL: (ep.words || []).length };
  for (const w of ep.words || []) {
    const lv = String(w.cefr || '').toUpperCase();
    counts[lv] = (counts[lv] || 0) + 1;
  }

  const filtersEl = $('vocabLevelFilters');
  filtersEl.textContent = '';
  for (const lv of levels) {
    if (lv !== 'ALL' && !counts[lv]) continue;
    const label = lv === 'ALL' ? '全部 (' + counts.ALL + ')' : lv + ' (' + counts[lv] + ')';
    const pill = el('button', 'pill-btn' + (state.selectedLevel === lv ? ' active' : ''), label);
    pill.type = 'button';
    pill.addEventListener('click', () => {
      state.selectedLevel = lv;
      renderVocabDetail(ep);
    });
    filtersEl.appendChild(pill);
  }

  const q = state.vocabSearch.trim().toLowerCase();
  const words = (ep.words || []).filter((w) => {
    if (state.selectedLevel !== 'ALL' && String(w.cefr || '').toUpperCase() !== state.selectedLevel) return false;
    if (!q) return true;
    return (w.word || '').toLowerCase().includes(q) ||
      (w.lemma || '').toLowerCase().includes(q) ||
      (w.translation || '').toLowerCase().includes(q) ||
      (w.definitionEn || '').toLowerCase().includes(q) ||
      (w.example || '').toLowerCase().includes(q);
  });

  const cardsEl = $('vocabWordCards');
  cardsEl.textContent = '';
  if (!words.length) {
    cardsEl.appendChild(el('div', 'empty-state', '沒有符合篩選條件的單字。'));
    return;
  }

  for (const w of words) {
    const card = el('article', 'word-card');
    const top = el('div', 'word-card-top');
    top.appendChild(el('span', 'word-head', w.word));
    if (w.lemma && w.lemma.toLowerCase() !== String(w.word || '').toLowerCase()) {
      top.appendChild(el('span', 'word-lemma', '(' + w.lemma + ')'));
    }
    if (w.pos) top.appendChild(el('span', 'word-pos', w.pos));
    const lv = String(w.cefr || '').toUpperCase();
    const knownLv = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].includes(lv) ? lv : 'OTHER';
    top.appendChild(el('span', 'cefr-pill cefr-' + knownLv, lv || '?'));

    const tools = el('div', 'word-card-tools');
    const speakWordBtn = el('button', 'icon-btn', '🔊 發音');
    speakWordBtn.type = 'button';
    speakWordBtn.title = '播放單字發音';
    speakWordBtn.addEventListener('click', () => speakText(w.lemma || w.word));
    const delBtn = el('button', 'icon-btn danger', '刪除');
    delBtn.type = 'button';
    delBtn.addEventListener('click', async () => {
      await send({ type: 'vocab-delete-word', movieId: ep.movieId, lemma: w.lemma || w.word });
      refreshVocab();
    });
    tools.appendChild(speakWordBtn);
    tools.appendChild(delBtn);
    top.appendChild(tools);
    card.appendChild(top);

    card.appendChild(el('p', 'word-translation', w.translation || ''));
    if (w.definitionEn) card.appendChild(el('p', 'word-def', w.definitionEn));

    if (w.example) {
      const exBox = el('div', 'word-example-box');
      const exRow = el('div', 'word-example-row');
      exRow.appendChild(el('p', 'word-example-en', w.example));
      const speakExBtn = el('button', 'icon-btn', '🔊');
      speakExBtn.type = 'button';
      speakExBtn.title = '播放例句發音';
      speakExBtn.addEventListener('click', () => speakText(w.example));
      exRow.appendChild(speakExBtn);
      exBox.appendChild(exRow);
      if (w.exampleTranslation) exBox.appendChild(el('p', 'word-example-tr', w.exampleTranslation));
      card.appendChild(exBox);
    }
    cardsEl.appendChild(card);
  }
}

function downloadTextFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportSelectedVocab(format) {
  const ep = state.vocabEpisodes.find((e) => e.movieId === state.selectedMovieId);
  if (!ep) return;
  const safeName = episodeDisplayTitle(ep).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
  if (format === 'csv') {
    const esc = (v) => '"' + String(v || '').replace(/"/g, '""') + '"';
    const rows = [['Word', 'Lemma', 'POS', 'CEFR', 'Translation', 'Definition', 'Example', 'Example Translation']];
    for (const w of ep.words || []) {
      rows.push([w.word, w.lemma, w.pos, w.cefr, w.translation, w.definitionEn, w.example, w.exampleTranslation]);
    }
    const csv = '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\n');
    downloadTextFile(safeName + '-vocab.csv', csv, 'text/csv;charset=utf-8');
  } else {
    const lines = ['# ' + episodeDisplayTitle(ep) + ' 生詞本\n'];
    for (const w of ep.words || []) {
      lines.push('## ' + w.word + ' `' + (w.cefr || '') + '` *' + (w.pos || '') + '*');
      lines.push('- **中文**：' + (w.translation || ''));
      if (w.definitionEn) lines.push('- **英文解釋**：' + w.definitionEn);
      if (w.example) lines.push('- **例句**：' + w.example);
      if (w.exampleTranslation) lines.push('  - ' + w.exampleTranslation);
      lines.push('');
    }
    downloadTextFile(safeName + '-vocab.md', lines.join('\n'), 'text/markdown;charset=utf-8');
  }
}

async function refreshVocab() {
  const [listRes, statusRes] = await Promise.all([
    send({ type: 'vocab-list' }),
    send({ type: 'vocab-statuses' })
  ]);
  if (listRes && listRes.ok) {
    state.vocabEpisodes = Array.isArray(listRes.episodes) ? listRes.episodes : [];
  }
  if (statusRes && statusRes.ok) {
    state.vocabStatuses = Array.isArray(statusRes.statuses) ? statusRes.statuses : [];
  }
  renderVocabJobs();
  renderVocabEpisodes();
}

// ---------------------------------------------------------------------------
// Cache Management (inside collapsible drawer on #general)
// ---------------------------------------------------------------------------
function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function renderCache() {
  const entries = state.cacheEntries || [];
  const totalBytes = entries.reduce((sum, e) => sum + (e.bytes || 0), 0);
  const label = entries.length
    ? entries.length + ' 筆快取 · 共 ' + formatBytes(totalBytes)
    : '0 筆快取';
  $('cacheSummary').textContent = label;
  $('cacheSummaryPill').textContent = label;
  $('clearAllCacheBtn').disabled = !entries.length;
  $('cacheEmptyState').hidden = entries.length > 0;

  const container = $('cacheGroups');
  container.textContent = '';
  if (!entries.length) return;

  const bySeries = new Map();
  for (const e of entries) {
    const title = e.seriesTitle || ('影片 ' + e.movieId);
    if (!bySeries.has(title)) bySeries.set(title, []);
    bySeries.get(title).push(e);
  }

  for (const [series, rows] of bySeries.entries()) {
    const card = el('div', 'cache-series-card');
    card.appendChild(el('div', 'cache-series-head', series));
    for (const r of rows) {
      const row = el('div', 'cache-row');
      const info = el('div');
      const epLabel = r.episodeTitle || ('ID: ' + r.movieId);
      info.appendChild(el('div', 'cache-row-title', epLabel));
      const meta = [
        MS.languageName(r.sourceLang) + ' → ' + MS.languageName(r.targetLang),
        (r.lineCount || 0) + ' 句',
        formatBytes(r.bytes || 0),
        r.savedAt ? new Date(r.savedAt).toLocaleString() : ''
      ].filter(Boolean).join(' · ');
      info.appendChild(el('div', 'cache-row-meta', meta));
      row.appendChild(info);

      const delBtn = el('button', 'btn btn-danger-ghost btn-sm', '刪除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await send({
          type: 'cache-delete',
          groups: [{ movieId: r.movieId, targetLang: r.targetLang, sourceLang: r.sourceLang }]
        });
        refreshCache();
      });
      row.appendChild(delBtn);
      card.appendChild(row);
    }
    container.appendChild(card);
  }
}

async function refreshCache() {
  const res = await send({ type: 'cache-list' });
  if (res && res.ok) {
    state.cacheEntries = Array.isArray(res.entries) ? res.entries : [];
    renderCache();
  }
}

// ---------------------------------------------------------------------------
// About & Usage Transparency (#about)
// ---------------------------------------------------------------------------
function formatCostDisplay(costUsd) {
  const usd = Math.max(0, Number(costUsd) || 0);
  const twd = usd * USD_TO_TWD;
  if (usd === 0) {
    return { usdText: 'US$0.0000', twdText: 'NT$0', full: 'US$0.0000（NT$0）' };
  }
  const usdText = 'US$' + usd.toFixed(4);
  const twdText = twd < 1 ? '約 < NT$1' : '約 NT$' + twd.toFixed(2);
  return { usdText: usdText, twdText: twdText, full: usdText + '（' + twdText + '）' };
}

function renderAboutUsage() {
  const u = state.hostedUsage || { totalLines: 0, totalEpisodes: 0, totalCostUsd: 0 };
  const lines = Number(u.totalLines) || 0;
  const episodes = Number(u.totalEpisodes) || 0;
  const cost = formatCostDisplay(u.totalCostUsd);

  $('usageTotalLines').textContent = lines.toLocaleString() + ' 句';
  $('usageTotalEpisodes').textContent = episodes.toLocaleString() + ' 部';
  $('usageTotalCost').textContent = cost.full;

  $('usageSummarySentence').textContent =
    '自開始使用以來，MultiSub 免費 AI 已為你處理了 ' + lines.toLocaleString() +
    ' 句字幕（' + episodes.toLocaleString() + ' 部影片），累計約消耗 ' +
    cost.usdText + '（' + cost.twdText + '）的 AI 費用。';
}

async function refreshAboutUsage() {
  const res = await send({ type: 'hosted-usage-get' });
  if (res && res.ok) {
    state.hostedUsage = res.usage || null;
    if (res.quota) state.quota = res.quota;
    renderAboutUsage();
  }
}

// ---------------------------------------------------------------------------
// Init & Wiring
// ---------------------------------------------------------------------------
function populateStaticOptions() {
  for (const m of MS.MODES) $('genMode').appendChild(option(m.id, m.label));
  for (const l of MS.LANGUAGES) $('genTargetLang').appendChild(option(l.code, l.label));
  for (const lv of MS.LEVELS) $('genAnnotateLevel').appendChild(option(lv.id, lv.label));
  for (const id of MSCloudLLM.PROVIDER_IDS) {
    const p = MSCloudLLM.PROVIDERS[id];
    $('aiProvider').appendChild(option(id, p.displayName));
  }
  for (const f of FONT_OPTIONS) $('styleFontFamily').appendChild(option(f.css, f.title));

  buildStylePresets();

  $('previewLinePrimary').textContent = "I never thought I'd see you\nagain after everything that happened.";
  $('previewLineSecond').textContent = '沒想到經歷了那些事之後\n我還能再次見到你。';

  $('supportLink').href = SUPPORT_URL;

  try {
    const manifest = api.runtime.getManifest && api.runtime.getManifest();
    if (manifest && manifest.version) {
      $('extVersion').textContent = 'Chrome 版 v' + manifest.version;
      $('aboutVersion').textContent = 'v' + manifest.version;
    }
  } catch (e) { /* ignore */ }
}

function bindEvents() {
  window.addEventListener('hashchange', () => {
    const route = resolveHashRoute();
    showTab(route.tab, { openCache: route.openCache });
  });

  $('sidebarOpenNetflix').addEventListener('click', () => {
    api.tabs.create({ url: 'https://www.netflix.com/' }).catch(() => {});
  });

  // Compact welcome tip
  $('welcomeOpenNetflix').addEventListener('click', async () => {
    await send({ type: 'onboarding-complete' });
    $('welcomeTip').hidden = true;
    api.tabs.create({ url: 'https://www.netflix.com/' }).catch(() => {});
  });
  $('welcomeDismissBtn').addEventListener('click', async () => {
    await send({ type: 'onboarding-complete' });
    $('welcomeTip').hidden = true;
  });

  // General prefs
  $('genMode').addEventListener('change', (e) => savePrefs({ mode: e.target.value }));
  $('genTargetLang').addEventListener('change', (e) => savePrefs({ targetLang: e.target.value }));
  $('genAnnotateLevel').addEventListener('change', (e) => savePrefs({ annotateLevel: e.target.value }));

  // Hosted AI actions
  $('hostedTestBtn').addEventListener('click', onHostedTest);
  $('hostedRefreshQuotaBtn').addEventListener('click', onHostedRefreshQuota);
  $('switchToHostedBtn').addEventListener('click', onSwitchToHosted);
  $('hostedConsentBtn').addEventListener('click', onHostedConsent);

  // BYOK drawer
  $('aiProvider').addEventListener('change', () => {
    $('aiApiKey').value = '';
    $('testResult').hidden = true;
    $('modelsStatus').hidden = true;
    renderProviderFields(true);
  });
  $('aiBaseUrl').addEventListener('input', () => {
    validateCustomUrlField();
    updateConsentUI();
  });
  $('toggleKeyVisibility').addEventListener('click', () => {
    const input = $('aiApiKey');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('toggleKeyVisibility').textContent = showing ? '顯示' : '隱藏';
  });
  $('aiModelSelect').addEventListener('change', () => {
    $('aiModelCustom').hidden = $('aiModelSelect').value !== CUSTOM_MODEL_OPTION;
  });
  $('loadModelsBtn').addEventListener('click', onLoadModels);
  $('testAndSaveBtn').addEventListener('click', onTestAndSave);
  $('removeKeyBtn').addEventListener('click', onRemoveKey);

  // Styles
  $('styleTextColor').addEventListener('input', (e) => updateStyle({ textColor: e.target.value }));
  $('styleFontFamily').addEventListener('change', (e) => updateStyle({ fontFamily: e.target.value }));
  $('styleLineHeight').addEventListener('input', (e) => updateStyle({ lineHeight: parseFloat(e.target.value) }));
  $('styleBold').addEventListener('change', (e) => updateStyle({ boldEnabled: e.target.checked }));
  $('styleBgColor').addEventListener('input', (e) => updateStyle({ backgroundColor: e.target.value }));
  $('styleBgOpacity').addEventListener('input', (e) => updateStyle({ backgroundOpacity: parseFloat(e.target.value) }));
  $('styleOutlineEnabled').addEventListener('change', (e) => updateStyle({ outlineEnabled: e.target.checked }));
  $('styleOutlineColor').addEventListener('input', (e) => updateStyle({ outlineColor: e.target.value }));
  $('resetStylesBtn').addEventListener('click', () => updateStyle(Object.assign({}, MS.DEFAULT_STYLES)));

  // Vocab
  $('vocabSearch').addEventListener('input', (e) => {
    state.vocabSearch = e.target.value;
    renderVocabEpisodes();
  });
  $('exportVocabCsvBtn').addEventListener('click', () => exportSelectedVocab('csv'));
  $('exportVocabMdBtn').addEventListener('click', () => exportSelectedVocab('md'));
  $('deleteVocabEpisodeBtn').addEventListener('click', async () => {
    if (!state.selectedMovieId) return;
    if (!window.confirm('確定要刪除這集的生詞本嗎？')) return;
    await send({ type: 'vocab-delete-episode', movieId: state.selectedMovieId });
    state.selectedMovieId = null;
    refreshVocab();
  });

  // Cache drawer
  $('advancedCache').addEventListener('toggle', () => {
    if ($('advancedCache').open) refreshCache();
  });
  $('refreshCacheBtn').addEventListener('click', refreshCache);
  $('clearAllCacheBtn').addEventListener('click', async () => {
    if (!window.confirm('確定要清除所有已快取的翻譯與生字標註嗎？')) return;
    await send({ type: 'cache-delete', clearAll: true });
    refreshCache();
  });

  // Keep synced with changes from popup / background
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      state.settings = MS.mergeSettings(changes.settings.newValue);
      syncPrefControls();
    }
    if (changes.config && changes.config.newValue && changes.config.newValue.styles) {
      state.styles = Object.assign({}, MS.DEFAULT_STYLES, changes.config.newValue.styles);
      renderStyleControls();
    }
    if (changes.hostedUsage) {
      refreshAboutUsage();
    }
    if (changes.hostedAuth && changes.hostedAuth.newValue && changes.hostedAuth.newValue.quota) {
      state.quota = changes.hostedAuth.newValue.quota;
      renderQuotaCard();
    }
  });
}

async function registerSignalsAndFetchQuota() {
  try {
    const signals = MS.collectDeviceSignals && MS.collectDeviceSignals();
    if (signals) {
      const reg = await send({ type: 'hosted-register-signals', signals: signals });
      if (reg && reg.quota) {
        state.quota = reg.quota;
        renderQuotaCard();
        return;
      }
    }
    if (!state.quota) {
      const q = await send({ type: 'hosted-refresh-quota' });
      if (q && q.ok && q.quota) {
        state.quota = q.quota;
        renderQuotaCard();
      }
    }
  } catch (e) { /* best effort */ }
}

async function init() {
  populateStaticOptions();
  bindEvents();

  try {
    const got = await api.storage.local.get(['settings', 'config']);
    state.settings = MS.mergeSettings(got && got.settings);
    if (got && got.config && got.config.styles) {
      state.styles = Object.assign({}, MS.DEFAULT_STYLES, got.config.styles);
    }
  } catch (e) { /* defaults */ }

  syncPrefControls();
  renderStyleControls();
  renderAboutUsage();
  await refreshEngine();

  const route = resolveHashRoute();
  showTab(route.tab, { openCache: route.openCache });
  registerSignalsAndFetchQuota();
}

init();
