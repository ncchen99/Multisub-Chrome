// Built-in Free Hosted AI client for MultiSub for Chrome.
// Talks to the production Cloudflare Worker API (HOSTED_API_BASE) with a
// deterministic hardware/browser device fingerprint, cached bearer token,
// daily quota tracking, and transparent cumulative usage/cost accounting.
//
// All external dependencies (storage, fetch, sleep, random, now) are
// injectable via createHostedClient() for deterministic unit testing.
// globalThis.MSHostedLLM + module.exports.
(function (root) {
  'use strict';

  const HOSTED_API_BASE = 'https://multisub-api.ncchen99.workers.dev';
  const SUPPORT_URL = 'https://buymeacoffee.com/ncchen';

  const AUTH_KEY = 'hostedAuth';
  const SIGNALS_KEY = 'hostedDeviceSignals';
  const USAGE_KEY = 'hostedUsage';

  const MAX_TRANSLATE_LINES = 30;
  const MAX_ANNOTATE_LINES = 30;
  const MAX_ANNOTATE_CONTEXT = 30;
  const MAX_GLOSSARY_PAIRS = 45;
  const MAX_VOCAB_LINES = 45;
  const MAX_SEEN_MOVIES = 2000;

  const REQUEST_TIMEOUT_MS = 60000;
  const MAX_TRANSIENT_RETRIES = 2;
  const MAX_RETRY_DELAY = 8; // seconds
  const QUOTA_STALE_MS = 60000;
  const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------
  class HostedLLMError extends Error {
    constructor(code, detail, extra) {
      super(detail || code);
      this.name = 'HostedLLMError';
      this.code = code || 'provider-error';
      this.detail = detail || '';
      if (extra && typeof extra === 'object') {
        if (extra.status != null) this.status = extra.status;
        if (extra.quota != null) this.quota = extra.quota;
        if (extra.retryAfter != null) this.retryAfter = extra.retryAfter;
      }
    }
  }

  function isAbortError(e) {
    return !!e && (e.name === 'AbortError' || e.code === 'cancelled');
  }

  function cancellationError() {
    const e = new Error('cancelled');
    e.name = 'AbortError';
    e.code = 'cancelled';
    return e;
  }

  // ---------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------
  // C-1: the server refuses placeholder ids (each would unlock one shared
  // "title" for every request without a real id), so none is ever sent.
  const PLACEHOLDER_MOVIE_IDS = new Set(['unknown', 'fallback', 'undefined', 'null', 'none', 'nan', 'default', 'na', 'n_a', 'n-a']);

  /** The id as the server accepts it, or '' when there is no usable title id. */
  function sanitizeMovieId(id) {
    const cleaned = String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    if (!cleaned || /^[_-]+$/.test(cleaned) || PLACEHOLDER_MOVIE_IDS.has(cleaned.toLowerCase())) return '';
    return cleaned;
  }

  /** sanitizeMovieId, or throws before anything is sent. */
  function requireMovieId(id) {
    const movieId = sanitizeMovieId(id);
    if (!movieId) throw new HostedLLMError('bad-request', '無法辨識這部影片，免費 AI 需要 Netflix 影片編號，請重新整理頁面再試。');
    return movieId;
  }

  function normalizeSignals(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = { hasWindowSignals: raw.hasWindowSignals === true };
    const num = (k) => {
      if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) out[k] = raw[k];
    };
    const str = (k, maxLen) => {
      if (typeof raw[k] === 'string' && raw[k]) out[k] = raw[k].slice(0, maxLen || 256);
    };
    num('screenWidth');
    num('screenHeight');
    num('colorDepth');
    num('devicePixelRatio');
    num('hardwareConcurrency');
    num('deviceMemory');
    str('platform', 128);
    str('language', 64);
    str('timezone', 128);
    str('webglVendor', 256);
    str('webglRenderer', 256);
    str('extId', 128);
    if (out.screenWidth != null && out.screenHeight != null) out.hasWindowSignals = true;
    return out;
  }

  function collectFallbackSignals(runtimeId) {
    const out = { hasWindowSignals: false };
    try {
      const nav = root.navigator;
      if (nav) {
        if (typeof nav.userAgent === 'string') out.userAgent = nav.userAgent.slice(0, 256);
        if (typeof nav.hardwareConcurrency === 'number') out.hardwareConcurrency = nav.hardwareConcurrency;
        if (typeof nav.platform === 'string') out.platform = nav.platform.slice(0, 128);
        if (typeof nav.language === 'string') out.language = nav.language.slice(0, 64);
      }
    } catch (e) { /* no navigator */ }
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (typeof tz === 'string' && tz) out.timezone = tz.slice(0, 128);
    } catch (e) { /* no Intl */ }
    if (runtimeId) {
      out.extId = String(runtimeId);
    } else {
      try {
        if (root.chrome && root.chrome.runtime && root.chrome.runtime.id) {
          out.extId = String(root.chrome.runtime.id);
        }
      } catch (e) { /* no runtime */ }
    }
    return out;
  }

  // Canonical string for SHA-256 hashing. Deliberately excludes any random UUID
  // so reinstalling the extension or clearing local storage on the same machine
  // reproduces the exact same deviceHash.
  function fingerprintPayload(signals, runtimeId) {
    const s = signals && typeof signals === 'object' ? signals : null;
    const extId = (s && s.extId) || runtimeId || (function () {
      try { return root.chrome && root.chrome.runtime && root.chrome.runtime.id ? String(root.chrome.runtime.id) : ''; } catch (e) { return ''; }
    })();
    if (s && s.hasWindowSignals) {
      const parts = [
        'mode=win',
        'sw=' + (s.screenWidth != null ? s.screenWidth : ''),
        'sh=' + (s.screenHeight != null ? s.screenHeight : ''),
        'cd=' + (s.colorDepth != null ? s.colorDepth : ''),
        'dpr=' + (s.devicePixelRatio != null ? s.devicePixelRatio : ''),
        'hc=' + (s.hardwareConcurrency != null ? s.hardwareConcurrency : ''),
        'dm=' + (s.deviceMemory != null ? s.deviceMemory : ''),
        'pl=' + (s.platform || ''),
        'lang=' + (s.language || ''),
        'tz=' + (s.timezone || ''),
        'wv=' + (s.webglVendor || ''),
        'wr=' + (s.webglRenderer || ''),
        'ext=' + extId
      ];
      return 'multisub-chrome-v1:' + parts.join('|');
    }
    const fb = collectFallbackSignals(extId);
    const parts = [
      'mode=sw',
      'ua=' + (fb.userAgent || ''),
      'hc=' + (fb.hardwareConcurrency != null ? fb.hardwareConcurrency : ''),
      'pl=' + (fb.platform || ''),
      'lang=' + (fb.language || ''),
      'tz=' + (fb.timezone || ''),
      'ext=' + (fb.extId || '')
    ];
    return 'multisub-chrome-v1:' + parts.join('|');
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(String(text));
    const subtle = root.crypto && root.crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const buf = await subtle.digest('SHA-256', data);
      const bytes = new Uint8Array(buf);
      let hex = '';
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
    // Node fallback when crypto.subtle is not attached to a vm sandbox.
    if (typeof require === 'function') {
      return require('node:crypto').createHash('sha256').update(data).digest('hex');
    }
    throw new HostedLLMError('internal-error', 'SHA-256 unavailable');
  }

  async function computeDeviceHash(signals, runtimeId) {
    return sha256Hex(fingerprintPayload(signals, runtimeId));
  }

  function defaultUsage() {
    return {
      firstUsedAt: 0,
      totalLines: 0,
      totalRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
      // Requests (and their lines) the server answered from its shared
      // cache: already paid for by whoever asked first, so usage is zero.
      cachedRequests: 0,
      cachedLines: 0,
      seenMovieIds: [],
      totalMovies: 0
    };
  }

  function normalizeUsage(raw) {
    const u = raw && typeof raw === 'object' ? raw : {};
    const seen = Array.isArray(u.seenMovieIds)
      ? u.seenMovieIds.filter((x) => typeof x === 'string' && x && x !== 'unknown').slice(0, MAX_SEEN_MOVIES)
      : [];
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
    return {
      firstUsedAt: num(u.firstUsedAt),
      totalLines: num(u.totalLines),
      totalRequests: num(u.totalRequests),
      totalInputTokens: num(u.totalInputTokens),
      totalOutputTokens: num(u.totalOutputTokens),
      totalCostUsd: num(u.totalCostUsd),
      cachedRequests: num(u.cachedRequests),
      cachedLines: num(u.cachedLines),
      seenMovieIds: seen,
      totalMovies: Math.max(num(u.totalMovies), seen.length)
    };
  }

  function defaultSleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(cancellationError()); return; }
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() { clearTimeout(t); reject(cancellationError()); }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function defaultStorage() {
    try {
      if (root.chrome && root.chrome.storage && root.chrome.storage.local) return root.chrome.storage.local;
    } catch (e) { /* no chrome */ }
    return null;
  }

  function extensionVersion() {
    try {
      const m = root.chrome && root.chrome.runtime && root.chrome.runtime.getManifest && root.chrome.runtime.getManifest();
      if (m && m.version) return String(m.version);
    } catch (e) { /* ignore */ }
    return '1.1.4';
  }

  function headerValue(h, name) {
    if (!h) return null;
    if (typeof h.get === 'function') return h.get(name);
    const k = Object.keys(h).find((x) => x.toLowerCase() === name);
    return k ? h[k] : null;
  }

  function addEpisodeMeta(body, opts) {
    if (typeof opts.totalCues === 'number' && Number.isFinite(opts.totalCues) && opts.totalCues > 0) {
      body.totalCues = Math.floor(opts.totalCues);
    }
    if (typeof opts.isMovie === 'boolean') {
      body.isMovie = opts.isMovie;
    }
    return body;
  }

  // ---------------------------------------------------------------------------
  // Client factory
  // ---------------------------------------------------------------------------
  function createHostedClient(opts) {
    const o = opts || {};
    let storageArea = o.storage || null;
    const apiBase = String(o.apiBase || HOSTED_API_BASE).replace(/\/+$/, '');
    const fetchImpl = o.fetchImpl || ((...a) => root.fetch(...a));
    const sleepImpl = o.sleepImpl || defaultSleep;
    const randomImpl = o.randomImpl || Math.random;
    const nowImpl = o.nowImpl || Date.now;
    const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : REQUEST_TIMEOUT_MS;
    const version = o.version || extensionVersion();
    const runtimeId = o.runtimeId || null;

    let registerInflight = null;
    let usageChain = Promise.resolve();
    let authChain = Promise.resolve();

    function storage() {
      const a = storageArea || defaultStorage();
      if (!a) throw new HostedLLMError('internal-error', 'chrome.storage.local is not available');
      return a;
    }

    function serialAuth(fn) {
      const run = authChain.then(fn, fn);
      authChain = run.catch(() => {});
      return run;
    }

    function serialUsage(fn) {
      const run = usageChain.then(fn, fn);
      usageChain = run.catch(() => {});
      return run;
    }

    async function readKey(key) {
      try {
        const got = await storage().get(key);
        return got ? got[key] : undefined;
      } catch (e) {
        return undefined;
      }
    }

    async function writeKey(key, value) {
      try {
        await storage().set({ [key]: value });
      } catch (e) { /* best effort */ }
    }

    async function updateCachedQuota(quota) {
      if (!quota || typeof quota !== 'object') return;
      await serialAuth(async () => {
        const prev = (await readKey(AUTH_KEY)) || {};
        await writeKey(AUTH_KEY, Object.assign({}, prev, {
          quota: quota,
          quotaUpdatedAt: nowImpl()
        }));
      });
    }

    async function getCachedQuota() {
      const auth = await readKey(AUTH_KEY);
      if (!auth || typeof auth !== 'object' || !auth.quota) {
        return { quota: null, updatedAt: 0 };
      }
      return {
        quota: auth.quota,
        updatedAt: typeof auth.quotaUpdatedAt === 'number' ? auth.quotaUpdatedAt : 0
      };
    }

    async function recordUsage(entry) {
      const lineCount = Math.max(0, Number(entry && entry.lineCount) || 0);
      const movieId = sanitizeMovieId(entry && entry.movieId);
      const usage = (entry && entry.usage) || {};
      return serialUsage(async () => {
        const current = normalizeUsage(await readKey(USAGE_KEY));
        if (!current.firstUsedAt) current.firstUsedAt = nowImpl();
        current.totalLines += lineCount;
        current.totalRequests += 1;
        current.totalInputTokens += Math.max(0, Number(usage.inputTokens) || 0);
        current.totalOutputTokens += Math.max(0, Number(usage.outputTokens) || 0);
        current.totalCostUsd += Math.max(0, Number(usage.estimatedCostUsd) || 0);
        if (entry && entry.cached) {
          current.cachedRequests += 1;
          current.cachedLines += lineCount;
        }
        if (movieId && movieId !== 'unknown' && !current.seenMovieIds.includes(movieId)) {
          if (current.seenMovieIds.length < MAX_SEEN_MOVIES) {
            current.seenMovieIds.push(movieId);
          }
          current.totalMovies = Math.max(current.totalMovies + 1, current.seenMovieIds.length);
        }
        await writeKey(USAGE_KEY, current);
        return current;
      });
    }

    async function getUsage() {
      const u = normalizeUsage(await readKey(USAGE_KEY));
      return {
        firstUsedAt: u.firstUsedAt,
        totalLines: u.totalLines,
        totalEpisodes: Math.max(u.seenMovieIds.length, u.totalMovies),
        totalRequests: u.totalRequests,
        totalInputTokens: u.totalInputTokens,
        totalOutputTokens: u.totalOutputTokens,
        totalCostUsd: u.totalCostUsd,
        cachedRequests: u.cachedRequests,
        cachedLines: u.cachedLines
      };
    }

    async function sendRaw(method, path, body, token, signal) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timedOut = false;
      const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
      const onAbort = () => { if (controller) controller.abort(); };
      if (signal) {
        if (signal.aborted) { if (timer) clearTimeout(timer); throw cancellationError(); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const headers = { accept: 'application/json' };
      if (token) headers.authorization = 'Bearer ' + token;
      const init = {
        method: method,
        headers: headers,
        cache: 'no-store',
        credentials: 'omit'
      };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      if (controller) init.signal = controller.signal;
      try {
        const res = await fetchImpl(apiBase + path, init);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-JSON */ }
        return { status: res.status, headers: res.headers, text: text, json: json };
      } catch (e) {
        if (e instanceof HostedLLMError) throw e;
        if (signal && signal.aborted) throw cancellationError();
        if (timedOut) throw new HostedLLMError('network', '免費 AI 服務連線逾時，請稍後再試。');
        if (isAbortError(e)) throw cancellationError();
        throw new HostedLLMError('network', '連不上 MultiSub 免費 AI 服務，請檢查網路。');
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }

    function retryDelay(headers, attempt) {
      const ms = headerValue(headers, 'retry-after-ms');
      if (ms != null && String(ms).trim() !== '' && Number.isFinite(Number(ms))) {
        return Math.min(Math.max(Number(ms) / 1000, 0), MAX_RETRY_DELAY);
      }
      const ra = headerValue(headers, 'retry-after');
      if (ra != null) {
        const raw = String(ra).trim();
        if (raw !== '' && Number.isFinite(Number(raw))) {
          return Math.min(Math.max(Number(raw), 0), MAX_RETRY_DELAY);
        }
        const date = Date.parse(raw);
        if (!Number.isNaN(date)) {
          return Math.min(Math.max((date - nowImpl()) / 1000, 0), MAX_RETRY_DELAY);
        }
      }
      return Math.min(Math.pow(2, attempt) + randomImpl() * 0.25, MAX_RETRY_DELAY);
    }

    async function doRegister(deviceHash, signal) {
      const res = await sendRaw('POST', '/v1/register', {
        deviceHash: deviceHash,
        platform: 'chrome',
        version: version
      }, null, signal);
      if (res.status < 200 || res.status >= 300 || !res.json || res.json.ok !== true || !res.json.token) {
        const errCode = (res.json && res.json.error) || (res.status >= 500 ? 'provider-error' : 'auth-failed');
        const detail = (res.json && res.json.detail) || ('註冊免費 AI 裝置失敗（HTTP ' + res.status + '）');
        throw new HostedLLMError(errCode, detail, { status: res.status, quota: res.json && res.json.quota });
      }
      const now = nowImpl();
      const record = {
        deviceHash: deviceHash,
        token: String(res.json.token),
        registeredAt: now,
        quota: res.json.quota || null,
        quotaUpdatedAt: res.json.quota ? now : 0
      };
      await serialAuth(() => writeKey(AUTH_KEY, record));
      return record;
    }

    async function currentDeviceHash() {
      const signals = await readKey(SIGNALS_KEY);
      return computeDeviceHash(signals, runtimeId);
    }

    async function ensureToken(reqOpts) {
      const force = !!(reqOpts && reqOpts.forceRefresh);
      const signal = reqOpts && reqOpts.signal;
      const hash = await currentDeviceHash();
      if (!force) {
        const auth = await readKey(AUTH_KEY);
        if (auth && auth.token && auth.deviceHash === hash) {
          return auth;
        }
      }
      if (registerInflight && registerInflight.hash === hash && !force) {
        return registerInflight.promise;
      }
      const promise = doRegister(hash, signal).finally(() => {
        if (registerInflight && registerInflight.promise === promise) registerInflight = null;
      });
      registerInflight = { hash: hash, promise: promise };
      return promise;
    }

    async function clearCachedToken() {
      await serialAuth(async () => {
        const prev = (await readKey(AUTH_KEY)) || {};
        await writeKey(AUTH_KEY, Object.assign({}, prev, { token: null }));
      });
    }

    async function saveDeviceSignals(rawSignals) {
      const normalized = normalizeSignals(rawSignals);
      if (!normalized) return { ok: false, upgraded: false, quota: null };
      const prevSignals = await readKey(SIGNALS_KEY);
      // Do not downgrade from full window signals to SW-only signals.
      if (prevSignals && prevSignals.hasWindowSignals && !normalized.hasWindowSignals) {
        const cached = await getCachedQuota();
        return { ok: true, upgraded: false, quota: cached.quota };
      }
      await writeKey(SIGNALS_KEY, normalized);
      const newHash = await computeDeviceHash(normalized, runtimeId);
      const prevAuth = await readKey(AUTH_KEY);
      const changed = !prevAuth || !prevAuth.token || prevAuth.deviceHash !== newHash;
      if (changed) {
        const rec = await ensureToken({ forceRefresh: true });
        return { ok: true, upgraded: true, deviceHash: newHash, quota: rec.quota };
      }
      return { ok: true, upgraded: false, deviceHash: newHash, quota: prevAuth.quota || null };
    }

    async function authedRequest(method, path, body, reqOpts) {
      const signal = reqOpts && reqOpts.signal;
      let authRetried = false;
      let transientRetries = 0;

      for (;;) {
        const auth = await ensureToken({ forceRefresh: authRetried, signal: signal });
        const res = await sendRaw(method, path, body, auth.token, signal);
        const json = res.json;

        if (res.status >= 200 && res.status < 300) {
          if (!json || json.ok !== true) {
            throw new HostedLLMError(
              (json && json.error) || 'provider-error',
              (json && json.detail) || '免費 AI 服務回應格式不正確。',
              { status: res.status, quota: json && json.quota }
            );
          }
          if (json.quota) await updateCachedQuota(json.quota);
          return json;
        }

        const errCode = json && typeof json.error === 'string' ? json.error : '';
        const detail = (json && typeof json.detail === 'string' && json.detail) || ('HTTP ' + res.status);

        // 401 -> clear cached token once, re-register, and retry once.
        if (res.status === 401 && !authRetried) {
          authRetried = true;
          await clearCachedToken();
          continue;
        }

        // No free AI in the user's country: sent as quota-exceeded (the code
        // released versions stop at), told apart by `reason`. A code of its
        // own from here on, so the page and the popup can say what it is.
        if (json && json.reason === 'region-unsupported') {
          throw new HostedLLMError('region-unsupported', '此地區不支援免費 AI，請改用自備金鑰。', { status: res.status });
        }

        // 429 quota-exceeded -> persist updated quota and stop immediately.
        if (res.status === 429 && errCode === 'quota-exceeded') {
          if (json && json.quota) await updateCachedQuota(json.quota);
          throw new HostedLLMError('quota-exceeded', detail, { status: 429, quota: json && json.quota });
        }

        // 429 rate-limited is the server's per-minute limit (60 requests a
        // minute per device), not the daily quota. Its Retry-After is up to
        // a minute, longer than a request should block here: hand it to the
        // job runner (background.js), which pauses every request for that
        // long and then asks again.
        if (res.status === 429 && errCode !== 'quota-exceeded') {
          const ra = Number(String(headerValue(res.headers, 'retry-after') || '').trim());
          throw new HostedLLMError('rate-limited', '請求太頻繁，稍後會自動重試。', {
            status: 429, quota: json && json.quota,
            retryAfter: Number.isFinite(ra) && ra >= 0 ? ra : null
          });
        }

        // Transient 5xx -> Retry-After / exponential backoff.
        if (TRANSIENT_STATUSES.has(res.status) && transientRetries < MAX_TRANSIENT_RETRIES) {
          const delay = retryDelay(res.headers, transientRetries);
          transientRetries++;
          await sleepImpl(delay * 1000, signal);
          if (signal && signal.aborted) throw cancellationError();
          continue;
        }

        if (res.status === 401 || errCode === 'auth-failed') {
          throw new HostedLLMError('auth-failed', detail, { status: res.status });
        }
        if (res.status === 429 || errCode === 'rate-limited') {
          throw new HostedLLMError('rate-limited', detail, { status: res.status, quota: json && json.quota });
        }
        if (res.status === 400 || errCode === 'bad-request') {
          throw new HostedLLMError('bad-request', detail, { status: res.status });
        }
        throw new HostedLLMError('provider-error', detail, { status: res.status });
      }
    }

    // -------------------------------------------------------------------------
    // Public API endpoints
    // -------------------------------------------------------------------------
    async function getQuota(reqOpts) {
      const optsObj = reqOpts || {};
      if (optsObj.useCacheIfFresh) {
        const cached = await getCachedQuota();
        const maxAge = typeof optsObj.maxAgeMs === 'number' ? optsObj.maxAgeMs : QUOTA_STALE_MS;
        if (cached.quota && (nowImpl() - cached.updatedAt) < maxAge) return cached.quota;
      }
      const res = await authedRequest('GET', '/v1/quota', undefined, optsObj);
      return res.quota;
    }

    async function testEngine(targetLang, reqOpts) {
      const lang = typeof targetLang === 'string' && targetLang ? targetLang : 'zh-TW';
      const res = await authedRequest('POST', '/v1/test', { targetLang: lang }, reqOpts);
      return {
        ok: true,
        latencyMs: Number(res.latencyMs) || 0,
        sample: String(res.sample || ''),
        model: res.model || null,
        quota: res.quota || null
      };
    }

    async function translateLines(args) {
      const a = args || {};
      const allLines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
      if (!allLines.length) return { translations: [], model: null, cached: false, usage: null, quota: null };
      const movieId = requireMovieId(a.movieId);
      const targetLang = String(a.targetLang || 'zh-TW');
      const hasRef = Array.isArray(a.reference) && a.reference.length === allLines.length;
      const glossary = a.glossary && typeof a.glossary === 'object' && Object.keys(a.glossary).length ? a.glossary : null;

      const translations = [];
      let lastModel = null;
      let lastQuota = null;
      let anyCached = false;
      const totalUsage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

      for (let i = 0; i < allLines.length; i += MAX_TRANSLATE_LINES) {
        const slice = allLines.slice(i, i + MAX_TRANSLATE_LINES);
        const body = addEpisodeMeta({
          movieId: movieId,
          lines: slice,
          targetLang: targetLang,
          reference: !glossary && hasRef ? a.reference.slice(i, i + MAX_TRANSLATE_LINES).map((r) => (r == null ? null : String(r))) : null,
          glossary: glossary
        }, a);
        const res = await authedRequest('POST', '/v1/translate', body, { signal: a.signal });
        const chunkOut = Array.isArray(res.translations) ? res.translations : [];
        for (let j = 0; j < slice.length; j++) {
          translations.push(chunkOut[j] != null ? String(chunkOut[j]) : '');
        }
        if (res.model) lastModel = res.model;
        if (res.quota) lastQuota = res.quota;
        if (res.cached) anyCached = true;
        if (res.usage) {
          totalUsage.inputTokens += Number(res.usage.inputTokens) || 0;
          totalUsage.outputTokens += Number(res.usage.outputTokens) || 0;
          totalUsage.estimatedCostUsd += Number(res.usage.estimatedCostUsd) || 0;
        }
        await recordUsage({ lineCount: slice.length, movieId: movieId, usage: res.usage, cached: res.cached === true });
      }
      return {
        translations: translations,
        model: lastModel,
        cached: anyCached,
        usage: totalUsage,
        quota: lastQuota
      };
    }

    async function extractGlossary(args) {
      const a = args || {};
      const allPairs = (Array.isArray(a.pairs) ? a.pairs : [])
        .filter((p) => p && typeof p.source === 'string' && typeof p.reference === 'string')
        .map((p) => ({ source: p.source, reference: p.reference }));
      if (!allPairs.length) return { glossary: {}, model: null, cached: false, usage: null, quota: null };
      const movieId = requireMovieId(a.movieId);
      const targetLang = String(a.targetLang || 'zh-TW');

      const merged = {};
      let lastModel = null;
      let lastQuota = null;
      let anyCached = false;
      const totalUsage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

      for (let i = 0; i < allPairs.length; i += MAX_GLOSSARY_PAIRS) {
        const slice = allPairs.slice(i, i + MAX_GLOSSARY_PAIRS);
        const body = addEpisodeMeta({
          movieId: movieId,
          pairs: slice,
          targetLang: targetLang
        }, a);
        const res = await authedRequest('POST', '/v1/extract-glossary', body, { signal: a.signal });
        if (res.glossary && typeof res.glossary === 'object') {
          for (const k of Object.keys(res.glossary)) {
            if (res.glossary[k]) merged[k] = String(res.glossary[k]);
          }
        }
        if (res.model) lastModel = res.model;
        if (res.quota) lastQuota = res.quota;
        if (res.cached) anyCached = true;
        if (res.usage) {
          totalUsage.inputTokens += Number(res.usage.inputTokens) || 0;
          totalUsage.outputTokens += Number(res.usage.outputTokens) || 0;
          totalUsage.estimatedCostUsd += Number(res.usage.estimatedCostUsd) || 0;
        }
        await recordUsage({ lineCount: slice.length, movieId: movieId, usage: res.usage, cached: res.cached === true });
      }
      return {
        glossary: merged,
        model: lastModel,
        cached: anyCached,
        usage: totalUsage,
        quota: lastQuota
      };
    }

    async function annotateLines(args) {
      const a = args || {};
      const allLines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
      if (!allLines.length) return { annotations: [], model: null, cached: false, usage: null, quota: null };
      const movieId = requireMovieId(a.movieId);
      const sourceLang = a.sourceLang == null ? 'en' : String(a.sourceLang);
      const targetLang = a.targetLang == null ? 'zh-TW' : String(a.targetLang);
      const level = a.level == null ? 'B1' : String(a.level);
      const baseContext = Array.isArray(a.context)
        ? a.context.filter((c) => typeof c === 'string').slice(-MAX_ANNOTATE_CONTEXT)
        : [];
      const hasRef = Array.isArray(a.reference) && a.reference.length === allLines.length;
      const hasCandidates = Array.isArray(a.candidates) && a.candidates.length === allLines.length;

      const annotations = [];
      let lastModel = null;
      let lastQuota = null;
      let anyCached = false;
      const totalUsage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

      for (let i = 0; i < allLines.length; i += MAX_ANNOTATE_LINES) {
        const slice = allLines.slice(i, i + MAX_ANNOTATE_LINES);
        const ctx = i === 0 ? baseContext : allLines.slice(Math.max(0, i - 2), i);
        const body = addEpisodeMeta({
          movieId: movieId,
          lines: slice,
          context: ctx,
          reference: hasRef ? a.reference.slice(i, i + MAX_ANNOTATE_LINES).map((r) => (r == null ? null : String(r))) : null,
          candidates: hasCandidates ? a.candidates.slice(i, i + MAX_ANNOTATE_LINES) : null,
          sourceLang: sourceLang,
          targetLang: targetLang,
          level: level
        }, a);
        const res = await authedRequest('POST', '/v1/annotate', body, { signal: a.signal });
        const chunkOut = Array.isArray(res.annotations) ? res.annotations : [];
        for (let j = 0; j < slice.length; j++) {
          annotations.push(Array.isArray(chunkOut[j]) ? chunkOut[j] : []);
        }
        if (res.model) lastModel = res.model;
        if (res.quota) lastQuota = res.quota;
        if (res.cached) anyCached = true;
        if (res.usage) {
          totalUsage.inputTokens += Number(res.usage.inputTokens) || 0;
          totalUsage.outputTokens += Number(res.usage.outputTokens) || 0;
          totalUsage.estimatedCostUsd += Number(res.usage.estimatedCostUsd) || 0;
        }
        await recordUsage({ lineCount: slice.length, movieId: movieId, usage: res.usage, cached: res.cached === true });
      }
      return {
        annotations: annotations,
        model: lastModel,
        cached: anyCached,
        usage: totalUsage,
        quota: lastQuota
      };
    }

    async function extractVocabSegment(args) {
      const a = args || {};
      const allLines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
      if (!allLines.length) return { entries: [], model: null, cached: false, usage: null, quota: null };
      const movieId = requireMovieId(a.movieId);
      const targetLang = String(a.targetLang || 'zh-TW');

      const entries = [];
      let lastModel = null;
      let lastQuota = null;
      let anyCached = false;
      const totalUsage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };

      for (let i = 0; i < allLines.length; i += MAX_VOCAB_LINES) {
        const slice = allLines.slice(i, i + MAX_VOCAB_LINES);
        const body = addEpisodeMeta({
          movieId: movieId,
          lines: slice,
          targetLang: targetLang
        }, a);
        const res = await authedRequest('POST', '/v1/extract-vocab', body, { signal: a.signal });
        if (Array.isArray(res.entries)) {
          for (const e of res.entries) entries.push(e);
        }
        if (res.model) lastModel = res.model;
        if (res.quota) lastQuota = res.quota;
        if (res.cached) anyCached = true;
        if (res.usage) {
          totalUsage.inputTokens += Number(res.usage.inputTokens) || 0;
          totalUsage.outputTokens += Number(res.usage.outputTokens) || 0;
          totalUsage.estimatedCostUsd += Number(res.usage.estimatedCostUsd) || 0;
        }
        await recordUsage({ lineCount: slice.length, movieId: movieId, usage: res.usage, cached: res.cached === true });
      }
      return {
        entries: entries,
        model: lastModel,
        cached: anyCached,
        usage: totalUsage,
        quota: lastQuota
      };
    }

    return {
      setStorage(a) { storageArea = a || null; },
      computeDeviceHash: (signals) => computeDeviceHash(signals, runtimeId),
      saveDeviceSignals,
      ensureToken,
      getCachedQuota,
      getQuota,
      testEngine,
      translateLines,
      extractGlossary,
      annotateLines,
      extractVocabSegment,
      recordUsage,
      getUsage
    };
  }

  const defaultClient = createHostedClient();

  const MSHostedLLM = Object.freeze({
    HOSTED_API_BASE: HOSTED_API_BASE,
    SUPPORT_URL: SUPPORT_URL,
    AUTH_KEY: AUTH_KEY,
    SIGNALS_KEY: SIGNALS_KEY,
    USAGE_KEY: USAGE_KEY,
    QUOTA_STALE_MS: QUOTA_STALE_MS,
    HostedLLMError: HostedLLMError,
    sanitizeMovieId: sanitizeMovieId,
    requireMovieId: requireMovieId,
    normalizeSignals: normalizeSignals,
    fingerprintPayload: fingerprintPayload,
    computeDeviceHash: computeDeviceHash,
    defaultUsage: defaultUsage,
    createHostedClient: createHostedClient,
    setStorage: defaultClient.setStorage,
    saveDeviceSignals: defaultClient.saveDeviceSignals,
    ensureToken: defaultClient.ensureToken,
    getCachedQuota: defaultClient.getCachedQuota,
    getQuota: defaultClient.getQuota,
    testEngine: defaultClient.testEngine,
    translateLines: defaultClient.translateLines,
    extractGlossary: defaultClient.extractGlossary,
    annotateLines: defaultClient.annotateLines,
    extractVocabSegment: defaultClient.extractVocabSegment,
    recordUsage: defaultClient.recordUsage,
    getUsage: defaultClient.getUsage
  });
  root.MSHostedLLM = MSHostedLLM;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSHostedLLM;
})(typeof globalThis !== 'undefined' ? globalThis : this);
