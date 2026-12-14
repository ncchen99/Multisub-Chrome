// Port of MultiSub/Shared/Config.swift for Chrome: the settings object
// (`config` in chrome.storage.local) shared by the service worker, the popup
// and the options page, plus the API keys (`secrets`, a separate key that is
// never sent to content scripts).
//
// The storage area is injectable (setStorage / createStore) so Node tests
// can run against an in-memory fake with the same get/set/remove promise API
// as chrome.storage.local.
//
// globalThis.MSConfig + module.exports.
(function (root) {
  'use strict';

  const CONFIG_KEY = 'config';
  const SECRETS_KEY = 'secrets';

  const PROVIDER_IDS = Object.freeze(['anthropic', 'openai', 'openrouter', 'gemini', 'custom']);
  const ENGINE_IDS = Object.freeze(['hosted', 'auto', 'local', 'cloud', 'ollama']);
  const PROVIDER_NAMES = Object.freeze({
    anthropic: 'Anthropic Claude',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    gemini: 'Google Gemini',
    custom: '自訂（OpenAI 相容）'
  });
  // Mirrors CloudProvider.defaultModel (cloud-llm.js holds the full
  // metadata); kept here so config.js has no load-order dependency.
  const DEFAULT_MODELS = Object.freeze({
    anthropic: 'claude-haiku-5-5',
    openai: 'gpt-6-luna',
    openrouter: 'anthropic/claude-haiku-5.5',
    gemini: 'gemini-3.1-flash-lite',
    custom: ''
  });

  // ---------------------------------------------------------------------------
  // SubtitleStyle
  // ---------------------------------------------------------------------------
  const SubtitleStyle = Object.freeze({
    defaultTextColor: '#ffffff',
    defaultBackgroundColor: '#000000',
    defaultBackgroundOpacity: 0,
    defaultOutlineEnabled: true,
    defaultOutlineColor: '#000000',
    defaultOutlineStyle: 'soft',
    defaultFontFamily: '"Netflix Sans", "Helvetica Neue", "Segoe UI", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif',
    defaultLineHeight: 1.35,
    defaultBoldEnabled: false
  });

  // Font options offered on the styles page (stored verbatim as CSS).
  const FONT_OPTIONS = Object.freeze([
    { id: 'netflix', label: '預設 Netflix Sans', value: SubtitleStyle.defaultFontFamily },
    { id: 'system', label: '系統預設', value: 'system-ui, -apple-system, "Segoe UI", "PingFang TC", "Microsoft JhengHei", sans-serif' },
    { id: 'serif', label: '襯線體', value: 'Georgia, "Noto Serif TC", "PMingLiU", serif' }
  ]);

  function defaultStyles() {
    return {
      textColor: SubtitleStyle.defaultTextColor,
      backgroundColor: SubtitleStyle.defaultBackgroundColor,
      backgroundOpacity: SubtitleStyle.defaultBackgroundOpacity,
      outlineEnabled: SubtitleStyle.defaultOutlineEnabled,
      outlineColor: SubtitleStyle.defaultOutlineColor,
      outlineStyle: SubtitleStyle.defaultOutlineStyle,
      fontFamily: SubtitleStyle.defaultFontFamily,
      lineHeight: SubtitleStyle.defaultLineHeight,
      boldEnabled: SubtitleStyle.defaultBoldEnabled
    };
  }

  // The style every install had before outlineStyle existed (a half-opaque
  // box and a crisp outline). Only used to recognise a saved style that is
  // still exactly that default; see normalizeStyles().
  const LEGACY_DEFAULT_STYLES = Object.freeze({
    textColor: '#ffffff',
    backgroundColor: '#000000',
    backgroundOpacity: 0.5,
    outlineEnabled: true,
    outlineColor: '#000000',
    fontFamily: SubtitleStyle.defaultFontFamily,
    lineHeight: 1.35,
    boldEnabled: false
  });

  // Like SubtitleStyle.init(from:): each missing (or wrongly typed) field
  // falls back to its default on its own.
  //
  // A style saved before outlineStyle existed has no such field. If it is
  // still the old default untouched, the user never chose it, so it moves
  // to the new default (no box, soft outline). Anything else was the user's
  // own choice: it keeps its box and gets the crisp outline it was drawn
  // with ('hard').
  function normalizeStyles(raw) {
    const d = defaultStyles();
    const s = raw && typeof raw === 'object' ? raw : {};
    const str = (v, def) => (typeof v === 'string' ? v : def);
    const num = (v, def) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
    const bool = (v, def) => (typeof v === 'boolean' ? v : def);
    const legacy = Object.keys(LEGACY_DEFAULT_STYLES).some((k) => s[k] !== undefined) && s.outlineStyle === undefined;
    if (legacy) {
      const l = LEGACY_DEFAULT_STYLES;
      const untouched = str(s.textColor, l.textColor).toLowerCase() === l.textColor &&
        str(s.backgroundColor, l.backgroundColor).toLowerCase() === l.backgroundColor &&
        Math.abs(num(s.backgroundOpacity, l.backgroundOpacity) - l.backgroundOpacity) < 0.001 &&
        bool(s.outlineEnabled, l.outlineEnabled) === l.outlineEnabled &&
        str(s.outlineColor, l.outlineColor).toLowerCase() === l.outlineColor &&
        str(s.fontFamily, l.fontFamily) === l.fontFamily &&
        Math.abs(num(s.lineHeight, l.lineHeight) - l.lineHeight) < 0.001 &&
        bool(s.boldEnabled, l.boldEnabled) === l.boldEnabled;
      if (untouched) return d;
    }
    return {
      textColor: str(s.textColor, d.textColor),
      backgroundColor: str(s.backgroundColor, d.backgroundColor),
      backgroundOpacity: num(s.backgroundOpacity, d.backgroundOpacity),
      outlineEnabled: bool(s.outlineEnabled, d.outlineEnabled),
      outlineColor: str(s.outlineColor, d.outlineColor),
      outlineStyle: legacy ? 'hard' : (s.outlineStyle === 'hard' || s.outlineStyle === 'soft' ? s.outlineStyle : d.outlineStyle),
      fontFamily: str(s.fontFamily, d.fontFamily),
      lineHeight: num(s.lineHeight, d.lineHeight),
      boldEnabled: bool(s.boldEnabled, d.boldEnabled)
    };
  }

  // ---------------------------------------------------------------------------
  // CloudSettings
  // ---------------------------------------------------------------------------

  // Foundation's CharacterSet.whitespacesAndNewlines and .controlCharacters.
  const WS_NL = '\\p{Zs}\\t\\n\\u000B\\f\\r\\u0085\\u2028\\u2029';
  const TRIM_RE = new RegExp('^[' + WS_NL + ']+|[' + WS_NL + ']+$', 'gu');
  const UNSAFE_RE = new RegExp('[' + WS_NL + '\\p{Cc}\\p{Cf}]', 'u');

  /** String.trimmingCharacters(in: .whitespacesAndNewlines). */
  function trimWS(s) {
    return String(s == null ? '' : s).replace(TRIM_RE, '');
  }

  function normalizeProvider(p) {
    return PROVIDER_IDS.includes(p) ? p : 'anthropic';
  }

  function defaultCloud() {
    return { provider: 'anthropic', model: '', baseURL: '' };
  }

  // An unknown provider (written by a newer build) falls back to the default.
  function normalizeCloud(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return {
      provider: normalizeProvider(c.provider),
      model: typeof c.model === 'string' ? c.model : '',
      baseURL: typeof c.baseURL === 'string' ? c.baseURL : ''
    };
  }

  /** The model actually requested: the setting, else the provider default. */
  function resolvedModel(cloud) {
    const c = normalizeCloud(cloud);
    const trimmed = trimWS(c.model);
    return trimmed || DEFAULT_MODELS[c.provider] || '';
  }

  // RFC 3986 characters URLComponents(string:) accepts unescaped.
  const URL_ALLOWED = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*$/;

  // A small URLComponents(string:) for the parts normalizedBaseURL needs.
  // Returns null for anything URLComponents would reject.
  function parseURLComponents(str) {
    if (!URL_ALLOWED.test(str)) return null;
    if (/%(?![0-9A-Fa-f]{2})/.test(str)) return null;
    const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(str);
    if (!m) return null;
    const scheme = m[1];
    let rest = m[2];
    const out = { scheme: scheme, host: null, port: null, path: '' };
    const hashAt = rest.indexOf('#');
    if (hashAt >= 0) rest = rest.slice(0, hashAt);
    const qAt = rest.indexOf('?');
    if (qAt >= 0) rest = rest.slice(0, qAt);
    if (!rest.startsWith('//')) {
      out.path = rest;
      return out;
    }
    rest = rest.slice(2);
    const slash = rest.indexOf('/');
    let authority = slash >= 0 ? rest.slice(0, slash) : rest;
    out.path = slash >= 0 ? rest.slice(slash) : '';
    const at = authority.lastIndexOf('@');
    if (at >= 0) authority = authority.slice(at + 1);
    let host;
    let portStr = null;
    if (authority.startsWith('[')) {
      const close = authority.indexOf(']');
      if (close < 0) return null;
      host = authority.slice(0, close + 1);
      const after = authority.slice(close + 1);
      if (after) {
        if (after[0] !== ':') return null;
        portStr = after.slice(1);
      }
    } else {
      const colon = authority.indexOf(':');
      if (colon >= 0) {
        host = authority.slice(0, colon);
        portStr = authority.slice(colon + 1);
      } else {
        host = authority;
      }
      if (/[[\]]/.test(host)) return null;
    }
    if (portStr != null && portStr !== '') {
      if (!/^[0-9]+$/.test(portStr)) return null;
      out.port = parseInt(portStr, 10);
    }
    out.host = host;
    return out;
  }

  /**
   * A custom server's address the way consent compares it: scheme and host
   * lowercased, the port only when it isn't the scheme's default, the path
   * without trailing slashes, no credentials, query or fragment. null unless
   * it's an http(s) URL with a host.
   */
  function normalizedBaseURL(raw) {
    const trimmed = trimWS(raw);
    const c = parseURLComponents(trimmed);
    if (!c) return null;
    const scheme = c.scheme.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return null;
    const host = c.host == null ? '' : c.host.toLowerCase();
    if (!host) return null;
    let normalized = scheme + '://' + host;
    if (c.port != null && c.port !== (scheme === 'https' ? 443 : 80)) normalized += ':' + c.port;
    let path = c.path;
    while (path.endsWith('/')) path = path.slice(0, -1);
    return normalized + path;
  }

  const MSG_SCHEME = 'API 網址格式不正確，請以 http:// 或 https:// 開頭。';
  const MSG_PLAIN_HTTP = 'API 網址格式不正確：遠端伺服器請使用 https://，http:// 只能用於本機（localhost、127.0.0.1、[::1]），以免 API Key 與字幕以明文傳送。';
  const MSG_FORMAT = 'API 網址格式不正確。主機名稱請用英文字母、數字、點或連字號，網址裡不要有帳號密碼（@）、反斜線或空白。';

  const isAsciiDigit = (ch) => ch >= '0' && ch <= '9';
  const isAsciiLetter = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
  const isAsciiHex = (ch) => isAsciiDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
  const allChars = (s, pred) => Array.from(s).every(pred);

  // WHATWG's "ends in a number".
  function endsInNumber(host) {
    const labels = host.split('.');
    if (labels.length > 1 && labels[labels.length - 1] === '') labels.pop();
    const last = (labels[labels.length - 1] || '').toLowerCase();
    if (!last) return false;
    if (allChars(last, isAsciiDigit)) return true;
    return last.startsWith('0x') && allChars(last.slice(2), isAsciiHex);
  }

  function isDottedDecimalIPv4(host) {
    const parts = host.split('.');
    return parts.length === 4 && parts.every((part) => {
      if (part.length < 1 || part.length > 3 || !allChars(part, isAsciiDigit)) return false;
      if (part !== '0' && part.startsWith('0')) return false;
      return parseInt(part, 10) <= 255;
    });
  }

  function isPlainAuthority(authority) {
    let host;
    let port = '';
    if (authority.startsWith('[')) {
      const close = authority.indexOf(']');
      if (close < 0) return false;
      host = authority.slice(1, close);
      const rest = authority.slice(close + 1);
      if (rest) {
        if (rest[0] !== ':') return false;
        port = rest.slice(1);
      }
      if (!host || !allChars(host, (ch) => isAsciiHex(ch) || ch === ':' || ch === '.')) return false;
    } else {
      const colon = authority.indexOf(':');
      if (colon >= 0) {
        host = authority.slice(0, colon);
        port = authority.slice(colon + 1);
      } else {
        host = authority;
      }
      if (!host ||
          !allChars(host, (ch) => isAsciiLetter(ch) || isAsciiDigit(ch) || '-._'.includes(ch)) ||
          !(!endsInNumber(host) || isDottedDecimalIPv4(host))) {
        return false;
      }
    }
    if (!allChars(port, isAsciiDigit)) return false;
    return port === '' || parseInt(port, 10) <= 65535;
  }

  /**
   * Why `raw` can't be a custom server's address, as the message to show,
   * or null when it can. See Config.swift for the rationale: the address
   * must name the same server for every URL parser and every reader.
   */
  function baseURLProblem(raw) {
    const trimmed = trimWS(raw);
    const schemeEnd = trimmed.indexOf('://');
    if (schemeEnd < 0 || !['http', 'https'].includes(trimmed.slice(0, schemeEnd).toLowerCase())) {
      return MSG_SCHEME;
    }
    const afterScheme = trimmed.slice(schemeEnd + 3);
    let authority = '';
    for (const ch of afterScheme) {
      if ('/?#'.includes(ch)) break;
      authority += ch;
    }
    if (trimmed.includes('\\') || UNSAFE_RE.test(trimmed) || !isPlainAuthority(authority) ||
        normalizedBaseURL(trimmed) == null) {
      return MSG_FORMAT;
    }
    // L-3: a key sent over plain http is readable on the way; only the
    // machine itself (LM Studio, Ollama) may be reached without TLS.
    if (trimmed.slice(0, schemeEnd).toLowerCase() === 'http' && !isLoopbackURL(trimmed)) {
      return MSG_PLAIN_HTTP;
    }
    return null;
  }

  function isLoopbackURL(raw) {
    const c = parseURLComponents(trimWS(raw));
    if (!c || c.host == null) return false;
    let host = String(c.host).toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === 'localhost' || host === '::1') return true;
    return isDottedDecimalIPv4(host) && host.split('.')[0] === '127';
  }

  // ---------------------------------------------------------------------------
  // SharedPrefs
  // ---------------------------------------------------------------------------
  const SharedPrefs = Object.freeze({
    defaultMode: 'netflix',
    defaultAnnotateLevel: 'B1'
  });

  function normalizePrefs(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = { updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0 };
    if (typeof raw.mode === 'string') out.mode = raw.mode;
    if (typeof raw.targetLang === 'string') out.targetLang = raw.targetLang;
    if (typeof raw.annotateLevel === 'string') out.annotateLevel = raw.annotateLevel;
    return out;
  }

  // ---------------------------------------------------------------------------
  // MultiSubConfig
  // ---------------------------------------------------------------------------
  const CUSTOM_CONSENT_PREFIX = 'custom:';

  function defaultConfig() {
    return {
      styles: defaultStyles(),
      // Default to built-in free hosted AI so fresh installs work with zero setup.
      engine: 'hosted',
      cloud: defaultCloud(),
      prefs: null,
      onboardingCompleted: false,
      cloudConsent: {},
      // H-3: when the user agreed to send subtitles to the MultiSub hosted
      // service (ms since epoch), or null. Nothing reaches the server before.
      hostedConsent: null,
      // When the user answered 「不同意」 in the first-run consent dialog
      // (ms since epoch), or null. Only decides whether the dialog shows again.
      hostedDeclined: null
    };
  }

  function hasHostedConsent(config) {
    const v = config && config.hostedConsent;
    return typeof v === 'number' && Number.isFinite(v) && v > 0;
  }

  /** Mutates and returns `config`. */
  function recordHostedConsent(config, timestamp) {
    config.hostedConsent = typeof timestamp === 'number' ? timestamp : Date.now();
    config.hostedDeclined = null;
    return config;
  }

  /** Mutates and returns `config`: the user said no in the first-run dialog. */
  function recordHostedDecline(config, timestamp) {
    config.hostedConsent = null;
    config.hostedDeclined = typeof timestamp === 'number' ? timestamp : Date.now();
    return config;
  }

  function hasValidByok(config, secrets) {
    const c = normalizeConfig(config);
    if (!hasCloudConsent(c, c.cloud)) return false;
    const provider = c.cloud.provider;
    if (provider === 'custom') {
      return !!trimWS(c.cloud.baseURL) && !!trimWS(c.cloud.model);
    }
    return !!(secrets && typeof secrets[provider] === 'string' && trimWS(secrets[provider]));
  }

  /**
   * Resolves which engine is active for the given config and secrets.
   * - engine === 'hosted': always uses MultiSub Free Hosted AI.
   * - engine === 'auto': uses BYOK cloud/custom if configured+consented, else hosted.
   * - engine === 'cloud' | 'ollama' | 'local': requires BYOK cloud/custom (never silently falls back to hosted).
   */
  function resolvedEngine(config, secrets) {
    const c = normalizeConfig(config);
    const provider = c.cloud.provider;
    const providerName = PROVIDER_NAMES[provider] || provider;
    const model = resolvedModel(c.cloud);
    const hasKey = !!(secrets && typeof secrets[provider] === 'string' && trimWS(secrets[provider]));
    const hasConsent = hasCloudConsent(c, c.cloud);
    const byokReady = hasValidByok(c, secrets);

    const useHosted = c.engine === 'hosted' || (c.engine === 'auto' && !byokReady);
    if (useHosted) {
      const consented = hasHostedConsent(c);
      return {
        kind: 'hosted',
        active: 'hosted',
        configured: c.engine,
        label: 'MultiSub 免費 AI',
        ready: consented,
        needsConsent: !consented,
        provider: 'hosted',
        providerName: 'MultiSub 免費 AI',
        model: '免費內建 AI',
        cloudProvider: provider,
        hasKey: hasKey,
        hasConsent: hasConsent,
        localModelId: '',
        localModelDownloaded: false,
        localModelLoaded: false
      };
    }

    const out = {
      kind: 'cloud',
      configured: c.engine,
      label: byokReady ? [providerName, model].filter(Boolean).join(' · ') : '',
      ready: byokReady,
      provider: provider,
      providerName: providerName,
      model: model,
      hasKey: hasKey,
      hasConsent: hasConsent,
      localModelId: '',
      localModelDownloaded: false,
      localModelLoaded: false
    };
    if (byokReady) out.active = 'cloud';
    if (provider === 'custom' && c.cloud.baseURL) out.baseURL = c.cloud.baseURL;
    return out;
  }

  /**
   * The cloudConsent key for sending to `provider`: its id, or for custom
   * the prefix plus normalizedBaseURL (null when that address is unusable).
   */
  function consentKey(provider, baseURL) {
    if (provider !== 'custom') return provider;
    const n = normalizedBaseURL(baseURL || '');
    return n == null ? null : CUSTOM_CONSENT_PREFIX + n;
  }

  // hasCloudConsent(config, cloudSettings) or hasCloudConsent(config, provider, baseURL)
  function hasCloudConsent(config, providerOrSettings, baseURL) {
    let provider = providerOrSettings;
    let base = baseURL;
    if (providerOrSettings && typeof providerOrSettings === 'object') {
      provider = providerOrSettings.provider;
      base = providerOrSettings.baseURL;
    }
    const key = consentKey(provider, base || '');
    if (key == null) return false;
    const consent = (config && config.cloudConsent) || {};
    return Object.prototype.hasOwnProperty.call(consent, key) && consent[key] != null;
  }

  /** Mutates and returns `config`. */
  function recordCloudConsent(config, provider, baseURL, timestamp) {
    const key = consentKey(provider, baseURL || '');
    if (key == null) return config;
    if (!config.cloudConsent || typeof config.cloudConsent !== 'object') config.cloudConsent = {};
    config.cloudConsent[key] = typeof timestamp === 'number' ? timestamp : Date.now();
    return config;
  }

  // Like MultiSubConfig.init(from:): every field decodes on its own, and the
  // legacy plain "custom" consent moves to the saved custom address.
  function normalizeConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = defaultConfig();
    out.styles = normalizeStyles(r.styles);
    out.cloud = normalizeCloud(r.cloud);
    out.prefs = normalizePrefs(r.prefs);
    out.onboardingCompleted = typeof r.onboardingCompleted === 'boolean' ? r.onboardingCompleted : false;
    const consent = {};
    if (r.cloudConsent && typeof r.cloudConsent === 'object' && !Array.isArray(r.cloudConsent)) {
      for (const k of Object.keys(r.cloudConsent)) {
        const v = r.cloudConsent[k];
        if (typeof v === 'number' && Number.isFinite(v)) consent[k] = v;
      }
    }
    if (Object.prototype.hasOwnProperty.call(consent, 'custom')) {
      const legacy = consent.custom;
      delete consent.custom;
      const key = consentKey('custom', out.cloud.baseURL);
      if (key != null && consent[key] == null) consent[key] = legacy;
    }
    out.cloudConsent = consent;
    out.hostedConsent = typeof r.hostedConsent === 'number' && Number.isFinite(r.hostedConsent) && r.hostedConsent > 0
      ? r.hostedConsent : null;
    out.hostedDeclined = out.hostedConsent == null && typeof r.hostedDeclined === 'number' && Number.isFinite(r.hostedDeclined) && r.hostedDeclined > 0
      ? r.hostedDeclined : null;
    if (ENGINE_IDS.includes(r.engine)) {
      out.engine = r.engine;
    } else if (r.engine == null && Object.keys(consent).length > 0) {
      // Legacy v1.0 config with recorded BYOK consent and no explicit engine field.
      out.engine = 'auto';
    } else {
      out.engine = 'hosted';
    }
    // Unknown extra keys (written by a newer build) are kept as they are.
    for (const k of Object.keys(r)) {
      if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = r[k];
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------------
  function defaultStorage() {
    try {
      if (root.chrome && root.chrome.storage && root.chrome.storage.local) return root.chrome.storage.local;
    } catch (e) { /* no chrome */ }
    return null;
  }

  function createStore(storageArea) {
    let area = storageArea || null;
    // Serializes read-modify-write cycles in this context (the stand-in for
    // Config.swift's coordinated write).
    let chain = Promise.resolve();
    const storage = () => {
      const a = area || defaultStorage();
      if (!a) throw new Error('chrome.storage.local is not available');
      return a;
    };
    function serial(fn) {
      const run = chain.then(fn, fn);
      chain = run.catch(() => {});
      return run;
    }

    async function loadConfig() {
      const got = await storage().get(CONFIG_KEY);
      return normalizeConfig(got && got[CONFIG_KEY]);
    }
    async function saveConfig(config) {
      const value = normalizeConfig(config);
      await storage().set({ [CONFIG_KEY]: value });
      return value;
    }
    /** Loads fresh, applies `mutate` (may return a new object), writes it back. */
    function updateConfig(mutate) {
      return serial(async () => {
        const config = await loadConfig();
        const ret = await mutate(config);
        return saveConfig(ret && typeof ret === 'object' ? ret : config);
      });
    }

    async function loadSecrets() {
      const got = await storage().get(SECRETS_KEY);
      const s = got && got[SECRETS_KEY];
      const out = {};
      if (s && typeof s === 'object') {
        for (const k of Object.keys(s)) if (typeof s[k] === 'string' && s[k]) out[k] = s[k];
      }
      return out;
    }
    async function getSecret(provider) {
      const s = await loadSecrets();
      return Object.prototype.hasOwnProperty.call(s, provider) ? s[provider] : null;
    }
    async function hasSecret(provider) {
      return !!(await getSecret(provider));
    }
    function saveSecret(provider, apiKey) {
      return serial(async () => {
        const s = await loadSecrets();
        const key = trimWS(apiKey);
        if (key) s[provider] = key; else delete s[provider];
        await storage().set({ [SECRETS_KEY]: s });
        return true;
      });
    }
    function removeSecret(provider) {
      return serial(async () => {
        const s = await loadSecrets();
        delete s[provider];
        await storage().set({ [SECRETS_KEY]: s });
        return true;
      });
    }

    return {
      setStorage(a) { area = a || null; },
      loadConfig, saveConfig, updateConfig,
      loadSecrets, getSecret, hasSecret, saveSecret, removeSecret
    };
  }

  const defaultStore = createStore(null);

  const MSConfig = {
    CONFIG_KEY: CONFIG_KEY,
    SECRETS_KEY: SECRETS_KEY,
    PROVIDER_IDS: PROVIDER_IDS,
    ENGINE_IDS: ENGINE_IDS,
    DEFAULT_MODELS: DEFAULT_MODELS,
    SubtitleStyle: SubtitleStyle,
    FONT_OPTIONS: FONT_OPTIONS,
    SharedPrefs: SharedPrefs,
    CUSTOM_CONSENT_PREFIX: CUSTOM_CONSENT_PREFIX,
    defaultStyles: defaultStyles,
    normalizeStyles: normalizeStyles,
    LEGACY_DEFAULT_STYLES: LEGACY_DEFAULT_STYLES,
    defaultCloud: defaultCloud,
    normalizeCloud: normalizeCloud,
    normalizeProvider: normalizeProvider,
    resolvedModel: resolvedModel,
    normalizedBaseURL: normalizedBaseURL,
    baseURLProblem: baseURLProblem,
    trimWS: trimWS,
    normalizePrefs: normalizePrefs,
    defaultConfig: defaultConfig,
    normalizeConfig: normalizeConfig,
    hasValidByok: hasValidByok,
    resolvedEngine: resolvedEngine,
    consentKey: consentKey,
    hasHostedConsent: hasHostedConsent,
    recordHostedConsent: recordHostedConsent,
    recordHostedDecline: recordHostedDecline,
    hasCloudConsent: hasCloudConsent,
    recordCloudConsent: recordCloudConsent,
    createStore: createStore,
    setStorage: defaultStore.setStorage,
    loadConfig: defaultStore.loadConfig,
    saveConfig: defaultStore.saveConfig,
    updateConfig: defaultStore.updateConfig,
    loadSecrets: defaultStore.loadSecrets,
    getSecret: defaultStore.getSecret,
    hasSecret: defaultStore.hasSecret,
    saveSecret: defaultStore.saveSecret,
    removeSecret: defaultStore.removeSecret
  };
  Object.freeze(MSConfig);
  root.MSConfig = MSConfig;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSConfig;
})(typeof globalThis !== 'undefined' ? globalThis : this);
