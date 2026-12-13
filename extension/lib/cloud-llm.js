// Port of MultiSub/Shared/CloudLLM.swift using fetch(): bring-your-own-key
// cloud engines. Anthropic's Messages API and any OpenAI-compatible
// chat-completions endpoint (OpenAI, OpenRouter, Gemini's OpenAI-compatible
// endpoint, or a user-supplied base URL such as a local LM Studio / Ollama
// server).
//
// The API key lives only inside the client's closure for the duration of a
// request. It never appears in an error message: provider error text is
// scrubbed before it is surfaced, and the client object doesn't expose it.
//
// fetchImpl / sleepImpl / randomImpl / nowImpl are injectable for tests.
// Depends on MSConfig (lib/config.js) for baseURLProblem.
// globalThis.MSCloudLLM + module.exports.
(function (root) {
  'use strict';

  const Config = root.MSConfig || (typeof require === 'function' ? require('./config.js') : null);

  // ---------------------------------------------------------------------------
  // Providers (CloudProvider)
  // ---------------------------------------------------------------------------
  const PROVIDERS = Object.freeze({
    anthropic: Object.freeze({
      id: 'anthropic',
      displayName: 'Anthropic Claude',
      defaultBaseURL: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-haiku-5-5',
      recommended: Object.freeze([
        { id: 'claude-haiku-5-5', label: '最快（推薦）' },
        { id: 'claude-sonnet-5-5', label: '平衡' },
        { id: 'claude-opus-5-5', label: '最高品質' }
      ]),
      keyPlaceholder: 'sk-ant-…',
      keyURL: 'https://platform.claude.com/settings/keys',
      needsBaseURL: false,
      keyRequired: true,
      consentRecipient: 'Anthropic Claude'
    }),
    openai: Object.freeze({
      id: 'openai',
      displayName: 'OpenAI',
      defaultBaseURL: 'https://api.openai.com/v1',
      defaultModel: 'gpt-6-luna',
      recommended: Object.freeze([
        { id: 'gpt-6-luna', label: '最快（推薦）' },
        { id: 'gpt-6.1-terra', label: '平衡' },
        { id: 'gpt-6.1-sol', label: '高品質' }
      ]),
      keyPlaceholder: 'sk-…',
      keyURL: 'https://platform.openai.com/api-keys',
      needsBaseURL: false,
      keyRequired: true,
      consentRecipient: 'OpenAI'
    }),
    openrouter: Object.freeze({
      id: 'openrouter',
      displayName: 'OpenRouter',
      defaultBaseURL: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-haiku-5.5',
      recommended: Object.freeze([
        { id: 'anthropic/claude-haiku-5.5', label: '最快（推薦）' },
        { id: 'openai/gpt-6-luna', label: '便宜快速' },
        { id: 'deepseek/deepseek-v4.1-flash-1017', label: '最便宜' }
      ]),
      keyPlaceholder: 'sk-or-…',
      keyURL: 'https://openrouter.ai/settings/keys',
      needsBaseURL: false,
      keyRequired: true,
      consentRecipient: 'OpenRouter'
    }),
    gemini: Object.freeze({
      id: 'gemini',
      displayName: 'Google Gemini',
      defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      defaultModel: 'gemini-3.1-flash-lite',
      recommended: Object.freeze([
        { id: 'gemini-3.1-flash-lite', label: '最快（推薦）' },
        { id: 'gemini-3.5-flash-lite', label: '較新' }
      ]),
      keyPlaceholder: 'AIza…',
      keyURL: 'https://aistudio.google.com/apikey',
      needsBaseURL: false,
      keyRequired: true,
      consentRecipient: 'Google Gemini'
    }),
    custom: Object.freeze({
      id: 'custom',
      displayName: '自訂（OpenAI 相容）',
      defaultBaseURL: '',
      defaultModel: '',
      recommended: Object.freeze([]),
      keyPlaceholder: '選填，本機伺服器通常不需要',
      keyURL: null,
      needsBaseURL: true,
      keyRequired: false,
      consentRecipient: '你填的 API 網址'
    })
  });
  const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

  function providerInfo(id) {
    return PROVIDERS[id] || PROVIDERS.anthropic;
  }

  // ---------------------------------------------------------------------------
  // Errors (CloudLLMError)
  // ---------------------------------------------------------------------------
  const KIND_CODES = Object.freeze({
    authFailed: 'auth-failed',
    rateLimited: 'rate-limited',
    // Out of credit or over a spending cap: waiting won't help.
    quotaExhausted: 'provider-quota',
    network: 'network',
    badResponse: 'provider-error',
    provider: 'provider-error',
    refused: 'provider-error'
  });

  class CloudLLMError extends Error {
    constructor(kind, message, status) {
      super(message);
      this.name = 'CloudLLMError';
      this.kind = kind;
      this.code = KIND_CODES[kind] || 'provider-error';
      this.detail = message;
      if (status != null) this.status = status;
    }
    get isRefusal() { return this.kind === 'refused'; }
  }

  const err = (kind, message, status) => new CloudLLMError(kind, message, status);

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
  // Constants & helpers
  // ---------------------------------------------------------------------------
  const ANTHROPIC_VERSION = '2026-10-21';
  const REQUEST_TIMEOUT_MS = 60000;
  const MAX_TRANSIENT_RETRIES = 2;
  const MAX_RETRY_DELAY = 8; // seconds
  const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 529]);

  const refusalMessage = 'AI 服務拒絕處理這段字幕。';
  const noAnswerMessage = 'AI 服務沒有回傳結果（輸出長度用完了），可以換一個模型再試。';
  const BAD_FORMAT = 'AI 服務的回應格式不正確。';
  const BAD_URL = 'API 網址格式不正確，請檢查設定。';

  const blockedFinishReasons = new Set([
    'content_filter', 'refusal', 'safety', 'prohibited_content', 'blocklist', 'spii', 'recitation'
  ]);

  const keyPattern = /(sk-[A-Za-z0-9_\-*]{6,}|AIza[0-9A-Za-z_-]{10,}|Bearer\s+\S+)/g;

  /** Removes `apiKey` and anything shaped like a key from `text`. */
  function scrubText(text, apiKey) {
    let result = String(text == null ? '' : text);
    if (apiKey) result = result.split(apiKey).join('••••');
    return result.replace(keyPattern, '••••');
  }

  // HTTPURLResponse.localizedString(forStatusCode:) for the codes that matter.
  const STATUS_PHRASES = {
    400: 'bad request', 401: 'unauthorized', 402: 'payment required', 403: 'forbidden',
    404: 'not found', 405: 'method not allowed', 408: 'request timed out', 409: 'conflict',
    413: 'request too large', 415: 'unsupported media type', 422: 'unprocessable entity',
    429: 'too many requests', 500: 'internal server error', 501: 'unimplemented',
    502: 'bad gateway', 503: 'service unavailable', 504: 'gateway timed out', 529: 'server error'
  };
  function statusPhrase(status) {
    if (STATUS_PHRASES[status]) return STATUS_PHRASES[status];
    if (status >= 500) return 'server error';
    if (status >= 400) return 'client error';
    return 'HTTP ' + status;
  }

  function looksLikeCreditProblem(lower) {
    return ['credit balance', 'insufficient credit', 'insufficient_quota', 'exceeded your current quota',
      'spend limit', 'spending limit', 'billing', 'payment required', 'requires more credits']
      .some((s) => lower.includes(s));
  }

  function looksLikeAuthProblem(lower) {
    return ['api key not valid', 'invalid api key', 'invalid x-api-key', 'incorrect api key',
      'invalid authentication', 'api_key_invalid', 'unauthorized']
      .some((s) => lower.includes(s));
  }

  function classify(status, detail) {
    const lower = String(detail).toLowerCase();
    if (status === 402 || looksLikeCreditProblem(lower)) {
      return err('quotaExhausted', '額度不足：請到 AI 服務的網站儲值，或調高用量上限。（' + detail + '）', status);
    }
    if (status === 401 || status === 403 || looksLikeAuthProblem(lower)) {
      return err('authFailed', 'API Key 無效或沒有權限。（' + detail + '）', status);
    }
    switch (status) {
      case 429: return err('rateLimited', '請求太頻繁或超過用量限制，請稍後再試。（' + detail + '）', status);
      case 404: return err('provider', '找不到這個模型或網址，請檢查設定。（' + detail + '）', status);
      case 529: return err('provider', '服務暫時過載，請稍後再試。', status);
      default: return err('provider', 'AI 服務回傳錯誤（HTTP ' + status + '）：' + detail, status);
    }
  }

  function errorTextIn(json) {
    if (Array.isArray(json)) return json.length ? errorTextIn(json[0]) : null;
    if (!json || typeof json !== 'object') return null;
    const e = json.error;
    if (e && typeof e === 'object' && !Array.isArray(e)) {
      if (typeof e.message === 'string') return e.message;
      if (typeof e.type === 'string') return e.type;
    }
    if (typeof e === 'string') return e;
    if (typeof json.message === 'string') return json.message;
    if (typeof json.detail === 'string') return json.detail;
    return null;
  }

  function isNonChatModel(id) {
    const lower = id.toLowerCase();
    return ['embedding', 'embed-', 'tts', 'whisper', 'transcribe', 'dall-e', 'image', 'imagen',
      'moderation', 'realtime', 'audio', 'veo', 'aqa', 'search']
      .some((s) => lower.includes(s));
  }

  const reasoningOpenTag = /^\s*<(think|thinking)(?:\s[^>]*)?>/i;
  const orphanClosingTag = /^(?:(?!<think)[\s\S])*?<\/(?:think|thinking)>/i;

  /**
   * Removes leading <think>/<thinking> blocks (several, case-insensitive) or
   * an orphan closing tag. `unclosed` when a block never closed.
   */
  function stripReasoning(raw) {
    let rest = String(raw == null ? '' : raw);
    let stripped = false;
    let open;
    while ((open = reasoningOpenTag.exec(rest)) !== null) {
      const afterOpen = open.index + open[0].length;
      const closing = '</' + open[1] + '>';
      const close = rest.toLowerCase().indexOf(closing.toLowerCase(), afterOpen);
      if (close < 0) return { text: '', unclosed: true };
      rest = rest.slice(close + closing.length);
      stripped = true;
    }
    if (!stripped) {
      const m = orphanClosingTag.exec(rest);
      if (m) {
        rest = rest.slice(m.index + m[0].length);
        stripped = true;
      }
    }
    if (!stripped) return { text: String(raw == null ? '' : raw), unclosed: false };
    return { text: rest.replace(/^\s+/u, ''), unclosed: false };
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

  function trimModel(m) {
    return Config ? Config.trimWS(m == null ? '' : m) : String(m == null ? '' : m).trim();
  }

  // ---------------------------------------------------------------------------
  // Client (CloudLLMClient)
  // ---------------------------------------------------------------------------

  /**
   * createClient({provider, model, baseURL, apiKey, fetchImpl, sleepImpl,
   * randomImpl, nowImpl, timeoutMs})
   */
  function createClient(opts) {
    const o = opts || {};
    const provider = PROVIDERS[o.provider] ? o.provider : 'anthropic';
    const info = PROVIDERS[provider];
    const trimmedModel = trimModel(o.model);
    const model = trimmedModel || info.defaultModel;
    // Only a custom server takes a user-supplied base URL.
    let base = info.needsBaseURL ? trimModel(o.baseURL) : info.defaultBaseURL;
    while (base.endsWith('/')) base = base.slice(0, -1);
    for (const suffix of ['/chat/completions', '/models']) {
      if (base.endsWith(suffix)) base = base.slice(0, -suffix.length);
    }
    const baseURL = base;
    const trimmedKey = o.apiKey == null ? '' : trimModel(o.apiKey);
    const apiKey = trimmedKey || null;
    const fetchImpl = o.fetchImpl || ((...a) => root.fetch(...a));
    const sleepImpl = o.sleepImpl || defaultSleep;
    const randomImpl = o.randomImpl || Math.random;
    const nowImpl = o.nowImpl || Date.now;
    const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : REQUEST_TIMEOUT_MS;

    const scrub = (text) => scrubText(text, apiKey);

    function endpoint(path) {
      if (info.needsBaseURL && Config && Config.baseURLProblem(baseURL) != null) {
        throw err('network', BAD_URL);
      }
      let url;
      try { url = new URL(baseURL + '/' + path); } catch (e) { throw err('network', BAD_URL); }
      const scheme = url.protocol.replace(/:$/, '').toLowerCase();
      if ((scheme !== 'https' && scheme !== 'http') || !url.hostname) throw err('network', BAD_URL);
      return url.toString();
    }

    function headers() {
      const h = { accept: 'application/json' };
      if (provider === 'anthropic') {
        if (apiKey) h['x-api-key'] = apiKey;
        h['anthropic-version'] = ANTHROPIC_VERSION;
        // Required for calls made straight from a browser context.
        h['anthropic-dangerous-direct-browser-access'] = 'true';
      } else {
        if (apiKey) h.authorization = 'Bearer ' + apiKey;
        if (provider === 'openrouter') h['X-OpenRouter-Title'] = 'MultiSub';
      }
      return h;
    }

    function completionRequest(system, user, maxTokens, includeOptional) {
      let body;
      let url;
      if (provider === 'anthropic') {
        url = endpoint('messages');
        body = { model: model, max_tokens: maxTokens, messages: [{ role: 'user', content: user }] };
        if (system) body.system = system;
        // Never send temperature/top_p/top_k: current Claude models reject them.
        if (includeOptional) body.output_config = { effort: 'low' };
      } else {
        url = endpoint('chat/completions');
        const messages = [];
        if (system) messages.push({ role: 'system', content: system });
        messages.push({ role: 'user', content: user });
        body = { model: model, messages: messages };
        if (provider === 'openai') body.max_completion_tokens = maxTokens;
        else body.max_tokens = maxTokens;
        if (includeOptional) {
          if (provider === 'openai') body.reasoning_effort = 'none';
          else if (provider === 'openrouter') body.reasoning = { effort: 'low' };
          else if (provider === 'gemini') body.reasoning_effort = 'minimal';
        }
      }
      const h = headers();
      h['content-type'] = 'application/json';
      return { url: url, init: { method: 'POST', headers: h, body: JSON.stringify(body) } };
    }

    async function send(req, signal) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timedOut = false;
      const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
      const onAbort = () => { if (controller) controller.abort(); };
      if (signal) {
        if (signal.aborted) { if (timer) clearTimeout(timer); throw cancellationError(); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const init = Object.assign({}, req.init, { cache: 'no-store', credentials: 'omit' });
        if (controller) init.signal = controller.signal;
        const response = await fetchImpl(req.url, init);
        const text = await response.text();
        return { status: response.status, headers: response.headers, text: text };
      } catch (e) {
        if (e instanceof CloudLLMError) throw e;
        if (signal && signal.aborted) throw cancellationError();
        if (timedOut) throw err('network', '連線逾時，請檢查網路後再試。');
        if (isAbortError(e)) throw cancellationError();
        if (e && e.name === 'TypeError') throw err('network', '連不上伺服器，請確認網址與網路。');
        throw err('network', '網路錯誤：' + scrub(e && e.message ? e.message : String(e)));
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }

    function headerValue(h, name) {
      if (!h) return null;
      if (typeof h.get === 'function') return h.get(name);
      const k = Object.keys(h).find((x) => x.toLowerCase() === name);
      return k ? h[k] : null;
    }

    function retryDelay(h, attempt) {
      const ms = headerValue(h, 'retry-after-ms');
      if (ms != null && String(ms).trim() !== '' && Number.isFinite(Number(ms))) {
        return Math.min(Math.max(Number(ms) / 1000, 0), MAX_RETRY_DELAY);
      }
      const ra = headerValue(h, 'retry-after');
      if (ra != null) {
        const raw = String(ra).trim();
        if (raw !== '' && Number.isFinite(Number(raw))) return Math.min(Math.max(Number(raw), 0), MAX_RETRY_DELAY);
        const date = Date.parse(raw);
        if (!Number.isNaN(date)) return Math.min(Math.max((date - nowImpl()) / 1000, 0), MAX_RETRY_DELAY);
      }
      const b = Math.pow(2, attempt);
      return Math.min(b + randomImpl() * 0.25, MAX_RETRY_DELAY);
    }

    function errorDetail(text, status) {
      let found = null;
      let json;
      let parsed = false;
      try { json = JSON.parse(text); parsed = true; } catch (e) { /* not JSON */ }
      if (parsed) found = errorTextIn(json);
      else if (text && !text.toLowerCase().includes('<html')) found = text;
      let detail = scrub(found == null ? '' : Config ? Config.trimWS(found) : String(found).trim());
      if (!detail) detail = statusPhrase(status);
      const chars = Array.from(detail);
      if (chars.length > 200) detail = chars.slice(0, 200).join('') + '…';
      return detail;
    }

    async function perform(hasOptionalParams, build, signal) {
      let includeOptional = hasOptionalParams;
      let transientRetries = 0;
      for (;;) {
        const req = build(includeOptional);
        const res = await send(req, signal);
        const status = res.status;
        if (status >= 200 && status < 300) return res.text;

        const detail = errorDetail(res.text, status);
        const lower = detail.toLowerCase();
        if (status === 400 && includeOptional && !looksLikeAuthProblem(lower) && !looksLikeCreditProblem(lower)) {
          includeOptional = false;
          continue;
        }
        if (TRANSIENT_STATUSES.has(status) && transientRetries < MAX_TRANSIENT_RETRIES &&
            !looksLikeCreditProblem(lower)) {
          const delay = retryDelay(res.headers, transientRetries);
          transientRetries++;
          await sleepImpl(delay * 1000, signal);
          if (signal && signal.aborted) throw cancellationError();
          continue;
        }
        throw classify(status, detail);
      }
    }

    function parseCompletion(text) {
      let object;
      try { object = JSON.parse(text); } catch (e) { throw err('badResponse', BAD_FORMAT); }
      if (!object || typeof object !== 'object' || Array.isArray(object)) throw err('badResponse', BAD_FORMAT);
      let raw;
      let hitOutputLimit;
      if (provider === 'anthropic') {
        const stopReason = typeof object.stop_reason === 'string' ? object.stop_reason : null;
        if (stopReason === 'refusal') throw err('refused', refusalMessage);
        if (!Array.isArray(object.content)) throw err('badResponse', BAD_FORMAT);
        raw = object.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        hitOutputLimit = stopReason === 'max_tokens';
      } else {
        const choices = object.choices;
        const first = Array.isArray(choices) && choices.length && choices[0] && typeof choices[0] === 'object'
          ? choices[0] : null;
        if (!first) {
          if (object.error != null) {
            const code = object.error && typeof object.error === 'object' && Number.isInteger(object.error.code)
              ? object.error.code : 502;
            throw classify(code, errorDetail(text, 502));
          }
          throw err('badResponse', BAD_FORMAT);
        }
        const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason.toLowerCase() : null;
        const message = first.message && typeof first.message === 'object' ? first.message : null;
        if (finishReason && blockedFinishReasons.has(finishReason)) throw err('refused', refusalMessage);
        if (message && typeof message.refusal === 'string' && message.refusal.trim()) {
          throw err('refused', refusalMessage);
        }
        const content = message ? message.content : null;
        if (typeof content === 'string') {
          raw = content;
        } else if (Array.isArray(content)) {
          if (content.some((p) => p && p.type === 'refusal')) throw err('refused', refusalMessage);
          raw = content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('');
        } else {
          raw = '';
        }
        hitOutputLimit = finishReason === 'length';
      }
      const stripped = stripReasoning(raw);
      if (!stripped.text.trim() && (hitOutputLimit || stripped.unclosed)) {
        throw err('refused', noAnswerMessage);
      }
      return stripped.text;
    }

    /** One non-streaming completion: complete({system, user, maxTokens, signal}). */
    async function complete(args) {
      const a = args || {};
      const maxTokens = typeof a.maxTokens === 'number' ? a.maxTokens : 2048;
      const text = await perform(provider !== 'custom',
        (includeOptional) => completionRequest(a.system || '', a.user || '', maxTokens, includeOptional),
        a.signal);
      return parseCompletion(text);
    }

    /** Model ids the key can use, in the provider's own order. */
    async function listModels(args) {
      const a = args || {};
      const path = provider === 'anthropic' ? 'models?limit=1000' : 'models';
      const text = await perform(false, () => ({ url: endpoint(path), init: { method: 'GET', headers: headers() } }), a.signal);
      let object;
      try { object = JSON.parse(text); } catch (e) { object = null; }
      if (!object || typeof object !== 'object' || !Array.isArray(object.data) ||
          !object.data.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
        throw err('badResponse', 'AI 服務回傳的模型清單格式不正確。');
      }
      const seen = new Set();
      const ids = [];
      for (const entry of object.data) {
        let id = entry.id;
        if (typeof id !== 'string' || !id) continue;
        if (provider === 'gemini' && id.startsWith('models/')) id = id.slice('models/'.length);
        if (provider !== 'custom' && isNonChatModel(id)) continue;
        if (!seen.has(id)) { seen.add(id); ids.push(id); }
      }
      return ids;
    }

    const client = {
      provider: provider,
      model: model,
      baseURL: baseURL,
      get hasKey() { return !!apiKey; },
      complete: complete,
      listModels: listModels,
      parseCompletion: parseCompletion,
      scrub: scrub,
      toString() { return 'CloudLLMClient(' + provider + ', ' + model + ')'; },
      toJSON() { return { provider: provider, model: model, baseURL: baseURL }; }
    };
    return Object.freeze(client);
  }

  const MSCloudLLM = Object.freeze({
    PROVIDERS: PROVIDERS,
    PROVIDER_IDS: PROVIDER_IDS,
    ANTHROPIC_VERSION: ANTHROPIC_VERSION,
    REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS,
    refusalMessage: refusalMessage,
    noAnswerMessage: noAnswerMessage,
    providerInfo: providerInfo,
    CloudLLMError: CloudLLMError,
    createClient: createClient,
    stripReasoning: stripReasoning,
    scrub: scrubText,
    classify: classify,
    isNonChatModel: isNonChatModel,
    isAbortError: isAbortError,
    looksLikeAuthProblem: looksLikeAuthProblem,
    looksLikeCreditProblem: looksLikeCreditProblem
  });
  root.MSCloudLLM = MSCloudLLM;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSCloudLLM;
})(typeof globalThis !== 'undefined' ? globalThis : this);
