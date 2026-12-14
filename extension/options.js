// MultiSub for Chrome — Options, Styles, Vocabulary & About.
// Loaded after shared.js, lib/language-names.js, lib/config.js, lib/cloud-llm.js, ui-select.js.
// Icons come from icons/lucide-sprite.svg (Lucide, ISC License).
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
    id: 'netflix',
    name: 'Netflix 原生',
    styles: Object.assign({}, MS.DEFAULT_STYLES)
  },
  {
    id: 'classic',
    name: '經典雙語',
    styles: Object.assign({}, MS.DEFAULT_STYLES, {
      backgroundOpacity: 0.5,
      outlineStyle: 'hard'
    })
  },
  {
    id: 'minimal',
    name: '極簡純白',
    styles: {
      textColor: '#ffffff',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      outlineEnabled: true,
      outlineColor: '#000000',
      outlineStyle: 'hard',
      fontFamily: FONT_OPTIONS[1].css,
      lineHeight: 1.3,
      boldEnabled: false
    }
  },
  {
    id: 'cinema',
    name: '電影院',
    styles: {
      textColor: '#ffd966',
      backgroundColor: '#000000',
      backgroundOpacity: 0.65,
      outlineEnabled: true,
      outlineColor: '#000000',
      outlineStyle: 'hard',
      fontFamily: FONT_OPTIONS[2].css,
      lineHeight: 1.4,
      boldEnabled: false
    }
  },
  {
    id: 'focus',
    name: '學習專注',
    styles: {
      textColor: '#ffffff',
      backgroundColor: '#0b1020',
      backgroundOpacity: 0.8,
      outlineEnabled: true,
      outlineColor: '#000000',
      outlineStyle: 'hard',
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
  cacheEntries: [],
  engineView: null // 'hosted' | 'byok': which engine option is shown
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

const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon' + (className ? ' ' + className : ''));
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', 'icons/lucide-sprite.svg#' + name);
  svg.appendChild(use);
  return svg;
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
  for (const b of document.querySelectorAll('#genMode [role=radio]')) {
    const on = b.dataset.mode === state.settings.mode;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
  $('genLevelRow').hidden = state.settings.mode !== 'annotate';
  $('genTargetLang').value = state.settings.targetLang;
  $('genAnnotateLevel').value = state.settings.annotateLevel;
}

// ---------------------------------------------------------------------------
// Subtitle mode: three choices, each with a tiny subtitle preview
// ---------------------------------------------------------------------------
const MODE_PREVIEWS = {
  netflix: { badge: null, lines: [['Where are you going?'], ['你要去哪裡？']] },
  translate: { badge: ['sparkles', 'AI'], lines: [['Where are you going?'], ['你要去哪裡？']] },
  annotate: { badge: null, lines: [['That was a ', { mark: 'reckless', gloss: '魯莽的' }, ' move.']] }
};
const MODE_TEXT = {
  netflix: { title: 'Netflix 雙語', desc: '疊上官方字幕，不用 AI' },
  translate: { title: 'AI 翻譯', desc: '每部片都能有雙語字幕' },
  annotate: { title: '生字標註', desc: '在難字旁標上意思' }
};

function buildModePicker() {
  const group = $('genMode');
  group.textContent = '';
  for (const m of MS.MODES) {
    const preview = MODE_PREVIEWS[m.id] || MODE_PREVIEWS.netflix;
    const text = MODE_TEXT[m.id] || { title: m.label, desc: m.desc };
    const btn = el('button', 'mode-option');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', 'false');
    btn.dataset.mode = m.id;

    const screen = el('span', 'mode-screen');
    screen.setAttribute('aria-hidden', 'true');
    if (preview.badge) {
      const badge = el('span', 'mode-badge');
      badge.appendChild(icon(preview.badge[0]));
      badge.appendChild(document.createTextNode(preview.badge[1]));
      screen.appendChild(badge);
    }
    preview.lines.forEach((parts, i) => {
      const line = el('span', 'mode-line' + (i ? ' second' : ''));
      for (const part of parts) {
        if (typeof part === 'string') { line.appendChild(document.createTextNode(part)); continue; }
        line.appendChild(el('mark', null, part.mark));
        line.appendChild(el('span', 'gloss', part.gloss));
      }
      screen.appendChild(line);
    });
    btn.appendChild(screen);

    const body = el('span', 'mode-text');
    body.appendChild(el('span', 'mode-title', text.title));
    body.appendChild(el('span', 'mode-desc', text.desc));
    btn.appendChild(body);
    const check = el('span', 'mode-check');
    check.setAttribute('aria-hidden', 'true');
    check.appendChild(icon('check'));
    btn.appendChild(check);

    btn.addEventListener('click', () => {
      if (state.settings.mode !== m.id) savePrefs({ mode: m.id });
    });
    group.appendChild(btn);
  }
  bindRadioKeys(group, (b) => b.click());
}

// Arrow keys move between radios and select (WAI-ARIA radio group).
function bindRadioKeys(group, activate) {
  group.addEventListener('keydown', (e) => {
    const radios = Array.from(group.querySelectorAll('[role=radio]')).filter((r) => !r.disabled);
    const i = radios.indexOf(document.activeElement);
    if (i < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % radios.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + radios.length) % radios.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = radios.length - 1;
    if (next < 0) return;
    e.preventDefault();
    radios[next].focus();
    activate(radios[next]);
  });
}

// ---------------------------------------------------------------------------
// First-run consent dialog (H-3): agree → built-in AI; decline → BYOK only
// ---------------------------------------------------------------------------
function hostedConsented() {
  return !!(state.engineData && state.engineData.hostedConsent);
}

function openConsentDialog() {
  const dlg = $('consentDialog');
  if (dlg.open) return;
  dlg.showModal();
  $('consentAgreeBtn').focus();
}

function maybeShowFirstRunConsent() {
  const d = state.engineData;
  if (!d || d.hostedConsent || d.hostedDeclined) return;
  openConsentDialog();
}

async function onConsentAgree() {
  const btn = $('consentAgreeBtn');
  btn.disabled = true;
  try {
    const switchToHosted = !!state.consentFromGate;
    const res = switchToHosted
      ? await send({ type: 'engine-use-hosted', consentAccepted: true })
      : await send({ type: 'hosted-consent' });
    if (!res || !res.ok) {
      showHostedTestResult('err', '無法儲存：' + ((res && res.detail) || MS.errorText(res && res.error)));
      return;
    }
    $('consentDialog').close('agree');
    state.engineView = 'hosted';
    await refreshEngine();
    registerSignalsAndFetchQuota();
  } finally {
    btn.disabled = false;
    state.consentFromGate = false;
  }
}

async function onConsentDecline() {
  const res = await send({ type: 'hosted-decline' });
  $('consentDialog').close('decline');
  state.consentFromGate = false;
  if (res && res.ok) {
    state.engineView = 'byok';
    await refreshEngine();
  }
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

// Status only for problems: nothing shows while the engine works.
function setPill(text) {
  const pill = $('engineStatusPill');
  pill.hidden = !text;
  $('engineStatusText').textContent = text || '';
  const dot = $('navEngineDot');
  dot.hidden = !text;
  dot.className = 'nav-dot warn';
}

function updateEngineHeaderPill() {
  const eng = state.engineData && state.engineData.engine;
  const consented = hostedConsented();
  const hostedActive = !!(eng && eng.active === 'hosted');
  const byokActive = !!(eng && eng.active === 'cloud');

  if (hostedActive && !consented) setPill('內建 AI 需要先同意使用條款');
  else if (!hostedActive && !byokActive) setPill('還沒設定 AI 引擎：同意內建 AI，或填入自己的金鑰');
  else setPill('');

  $('hostedActiveBadge').hidden = !(hostedActive && consented);
  $('byokActiveBadge').hidden = !byokActive;

  // Built-in AI stays locked until the user agrees to the data notice.
  const hostedOpt = document.querySelector('.engine-option[data-engine="hosted"]');
  hostedOpt.classList.toggle('locked', !consented);
  $('hostedConsentGateBtn').hidden = consented;
  $('engineOptHosted').setAttribute('aria-disabled', consented ? 'false' : 'true');

  if (!state.engineView || (state.engineView === 'hosted' && !consented)) {
    state.engineView = consented && !byokActive && !(eng && eng.kind === 'cloud') ? 'hosted' : 'byok';
  }
  renderEngineView();
}

function renderEngineView() {
  const view = state.engineView || 'hosted';
  const eng = state.engineData && state.engineData.engine;
  $('engineOptHosted').setAttribute('aria-checked', view === 'hosted' ? 'true' : 'false');
  $('engineOptByok').setAttribute('aria-checked', view === 'byok' ? 'true' : 'false');
  $('engineOptHosted').tabIndex = view === 'hosted' ? 0 : -1;
  $('engineOptByok').tabIndex = view === 'byok' ? 0 : -1;
  $('hostedPanel').hidden = view !== 'hosted';
  $('byokPanel').hidden = view !== 'byok';
  $('switchToHostedBtn').hidden = !(view === 'hosted' && eng && eng.active !== 'hosted');
}

function selectEngineView(view) {
  if (view === 'hosted' && !hostedConsented()) {
    state.consentFromGate = true;
    openConsentDialog();
    return;
  }
  state.engineView = view;
  renderEngineView();
}

// Share of today's free credits used: green, red once it reaches 100%.
function renderQuotaCard() {
  const q = state.quota;
  const box = $('quotaBox');
  const bar = $('quotaProgressBar');
  const fill = $('quotaBarFill');
  if (!q || typeof q.limit !== 'number' || q.limit <= 0 || typeof q.remaining !== 'number') {
    $('quotaSummaryText').textContent = '';
    $('quotaResetHint').textContent = '';
    fill.style.width = '0%';
    box.classList.remove('full');
    bar.setAttribute('aria-valuenow', '0');
    return;
  }
  const used = Math.max(0, Math.min(q.limit, q.limit - q.remaining));
  const pct = Math.round((used / q.limit) * 100);
  $('quotaSummaryText').textContent = '已用 ' + pct + '%';
  bar.setAttribute('aria-valuenow', String(pct));
  bar.setAttribute('aria-valuetext', '已用 ' + pct + '%');
  fill.style.width = pct + '%';
  box.classList.toggle('full', pct >= 100);
  box.classList.toggle('low', pct >= 66 && pct < 100);
  let reset = '';
  try {
    const t = q.resetAt ? new Date(q.resetAt) : null;
    if (t && !Number.isNaN(t.getTime())) reset = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' 重置。';
  } catch (e) { /* ignore */ }
  $('quotaResetHint').textContent = reset;
}

// One-off results ("連線正常", "已改用內建 AI", errors) appear as a toast that
// leaves on its own. Errors stay longer, and hovering keeps any toast up.
// 'info' progress text is skipped: the busy button already says what's going on.
const TOAST_MS = { ok: 3200, err: 7000, info: 3200 };
const toastState = { timer: 0 };

function hideToast() {
  const el = $('toast');
  clearTimeout(toastState.timer);
  el.classList.remove('show');
  toastState.timer = setTimeout(() => { el.hidden = true; }, 200);
}

function armToast(ms) {
  clearTimeout(toastState.timer);
  toastState.timer = setTimeout(hideToast, ms);
}

function showToast(kind, text) {
  const el = $('toast');
  clearTimeout(toastState.timer);
  el.dataset.kind = kind;
  el.className = 'toast ' + kind;
  $('toastIconUse').setAttribute('href', 'icons/lucide-sprite.svg#' + (kind === 'err' ? 'circle-alert' : 'check'));
  $('toastText').textContent = text;
  el.hidden = false;
  void el.offsetWidth;
  el.classList.add('show');
  armToast(TOAST_MS[kind] || TOAST_MS.ok);
}

function showHostedTestResult(cls, text) {
  if (cls === 'info') return;
  showToast(cls, text);
}

async function onHostedTest() {
  const btn = $('hostedTestBtn');
  btn.disabled = true;
  btn.textContent = '測試中…';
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
    showHostedTestResult('ok', '連線正常（' + res.latencyMs + ' ms，試譯「' + res.sample + '」）');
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

async function onSwitchToHosted() {
  const res = await send({ type: 'engine-use-hosted' });
  if (res && res.ok) {
    if (res.quota) state.quota = res.quota;
    showHostedTestResult('ok', '已改用內建 AI。');
    state.engineView = 'hosted';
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
    savedHint.textContent = '已儲存 ' + info.displayName + ' 的 API Key。留空就沿用，貼上新的會覆蓋。';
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

  select.appendChild(option(CUSTOM_MODEL_OPTION, '自行輸入模型 ID…'));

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
    '我同意由瀏覽器把字幕文字直接送給 ' + recipient + ' 處理。';

  const consentMap = (state.engineData && state.engineData.cloudConsent) || {};
  const key = currentConsentKey();
  const already = !!(key && consentMap[key] != null);
  $('aiConsentCheck').checked = already;
}

function showTestResult(cls, text) {
  if (cls === 'info' && /^正在/.test(text)) return;
  showToast(cls, text);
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
    showTestResult('ok', '連線正常，已儲存（' + res.latencyMs + ' ms，試譯「' + res.sample + '」）');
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

// The same text-shadow the overlay draws, so the previews match it.
function buildOutlineShadow(s) {
  return MS.outlineShadow(s.outlineEnabled, s.outlineColor, s.outlineStyle);
}

function stylesMatchPreset(a, b) {
  return a.textColor.toLowerCase() === b.textColor.toLowerCase() &&
    a.backgroundColor.toLowerCase() === b.backgroundColor.toLowerCase() &&
    Math.abs(Number(a.backgroundOpacity) - Number(b.backgroundOpacity)) < 0.01 &&
    !!a.outlineEnabled === !!b.outlineEnabled &&
    a.outlineColor.toLowerCase() === b.outlineColor.toLowerCase() &&
    (a.outlineStyle || 'soft') === (b.outlineStyle || 'soft') &&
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
    const shadow = buildOutlineShadow(preset.styles);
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
  $('styleOutlineStyle').value = s.outlineStyle === 'hard' ? 'hard' : 'soft';
  $('styleOutlineStyle').disabled = !s.outlineEnabled;
  renderStylePreview();
  updateActivePresetCard();
}

function renderStylePreview() {
  const s = state.styles;
  const bg = hexToRgba(s.backgroundColor, s.backgroundOpacity);
  const shadow = buildOutlineShadow(s);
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
// getVoices() is often empty until the browser fires 'voiceschanged'.
function loadSpeechVoices() {
  const synth = window.speechSynthesis;
  const now = synth.getVoices() || [];
  if (now.length) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = () => { synth.removeEventListener('voiceschanged', done); resolve(synth.getVoices() || []); };
    synth.addEventListener('voiceschanged', done);
    setTimeout(done, 1500);
  });
}

async function speakText(text) {
  if (!text || typeof window.speechSynthesis === 'undefined') return;
  try {
    window.speechSynthesis.cancel();
    const accent = $('pronunciationAccent').value || 'en-US';
    const voice = MS.pickSpeechVoice(await loadSpeechVoices(), accent);
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = voice ? voice.lang : accent;
    if (voice) utter.voice = voice;
    utter.rate = 0.95;
    window.speechSynthesis.speak(utter);
  } catch (e) { /* ignore speech errors */ }
}

// Says which voice the 生詞本 uses and, when it isn't a natural-sounding one,
// how to get one on this system.
async function renderVoiceHint() {
  const hint = $('voiceHint');
  if (!hint || typeof window.speechSynthesis === 'undefined') return;
  const accent = $('pronunciationAccent').value || 'en-US';
  const voice = MS.pickSpeechVoice(await loadSpeechVoices(), accent);
  if (!voice) {
    hint.textContent = '這台電腦沒有英文語音，可以在系統的語音設定裡下載。';
    hint.hidden = false;
    return;
  }
  if (MS.isNaturalVoice(voice)) {
    hint.hidden = true;
    return;
  }
  const isMac = /Mac/i.test(navigator.platform || navigator.userAgent || '');
  hint.textContent = '目前語音：' + voice.name + '。' + (isMac
    ? '想要更自然的聲音，可以到「系統設定 › 輔助使用 › 朗讀內容 › 系統語音」下載英文的「進階」語音（例如 Ava 或 Zoe），然後重開 Chrome。'
    : '想要更自然的聲音，可以在系統的語音設定裡下載英文的自然語音，然後重開瀏覽器。');
  hint.hidden = false;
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
    cardsEl.appendChild(el('p', 'hint', '沒有符合條件的單字。'));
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
    const speakWordBtn = el('button', 'icon-btn');
    speakWordBtn.appendChild(icon('volume-2'));
    speakWordBtn.type = 'button';
    speakWordBtn.title = '播放發音';
    speakWordBtn.setAttribute('aria-label', '播放 ' + (w.lemma || w.word) + ' 的發音');
    speakWordBtn.addEventListener('click', () => speakText(w.lemma || w.word));
    const delBtn = el('button', 'icon-btn danger');
    delBtn.appendChild(icon('trash-2'));
    delBtn.type = 'button';
    delBtn.title = '刪除';
    delBtn.setAttribute('aria-label', '刪除 ' + (w.lemma || w.word));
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
      const exBox = el('div', 'word-example');
      const exRow = el('div', 'word-example-row');
      exRow.appendChild(el('p', 'word-example-en', w.example));
      const speakExBtn = el('button', 'icon-btn');
      speakExBtn.appendChild(icon('volume-2'));
      speakExBtn.type = 'button';
      speakExBtn.title = '播放例句';
      speakExBtn.setAttribute('aria-label', '播放例句');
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
  renderVoiceHint();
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
    ? entries.length + ' 筆 · ' + formatBytes(totalBytes)
    : '0 筆';
  $('cacheSummary').textContent = entries.length ? '共 ' + label : '';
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
    const card = el('div', 'cache-series');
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
// Same wording as the Mac app (HostedUsageStats.costText): small amounts keep
// enough digits not to read as zero.
function formatCostDisplay(costUsd) {
  const usd = Math.max(0, Number(costUsd) || 0);
  const twd = usd * USD_TO_TWD;
  let usdText;
  if (usd === 0) usdText = 'US$0';
  else if (usd < 0.0001) usdText = '不到 US$0.0001';
  else if (usd < 1) usdText = 'US$' + usd.toFixed(4);
  else usdText = 'US$' + usd.toFixed(2);
  let twdText;
  if (usd === 0) twdText = 'NT$0';
  else if (twd < 0.1) twdText = '不到 NT$0.1';
  else if (twd < 10) twdText = '約 NT$' + twd.toFixed(1);
  else twdText = '約 NT$' + Math.round(twd);
  return { usdText: usdText, twdText: twdText, full: usdText + '（' + twdText + '）' };
}

// Why the cost may be low or zero: lines the server already had in its
// shared cache cost nothing. Null when nothing came from cache.
function cacheNoteText(u) {
  const cachedLines = Number(u && u.cachedLines) || 0;
  if (cachedLines <= 0) return null;
  if ((Number(u.cachedRequests) || 0) >= (Number(u.totalRequests) || 0)) {
    return '這些字幕都已經有人用 AI 處理過，直接用伺服器上的共用結果，所以沒有花到 AI 費用。';
  }
  return '其中 ' + cachedLines.toLocaleString() + ' 句已經有人處理過，直接用伺服器上的共用結果，不另花 AI 費用。';
}

function renderAboutUsage() {
  const u = state.hostedUsage || { totalLines: 0, totalEpisodes: 0, totalCostUsd: 0 };
  const lines = Number(u.totalLines) || 0;
  const episodes = Number(u.totalEpisodes) || 0;
  const cost = formatCostDisplay(u.totalCostUsd);

  $('usageTotalLines').textContent = lines.toLocaleString() + ' 句';
  $('usageTotalEpisodes').textContent = episodes.toLocaleString() + ' 部';
  $('usageTotalCost').textContent = cost.full;

  const note = cacheNoteText(u);
  $('usageSummarySentence').textContent =
    'MultiSub 免費 AI 已為你處理了 ' + lines.toLocaleString() +
    ' 句字幕，共 ' + episodes.toLocaleString() + ' 部影片，AI 費用' +
    (cost.usdText === 'US$0' ? '為 US$0。' : '約 ' + cost.full + '。') + (note ? note : '');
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
  buildModePicker();
  for (const l of MS.LANGUAGES) $('genTargetLang').appendChild(option(l.code, l.label));
  for (const lv of MS.LEVELS) $('genAnnotateLevel').appendChild(option(lv.id, lv.label));
  for (const id of MSCloudLLM.PROVIDER_IDS) {
    const p = MSCloudLLM.PROVIDERS[id];
    $('aiProvider').appendChild(option(id, p.displayName));
  }
  for (const f of FONT_OPTIONS) $('styleFontFamily').appendChild(option(f.css, f.title));

  buildStylePresets();
  MSSelect.enhanceAll(document);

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

  // Consent dialog (first run, or the 「需要先同意使用條款」 button)
  $('consentAgreeBtn').addEventListener('click', onConsentAgree);
  $('consentDeclineBtn').addEventListener('click', onConsentDecline);
  $('consentDialog').addEventListener('close', () => { state.consentFromGate = false; });
  $('hostedConsentGateBtn').addEventListener('click', () => {
    state.consentFromGate = true;
    openConsentDialog();
  });

  // Engine choice
  $('engineOptHosted').addEventListener('click', () => selectEngineView('hosted'));
  $('engineOptByok').addEventListener('click', () => selectEngineView('byok'));
  bindRadioKeys(document.querySelector('.engine-picker'), (b) => {
    if (b.id === 'engineOptHosted' && !hostedConsented()) return;
    b.click();
  });

  // General prefs
  $('genTargetLang').addEventListener('change', (e) => savePrefs({ targetLang: e.target.value }));
  $('genAnnotateLevel').addEventListener('change', (e) => savePrefs({ annotateLevel: e.target.value }));

  // Hosted AI actions
  $('hostedTestBtn').addEventListener('click', onHostedTest);
  $('toast').addEventListener('mouseenter', () => clearTimeout(toastState.timer));
  $('toast').addEventListener('mouseleave', () => armToast(1600));
  $('hostedRefreshQuotaBtn').addEventListener('click', onHostedRefreshQuota);
  $('switchToHostedBtn').addEventListener('click', onSwitchToHosted);

  // BYOK drawer
  $('aiProvider').addEventListener('change', () => {
    $('aiApiKey').value = '';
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
    const btn = $('toggleKeyVisibility');
    btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    btn.setAttribute('aria-label', showing ? '顯示 API Key' : '隱藏 API Key');
    btn.querySelector('use').setAttribute('href', 'icons/lucide-sprite.svg#' + (showing ? 'eye' : 'eye-off'));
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
  $('styleOutlineStyle').addEventListener('change', (e) => updateStyle({ outlineStyle: e.target.value }));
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
  maybeShowFirstRunConsent();
  registerSignalsAndFetchQuota();
}

init();

// The 生詞本's voice hint follows the 美式 / 英式 choice.
if (document.getElementById('pronunciationAccent')) {
  document.getElementById('pronunciationAccent').addEventListener('change', () => { renderVoiceHint(); });
}
