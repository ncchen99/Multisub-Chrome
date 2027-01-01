// Port of MultiSub/Shared/Translator.swift for Chrome: runs every AI task
// (translation, glossary, annotation, vocabulary) on the user's cloud
// provider or custom OpenAI-compatible endpoint. Chrome has no local model,
// so "auto" and "cloud" both resolve to the cloud engine or to
// engine-not-ready.
//
// Every task takes an optional `client` (a pre-resolved MSCloudLLM client);
// without one it resolves the engine fresh from chrome.storage.local, like
// the Swift version re-reads config.json per request. `config` / `secrets`
// / `fetchImpl` / `sleepImpl` can be passed instead for tests.
//
// Depends on MSLang, MSConfig, MSLexicon, MSPrompts, MSCloudLLM.
// globalThis.MSTranslator + module.exports.
(function (root) {
  'use strict';

  const req = (name, file) => root[name] || (typeof require === 'function' ? require(file) : null);
  const Lang = req('MSLang', './language-names.js');
  const Config = req('MSConfig', './config.js');
  const Lexicon = req('MSLexicon', './lexicon.js');
  const Prompts = req('MSPrompts', './prompts.js');
  const CloudLLM = req('MSCloudLLM', './cloud-llm.js');
  const HostedLLM = req('MSHostedLLM', './hosted-llm.js');

  class TranslatorError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'TranslatorError';
      this.code = code;
      this.detail = message;
    }
  }
  const engineNotReady = () => new TranslatorError('engine-not-ready', '還沒設定 AI 引擎：請到 MultiSub 設定頁設定 AI 引擎與 API Key。');
  const consentRequired = () => new TranslatorError('consent-required', '使用免費內建 AI 前，請先到 MultiSub 設定頁同意資料使用說明。');

  const isRefusal = (e) => !!e && e.isRefusal === true;

  // ---------------------------------------------------------------------------
  // Engine selection
  // ---------------------------------------------------------------------------

  /** A client for the saved cloud settings, or null when they can't run yet. */
  function cloudClient(settings, secrets, opts) {
    const s = Config.normalizeCloud(settings);
    const provider = s.provider;
    const key = secrets && typeof secrets[provider] === 'string' ? secrets[provider] : null;
    if (provider === 'custom') {
      if (!Config.trimWS(s.baseURL) || !Config.trimWS(s.model)) return null;
    } else if (!key) {
      return null;
    }
    const o = opts || {};
    return CloudLLM.createClient({
      provider: provider, model: s.model, baseURL: s.baseURL, apiKey: key,
      fetchImpl: o.fetchImpl, sleepImpl: o.sleepImpl, randomImpl: o.randomImpl, timeoutMs: o.timeoutMs
    });
  }

  function isHostedEngine(eng) {
    return !!(eng && eng.isHosted === true && eng.hosted);
  }

  /**
   * The client to use, or throws engine-not-ready.
   * - 'hosted' (default) or 'auto' without configured BYOK -> built-in free hosted AI.
   * - 'auto' with configured+consented BYOK or 'cloud'/'ollama'/'local' -> BYOK client.
   */
  function resolveEngine(config, secrets, opts) {
    const c = Config.normalizeConfig(config);
    const resolved = Config.resolvedEngine(c, secrets || {});
    if (resolved.kind === 'hosted') {
      const hosted = (opts && opts.hostedClient) || HostedLLM;
      if (!hosted) throw engineNotReady();
      // H-3: no subtitle leaves the browser for the hosted service without consent.
      if (!Config.hasHostedConsent(c)) throw consentRequired();
      return {
        kind: 'hosted',
        isHosted: true,
        label: resolved.label,
        ready: true,
        hosted: hosted
      };
    }
    if (!Config.hasCloudConsent(c, c.cloud)) throw engineNotReady();
    const client = cloudClient(c.cloud, secrets || {}, opts);
    if (!client) throw engineNotReady();
    return client;
  }

  /** Snapshot for `ping-native`, the popup and the options page. Never holds a key. */
  function engineStatus(config, secrets) {
    const c = Config.normalizeConfig(config);
    const status = Config.resolvedEngine(c, secrets || {});
    if (status.kind === 'cloud' && CloudLLM) {
      status.providerName = CloudLLM.providerInfo(status.provider).displayName;
      if (status.ready) status.label = [status.providerName, status.model].filter(Boolean).join(' · ');
    }
    return status;
  }

  async function loadEngineInputs(opts) {
    const o = opts || {};
    const config = o.config || await Config.loadConfig();
    const secrets = o.secrets || await Config.loadSecrets();
    return { config: config, secrets: secrets };
  }

  /** Resolves the engine once for a multi-call request. */
  async function prepareEngine(opts) {
    const o = opts || {};
    if (o.client) return o.client;
    const inputs = await loadEngineInputs(o);
    return resolveEngine(inputs.config, inputs.secrets, o);
  }

  async function currentEngineStatus(opts) {
    const inputs = await loadEngineInputs(opts);
    return engineStatus(inputs.config, inputs.secrets);
  }

  function generate(client, system, prompt, maxTokens, signal) {
    return client.complete({ system: system, user: prompt, maxTokens: maxTokens || 2048, signal: signal });
  }

  // ---------------------------------------------------------------------------
  // Translation
  // ---------------------------------------------------------------------------

  /**
   * translate({lines, targetLang, reference, glossary, client?, signal?})
   * -> string[] (a refused line comes back as "").
   */
  async function translate(args) {
    const a = args || {};
    const lines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
    if (!lines.length) return [];
    const client = await prepareEngine(a);
    if (isHostedEngine(client)) {
      const glossary = a.glossary && typeof a.glossary === 'object' && Object.keys(a.glossary).length ? a.glossary : null;
      const reference = !glossary && Array.isArray(a.reference) && a.reference.length === lines.length
        ? a.reference.map((r) => (r == null ? null : String(r)))
        : null;
      const res = await client.hosted.translateLines({
        movieId: a.movieId,
        totalCues: a.totalCues,
        isMovie: a.isMovie,
        lines: lines,
        targetLang: a.targetLang || 'zh-TW',
        reference: reference,
        glossary: glossary,
        signal: a.signal
      });
      return Array.isArray(res && res.translations) ? res.translations : lines.map(() => '');
    }
    const language = Lang.name(a.targetLang);
    const system = Prompts.systemPrompt(language);
    const glossaryBlock = Prompts.glossaryBlock(a.glossary, language);
    const ref = glossaryBlock == null && Array.isArray(a.reference) && a.reference.length === lines.length
      ? a.reference.map((r) => (r == null ? null : String(r)))
      : lines.map(() => null);

    async function single(i) {
      try {
        const out = await generate(client, system,
          Prompts.singlePrompt(lines[i], language, ref[i], glossaryBlock), 2048, a.signal);
        return Prompts.cleanLine(out);
      } catch (e) {
        if (isRefusal(e)) return '';
        throw e;
      }
    }

    if (lines.length === 1) return [await single(0)];

    let batchOut = null;
    try {
      batchOut = await generate(client, system,
        Prompts.batchPrompt(lines, language, ref, glossaryBlock), 2048, a.signal);
    } catch (e) {
      if (!isRefusal(e)) throw e;
      batchOut = null;
    }
    if (batchOut != null) {
      const parsed = Prompts.parseNumbered(batchOut, lines.length);
      if (parsed) return parsed;
    }
    const results = [];
    for (let i = 0; i < lines.length; i++) results.push(await single(i));
    return results;
  }

  const testSentence = "I can't believe you did that behind my back.";

  /**
   * testEngine(client) or testEngine({client?, config?, secrets?, signal?})
   * -> {latencyMs, sample}. Only the fixed test sentence is sent.
   */
  async function testEngine(arg) {
    const start = Date.now();
    const opts = arg && (typeof arg.complete === 'function' || isHostedEngine(arg)) ? { client: arg } : (arg || {});
    const client = await prepareEngine(opts);
    if (isHostedEngine(client)) {
      const res = await client.hosted.testEngine(opts.targetLang || 'zh-TW', { signal: opts.signal });
      return {
        latencyMs: res.latencyMs || Math.round(Date.now() - start),
        sample: res.sample,
        model: res.model || null,
        quota: res.quota || null
      };
    }
    const language = Lang.name('zh-TW');
    const out = await generate(client, Prompts.systemPrompt(language),
      Prompts.singlePrompt(testSentence, language, null, null), 2048, opts.signal);
    const sample = Prompts.cleanLine(out);
    if (!sample) {
      throw new CloudLLM.CloudLLMError('badResponse', '測試句沒有拿到譯文，可以換一個模型再試。');
    }
    return { latencyMs: Math.round(Date.now() - start), sample: sample };
  }

  // ---------------------------------------------------------------------------
  // Glossary
  // ---------------------------------------------------------------------------

  /** extractGlossary({pairs: [{source, reference}], targetLang, client?}) -> {term: translation} */
  async function extractGlossary(args) {
    const a = args || {};
    const pairs = (Array.isArray(a.pairs) ? a.pairs : [])
      .filter((p) => p && typeof p.source === 'string' && typeof p.reference === 'string');
    if (!pairs.length) return {};
    const client = await prepareEngine(a);
    if (isHostedEngine(client)) {
      const res = await client.hosted.extractGlossary({
        movieId: a.movieId,
        totalCues: a.totalCues,
        isMovie: a.isMovie,
        pairs: pairs,
        targetLang: a.targetLang || 'zh-TW',
        signal: a.signal
      });
      return (res && res.glossary && typeof res.glossary === 'object') ? res.glossary : {};
    }
    const language = Lang.name(a.targetLang);
    try {
      const out = await generate(client, Prompts.glossarySystemPrompt(language),
        Prompts.glossaryExtractionPrompt(pairs, language), 2048, a.signal);
      return Prompts.parseGlossaryJSON(out);
    } catch (e) {
      if (isRefusal(e)) return {};
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Annotation
  // ---------------------------------------------------------------------------

  async function ensureLexicon() {
    try { await Lexicon.ensureLoaded(); } catch (e) { /* empty lists, like a missing bundle resource */ }
  }

  /**
   * annotate({lines, context, reference, sourceLang, targetLang, level, client?})
   * -> [[{term, gloss}]] (one array per line).
   */
  async function annotate(args) {
    const a = args || {};
    const lines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
    if (!lines.length) return [];
    const client = await prepareEngine(a);
    const sourceLang = a.sourceLang == null ? 'en' : String(a.sourceLang);
    const targetLang = a.targetLang == null ? 'zh-TW' : String(a.targetLang);
    const level = a.level == null ? 'B1' : String(a.level);
    const reference = Array.isArray(a.reference) ? a.reference.map((r) => (typeof r === 'string' ? r : null)) : [];
    const context = Array.isArray(a.context) ? a.context.filter((c) => typeof c === 'string') : [];

    const ref = reference.length === lines.length ? reference : lines.map(() => null);
    let candidates = null;
    if (Lang.isEnglish(sourceLang)) {
      await ensureLexicon();
      candidates = lines.map((l) => Lexicon.candidates(l, level));
    }
    // English source: drop glosses for single words the word list puts below
    // the learner's level (models over-annotate easy words like "leave").
    const keepUseful = (anns) => (candidates != null ? Lexicon.dropKnownPicks(anns, level) : anns);
    if (isHostedEngine(client)) {
      const res = await client.hosted.annotateLines({
        movieId: a.movieId,
        totalCues: a.totalCues,
        isMovie: a.isMovie,
        lines: lines,
        context: context,
        reference: ref,
        candidates: candidates,
        sourceLang: sourceLang,
        targetLang: targetLang,
        level: level,
        signal: a.signal
      });
      const rawAnns = Array.isArray(res && res.annotations) ? res.annotations : lines.map(() => []);
      return keepUseful(Prompts.validateAnnotations(rawAnns, lines, targetLang));
    }
    let sourceLanguage;
    // trimmingCharacters(in: .whitespaces): spaces and tabs only.
    if (!sourceLang.replace(/^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu, '')) {
      sourceLanguage = "the show's language";
    } else {
      const fullName = Lang.name(sourceLang);
      sourceLanguage = fullName !== sourceLang ? fullName : Lang.name(Lang.primarySubtag(sourceLang));
    }
    const targetLanguage = Lang.name(targetLang);
    const system = Prompts.annotateSystemPrompt({
      sourceLanguage: sourceLanguage, targetLanguage: targetLanguage, targetLang: targetLang,
      level: level, hasCandidates: candidates != null
    });
    const prompt = Prompts.annotatePrompt({
      lines: lines, context: context, reference: ref, candidates: candidates, targetLanguage: targetLanguage
    });

    const none = lines.map(() => []);
    try {
      const first = await generate(client, system, prompt, 2048, a.signal);
      let parsed = Prompts.parseAnnotations(first, lines.length);
      if (parsed == null) {
        const retry = await generate(client, system, prompt + Prompts.annotateRetrySuffix, 2048, a.signal);
        parsed = Prompts.parseAnnotations(retry, lines.length);
      }
      if (parsed == null) return none;
      return keepUseful(Prompts.validateAnnotations(parsed, lines, targetLang));
    } catch (e) {
      if (isRefusal(e)) return none;
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Vocabulary extraction
  // ---------------------------------------------------------------------------
  const vocabSegmentSize = 40;

  function vocabSegmentCount(lineCount) {
    return Math.floor((lineCount + vocabSegmentSize - 1) / vocabSegmentSize);
  }

  async function extractVocabSegment(client, lines, language, signal) {
    const system = Prompts.vocabSystemPrompt(language);
    const prompt = Prompts.vocabExtractionPrompt(lines);
    const out = await generate(client, system, prompt, 2048, signal);
    const parsed = Prompts.parseVocabJSON(out);
    if (parsed) return parsed;
    const retryOut = await generate(client, system, prompt + Prompts.vocabRetrySuffix, 2048, signal);
    return Prompts.parseVocabJSON(retryOut) || [];
  }

  const WORD = '[\\p{L}\\p{M}\\p{N}_]';
  const WORD_RE = /^[\p{L}\p{M}\p{N}_]$/u;

  // `\b<lemma>\w*\b`, case-insensitive, with Unicode word characters.
  function firstCueIndex(lemma, lines) {
    if (!lemma) return -1;
    const chars = Array.from(lemma);
    const esc = lemma.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const startB = WORD_RE.test(chars[0]) ? '(?<!' + WORD + ')' : '(?<=' + WORD + ')';
    const endB = WORD_RE.test(chars[chars.length - 1])
      ? WORD + '*(?!' + WORD + ')'
      : '(?:' + WORD + '+(?!' + WORD + ')|(?=' + WORD + '))';
    let re;
    try { re = new RegExp(startB + esc + endB, 'iu'); } catch (e) { return -1; }
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) return i;
    return -1;
  }

  /**
   * extractVocabulary({lines, targetLang, progress(done, total), client?, signal?})
   * -> [{word, lemma, pos, cefr, definitionEn, translation, example,
   *      exampleTranslation, cueIndex}]
   */
  async function extractVocabulary(args) {
    const a = args || {};
    const lines = Array.isArray(a.lines) ? a.lines.map((l) => (l == null ? '' : String(l))) : [];
    if (!lines.length) return [];
    const client = await prepareEngine(a);
    await ensureLexicon();
    const progress = typeof a.progress === 'function' ? a.progress : null;
    const language = Lang.name(a.targetLang);
    const segments = [];
    for (let i = 0; i < lines.length; i += vocabSegmentSize) segments.push(lines.slice(i, i + vocabSegmentSize));
    if (progress) await progress(0, segments.length);

    const seen = new Map();
    let lastError = null;
    for (let index = 0; index < segments.length; index++) {
      if (a.signal && a.signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'cancelled' });
      let entries;
      try {
        if (isHostedEngine(client)) {
          const res = await client.hosted.extractVocabSegment({
            movieId: a.movieId,
            totalCues: a.totalCues || lines.length,
            isMovie: a.isMovie,
            lines: segments[index],
            targetLang: a.targetLang || 'zh-TW',
            signal: a.signal
          });
          entries = Array.isArray(res && res.entries)
            ? res.entries.filter((e) => e && typeof e.word === 'string' && typeof e.lemma === 'string' && e.lemma.trim())
            : [];
        } else {
          entries = await extractVocabSegment(client, segments[index], language, a.signal);
        }
      } catch (e) {
        if (CloudLLM.isAbortError(e)) throw e;
        // A rejected key, an exhausted daily quota or an unsupported region fails every segment the same way: stop now.
        if (e && (e.kind === 'authFailed' || e.code === 'auth-failed' || e.code === 'quota-exceeded' || e.code === 'region-unsupported')) throw e;
        lastError = e;
        entries = [];
      }
      for (const entry of entries) {
        const lemma = entry.lemma.toLowerCase();
        if (!lemma || Lexicon.isStopword(lemma)) continue;
        if (!seen.has(lemma)) seen.set(lemma, entry);
      }
      if (progress) await progress(index + 1, segments.length);
    }
    if (!seen.size && lastError) throw lastError;

    return Array.from(seen.values()).map((entry) => {
      const listed = Lexicon.cefrLookup(entry.lemma.toLowerCase());
      return {
        word: entry.word, lemma: entry.lemma, pos: entry.pos,
        cefr: listed != null ? listed : entry.cefr,
        definitionEn: entry.definitionEn, translation: entry.translation,
        example: entry.example, exampleTranslation: entry.exampleTranslation,
        cueIndex: firstCueIndex(entry.lemma, lines)
      };
    });
  }

  const MSTranslator = Object.freeze({
    TranslatorError: TranslatorError,
    testSentence: testSentence,
    vocabSegmentSize: vocabSegmentSize,
    cloudClient: cloudClient,
    resolveEngine: resolveEngine,
    engineStatus: engineStatus,
    currentEngineStatus: currentEngineStatus,
    prepareEngine: prepareEngine,
    translate: translate,
    testEngine: testEngine,
    extractGlossary: extractGlossary,
    annotate: annotate,
    extractVocabulary: extractVocabulary,
    vocabSegmentCount: vocabSegmentCount,
    firstCueIndex: firstCueIndex
  });
  root.MSTranslator = MSTranslator;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSTranslator;
})(typeof globalThis !== 'undefined' ? globalThis : this);
