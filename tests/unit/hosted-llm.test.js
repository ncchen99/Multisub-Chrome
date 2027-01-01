'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const HostedLLM = require('../../extension/lib/hosted-llm.js');
const { createMemoryStorage, fakeResponse, scriptedFetch, noSleep } = require('./helpers.js');

const SAMPLE_QUOTA = {
  scope: 'device',
  day: '2026-12-12',
  limit: 6,
  used: 1,
  remaining: 5,
  episodeCost: 1,
  movieCost: 2,
  episodesLeft: 5,
  moviesLeft: 2,
  resetAt: '2026-12-13T00:00:00Z',
  limitedBy: 'device'
};

const EXHAUSTED_QUOTA = Object.assign({}, SAMPLE_QUOTA, {
  used: 6,
  remaining: 0,
  episodesLeft: 0,
  moviesLeft: 0
});

const WIN_SIGNALS = {
  hasWindowSignals: true,
  screenWidth: 1920,
  screenHeight: 1080,
  colorDepth: 24,
  devicePixelRatio: 2,
  hardwareConcurrency: 8,
  deviceMemory: 16,
  platform: 'MacIntel',
  language: 'zh-TW',
  timezone: 'Asia/Taipei',
  webglVendor: 'Apple Inc.',
  webglRenderer: 'Apple M2',
  extId: 'testextensionid123456'
};

function registerOk(token, quota) {
  return fakeResponse(200, {
    ok: true,
    token: token || 'tok_initial_123',
    quota: quota || SAMPLE_QUOTA
  });
}

function makeClient(opts) {
  const o = opts || {};
  const storage = o.storage || createMemoryStorage(o.initial);
  const client = HostedLLM.createHostedClient({
    storage,
    fetchImpl: o.fetchImpl || scriptedFetch(),
    sleepImpl: o.sleepImpl || noSleep,
    randomImpl: () => 0,
    nowImpl: o.nowImpl || (() => 1700000000000),
    version: '1.1.0',
    runtimeId: o.runtimeId || 'testextensionid123456'
  });
  return { client, storage };
}

// ---------------------------------------------------------------------------
// Constants & sanitization
// ---------------------------------------------------------------------------
test('constants and sanitizeMovieId', () => {
  assert.equal(HostedLLM.HOSTED_API_BASE, 'https://multisub-api.ncchen99.workers.dev');
  assert.equal(HostedLLM.SUPPORT_URL, 'https://buymeacoffee.com/ncchen');
  assert.equal(HostedLLM.sanitizeMovieId('81234567'), '81234567');
  assert.equal(HostedLLM.sanitizeMovieId('ep/1?foo=bar'), 'ep_1_foo_bar');
  assert.equal(HostedLLM.sanitizeMovieId(''), '');
  assert.equal(HostedLLM.sanitizeMovieId(null), '');
  // C-1: placeholders are never sent; the server refuses them.
  for (const p of ['unknown', 'fallback', 'UNKNOWN', 'undefined', '___']) assert.equal(HostedLLM.sanitizeMovieId(p), '');
  assert.throws(() => HostedLLM.requireMovieId('unknown'), (e) => e.code === 'bad-request');
  assert.equal(HostedLLM.requireMovieId('81234567'), '81234567');
  assert.equal(HostedLLM.sanitizeMovieId('a'.repeat(100)).length, 64);
  assert.match(HostedLLM.sanitizeMovieId('ep/1?foo=bar'), /^[A-Za-z0-9_-]{1,64}$/);
});

// ---------------------------------------------------------------------------
// Device fingerprint determinism
// ---------------------------------------------------------------------------
test('computeDeviceHash: deterministic 64 lowercase hex, no random UUID, sensitive to hardware changes', async () => {
  const h1 = await HostedLLM.computeDeviceHash(WIN_SIGNALS);
  const h2 = await HostedLLM.computeDeviceHash(Object.assign({}, WIN_SIGNALS));
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1, h2, 'same signals always yield identical hash');

  // Fresh client with empty storage produces the exact same hash
  const { client: cA } = makeClient();
  const { client: cB } = makeClient();
  assert.equal(await cA.computeDeviceHash(WIN_SIGNALS), await cB.computeDeviceHash(WIN_SIGNALS));

  // Changing hardware/WebGL signal produces a different hash
  const diffGpu = await HostedLLM.computeDeviceHash(Object.assign({}, WIN_SIGNALS, { webglRenderer: 'NVIDIA RTX 4090' }));
  assert.notEqual(h1, diffGpu);

  const diffScreen = await HostedLLM.computeDeviceHash(Object.assign({}, WIN_SIGNALS, { screenWidth: 2560 }));
  assert.notEqual(h1, diffScreen);

  // SW fallback mode also produces a valid deterministic 64-hex hash distinct from win mode
  const sw1 = await HostedLLM.computeDeviceHash(null, 'ext123');
  const sw2 = await HostedLLM.computeDeviceHash(null, 'ext123');
  assert.match(sw1, /^[0-9a-f]{64}$/);
  assert.equal(sw1, sw2);
  assert.notEqual(sw1, h1);
});

test('saveDeviceSignals: upgrades from SW fallback to window signals and refuses downgrade', async () => {
  const f = scriptedFetch(
    registerOk('tok_sw', SAMPLE_QUOTA),
    registerOk('tok_win', SAMPLE_QUOTA)
  );
  const { client, storage } = makeClient({ fetchImpl: f });

  // Initial token uses SW fallback
  const a1 = await client.ensureToken();
  assert.equal(a1.token, 'tok_sw');
  assert.equal(f.calls.length, 1);

  // Upgrading to full window signals changes deviceHash and re-registers
  const up = await client.saveDeviceSignals(WIN_SIGNALS);
  assert.equal(up.ok, true);
  assert.equal(up.upgraded, true);
  assert.match(up.deviceHash, /^[0-9a-f]{64}$/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].body.deviceHash, up.deviceHash);
  assert.notEqual(f.calls[1].body.deviceHash, f.calls[0].body.deviceHash);

  // Sending identical window signals does not re-register
  const same = await client.saveDeviceSignals(WIN_SIGNALS);
  assert.equal(same.ok, true);
  assert.equal(same.upgraded, false);
  assert.equal(f.calls.length, 2);

  // Attempting to downgrade to SW-only signals is ignored
  const down = await client.saveDeviceSignals({ hasWindowSignals: false, language: 'en-US' });
  assert.equal(down.ok, true);
  assert.equal(down.upgraded, false);
  assert.equal(storage.data.get('hostedDeviceSignals').hasWindowSignals, true);
  assert.equal(f.calls.length, 2);
});

// ---------------------------------------------------------------------------
// Register, token caching, concurrency dedup, 401 auto-re-register
// ---------------------------------------------------------------------------
test('ensureToken: registers once, caches token, deduplicates concurrent calls', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = scriptedFetch(async () => {
    await gate;
    return registerOk('tok_dedup', SAMPLE_QUOTA);
  });
  const { client, storage } = makeClient({ fetchImpl: f, initial: { hostedDeviceSignals: WIN_SIGNALS } });

  const p1 = client.ensureToken();
  const p2 = client.ensureToken();
  const p3 = client.ensureToken();
  release();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(f.calls.length, 1, 'only one /v1/register request in flight');
  assert.equal(r1.token, 'tok_dedup');
  assert.equal(r2.token, 'tok_dedup');
  assert.equal(r3.token, 'tok_dedup');
  assert.equal(f.calls[0].url, 'https://multisub-api.ncchen99.workers.dev/v1/register');
  assert.equal(f.calls[0].body.platform, 'chrome');
  assert.equal(f.calls[0].body.version, '1.1.0');
  assert.match(f.calls[0].body.deviceHash, /^[0-9a-f]{64}$/);

  // Subsequent call reads from cache without network
  const r4 = await client.ensureToken();
  assert.equal(r4.token, 'tok_dedup');
  assert.equal(f.calls.length, 1);
  assert.equal(storage.data.get('hostedAuth').token, 'tok_dedup');
});

test('authedRequest: HTTP 401 clears cached token, re-registers once, and retries', async () => {
  const f = scriptedFetch(
    registerOk('tok_old'),
    fakeResponse(401, { ok: false, error: 'auth-failed', detail: 'expired token' }),
    registerOk('tok_fresh'),
    fakeResponse(200, { ok: true, latencyMs: 42, sample: '你好', model: 'gpt-mini', quota: SAMPLE_QUOTA })
  );
  const { client, storage } = makeClient({ fetchImpl: f, initial: { hostedDeviceSignals: WIN_SIGNALS } });

  const res = await client.testEngine('zh-TW');
  assert.equal(res.ok, true);
  assert.equal(res.sample, '你好');
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[1].init.headers.authorization, 'Bearer tok_old');
  assert.equal(f.calls[2].url, 'https://multisub-api.ncchen99.workers.dev/v1/register');
  assert.equal(f.calls[3].init.headers.authorization, 'Bearer tok_fresh');
  assert.equal(storage.data.get('hostedAuth').token, 'tok_fresh');
});

test('authedRequest: second consecutive 401 throws auth-failed without looping', async () => {
  const f = scriptedFetch(
    registerOk('tok_1'),
    fakeResponse(401, { ok: false, error: 'auth-failed', detail: 'bad 1' }),
    registerOk('tok_2'),
    fakeResponse(401, { ok: false, error: 'auth-failed', detail: 'bad 2' })
  );
  const { client } = makeClient({ fetchImpl: f });
  await assert.rejects(
    client.testEngine('zh-TW'),
    (e) => e instanceof HostedLLM.HostedLLMError && e.code === 'auth-failed' && e.status === 401
  );
  assert.equal(f.calls.length, 4);
});

// ---------------------------------------------------------------------------
// Endpoints: quota, test, translate, glossary, annotate, vocab
// ---------------------------------------------------------------------------
test('getQuota: fetches live and supports useCacheIfFresh with maxAgeMs', async () => {
  let now = 100000;
  const freshQuota = Object.assign({}, SAMPLE_QUOTA, { remaining: 4, used: 2 });
  const f = scriptedFetch(
    registerOk('tok_q', SAMPLE_QUOTA),
    fakeResponse(200, { ok: true, quota: freshQuota })
  );
  const { client } = makeClient({ fetchImpl: f, nowImpl: () => now });

  // Register caches SAMPLE_QUOTA at t=100000
  await client.ensureToken();
  const cached = await client.getQuota({ useCacheIfFresh: true, maxAgeMs: 60000 });
  assert.equal(cached.remaining, 5);
  assert.equal(f.calls.length, 1, 'fresh cache avoided network');

  // Advance clock past maxAgeMs -> fetches /v1/quota
  now += 70000;
  const live = await client.getQuota({ useCacheIfFresh: true, maxAgeMs: 60000 });
  assert.equal(live.remaining, 4);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, 'https://multisub-api.ncchen99.workers.dev/v1/quota');
  assert.equal(f.calls[1].init.method, 'GET');
});

test('translateLines: sends payload, batches >30 lines, suppresses reference when glossary present', async () => {
  const lines = Array.from({ length: 35 }, (_, i) => 'Line ' + (i + 1));
  const refs = Array.from({ length: 35 }, (_, i) => '參考 ' + (i + 1));
  const f = scriptedFetch(
    registerOk('tok_tr'),
    fakeResponse(200, {
      ok: true,
      translations: lines.slice(0, 30).map((_, i) => '譯' + (i + 1)),
      model: 'hosted-fast',
      cached: false,
      usage: { inputTokens: 300, outputTokens: 150, estimatedCostUsd: 0.0005 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      translations: lines.slice(30).map((_, i) => '譯' + (i + 31)),
      model: 'hosted-fast',
      cached: true,
      usage: { inputTokens: 50, outputTokens: 25, estimatedCostUsd: 0.0001 },
      quota: SAMPLE_QUOTA
    })
  );
  const { client } = makeClient({ fetchImpl: f });

  const out = await client.translateLines({
    movieId: 'movie/81234',
    totalCues: 420,
    isMovie: false,
    lines,
    targetLang: 'zh-TW',
    reference: refs
  });
  assert.equal(out.translations.length, 35);
  assert.equal(out.translations[0], '譯1');
  assert.equal(out.translations[34], '譯35');
  assert.equal(out.cached, true);
  assert.equal(out.model, 'hosted-fast');
  assert.equal(out.usage.inputTokens, 350);
  assert.equal(out.usage.outputTokens, 175);
  assert.ok(Math.abs(out.usage.estimatedCostUsd - 0.0006) < 1e-9);

  assert.equal(f.calls.length, 3, '1 register + 2 translate chunks');
  assert.equal(f.calls[1].body.movieId, 'movie_81234');
  assert.equal(f.calls[1].body.totalCues, 420);
  assert.equal(f.calls[1].body.isMovie, false);
  assert.equal(f.calls[1].body.lines.length, 30);
  assert.equal(f.calls[1].body.reference.length, 30);
  assert.equal(f.calls[2].body.lines.length, 5);

  // Glossary suppresses reference
  f.push(fakeResponse(200, {
    ok: true,
    translations: ['麥克'],
    model: 'hosted-fast',
    cached: false,
    usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.00001 },
    quota: SAMPLE_QUOTA
  }));
  await client.translateLines({
    movieId: '81234',
    lines: ['Mike'],
    targetLang: 'zh-TW',
    reference: ['麥可'],
    glossary: { Mike: '麥克' }
  });
  assert.equal(f.calls[3].body.reference, null);
  assert.deepEqual(f.calls[3].body.glossary, { Mike: '麥克' });

  // Empty lines short-circuits with zero network calls
  const empty = await client.translateLines({ movieId: '81234', lines: [] });
  assert.deepEqual(empty.translations, []);
  assert.equal(f.calls.length, 4);
});

test('extractGlossary: batches >45 pairs and merges glossary entries', async () => {
  const pairs = Array.from({ length: 50 }, (_, i) => ({ source: 'Src ' + i, reference: 'Ref ' + i }));
  const f = scriptedFetch(
    registerOk('tok_gl'),
    fakeResponse(200, {
      ok: true,
      glossary: { Hopper: '霍普' },
      model: 'hosted-fast',
      cached: false,
      usage: { inputTokens: 200, outputTokens: 40, estimatedCostUsd: 0.0002 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      glossary: { Eleven: '伊萊雯' },
      model: 'hosted-fast',
      cached: false,
      usage: { inputTokens: 50, outputTokens: 20, estimatedCostUsd: 0.00005 },
      quota: SAMPLE_QUOTA
    })
  );
  const { client } = makeClient({ fetchImpl: f });
  const res = await client.extractGlossary({ movieId: 'st01', totalCues: 500, pairs, targetLang: 'zh-TW' });
  assert.deepEqual(res.glossary, { Hopper: '霍普', Eleven: '伊萊雯' });
  assert.equal(f.calls[1].body.pairs.length, 45);
  assert.equal(f.calls[2].body.pairs.length, 5);
  assert.equal(f.calls[1].url, 'https://multisub-api.ncchen99.workers.dev/v1/extract-glossary');
});

test('annotateLines: sends context, candidates, reference, sourceLang, level and handles >30 lines', async () => {
  const lines = Array.from({ length: 32 }, (_, i) => 'Sentence ' + i);
  const candidates = lines.map((_, i) => (i === 0 ? ['reluctant'] : []));
  const f = scriptedFetch(
    registerOk('tok_an'),
    fakeResponse(200, {
      ok: true,
      annotations: Array.from({ length: 30 }, (_, i) => (i === 0 ? [{ term: 'reluctant', gloss: '不情願' }] : [])),
      model: 'hosted-fast',
      cached: false,
      usage: { inputTokens: 400, outputTokens: 100, estimatedCostUsd: 0.0004 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      annotations: [[], [{ term: 'audit', gloss: '稽核' }]],
      model: 'hosted-fast',
      cached: false,
      usage: { inputTokens: 40, outputTokens: 20, estimatedCostUsd: 0.00005 },
      quota: SAMPLE_QUOTA
    })
  );
  const { client } = makeClient({ fetchImpl: f });
  const res = await client.annotateLines({
    movieId: 'ep_an',
    totalCues: 300,
    lines,
    context: ['Prior 1', 'Prior 2'],
    candidates,
    sourceLang: 'en',
    targetLang: 'zh-TW',
    level: 'B2'
  });
  assert.equal(res.annotations.length, 32);
  assert.deepEqual(res.annotations[0], [{ term: 'reluctant', gloss: '不情願' }]);
  assert.deepEqual(res.annotations[31], [{ term: 'audit', gloss: '稽核' }]);
  assert.equal(f.calls[1].body.lines.length, 30);
  assert.deepEqual(f.calls[1].body.context, ['Prior 1', 'Prior 2']);
  assert.equal(f.calls[1].body.level, 'B2');
  assert.equal(f.calls[1].body.sourceLang, 'en');
  assert.deepEqual(f.calls[1].body.candidates[0], ['reluctant']);
  assert.deepEqual(f.calls[2].body.context, ['Sentence 28', 'Sentence 29']);
});

test('extractVocabSegment: batches >45 lines and collects entries', async () => {
  const lines = Array.from({ length: 50 }, (_, i) => 'Vocab line ' + i);
  const entry1 = { word: 'reluctant', lemma: 'reluctant', pos: 'adj', cefr: 'B2', definitionEn: 'unwilling', translation: '不情願的', example: 'Ex 1', exampleTranslation: '例1' };
  const entry2 = { word: 'meticulous', lemma: 'meticulous', pos: 'adj', cefr: 'C2', definitionEn: 'careful', translation: '一絲不苟的', example: 'Ex 2', exampleTranslation: '例2' };
  const f = scriptedFetch(
    registerOk('tok_vc'),
    fakeResponse(200, { ok: true, entries: [entry1], model: 'hosted-fast', cached: false, usage: { inputTokens: 150, outputTokens: 60, estimatedCostUsd: 0.0002 }, quota: SAMPLE_QUOTA }),
    fakeResponse(200, { ok: true, entries: [entry2], model: 'hosted-fast', cached: false, usage: { inputTokens: 30, outputTokens: 20, estimatedCostUsd: 0.00005 }, quota: SAMPLE_QUOTA })
  );
  const { client } = makeClient({ fetchImpl: f });
  const res = await client.extractVocabSegment({ movieId: 'ep_vc', totalCues: 50, lines, targetLang: 'zh-TW' });
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].lemma, 'reluctant');
  assert.equal(res.entries[1].lemma, 'meticulous');
  assert.equal(f.calls[1].body.lines.length, 45);
  assert.equal(f.calls[2].body.lines.length, 5);
  assert.equal(f.calls[1].url, 'https://multisub-api.ncchen99.workers.dev/v1/extract-vocab');
});

// ---------------------------------------------------------------------------
// 429 quota-exceeded & transient retries
// ---------------------------------------------------------------------------
test('429 quota-exceeded: throws quota-exceeded immediately, updates cached quota, no retry', async () => {
  const f = scriptedFetch(
    registerOk('tok_lim', SAMPLE_QUOTA),
    fakeResponse(429, {
      ok: false,
      error: 'quota-exceeded',
      detail: 'Daily limit reached',
      quota: EXHAUSTED_QUOTA
    })
  );
  const { client } = makeClient({ fetchImpl: f });

  await assert.rejects(
    client.translateLines({ movieId: 'ep99', lines: ['Hello'], targetLang: 'zh-TW' }),
    (e) => e instanceof HostedLLM.HostedLLMError &&
      e.code === 'quota-exceeded' &&
      e.status === 429 &&
      e.quota && e.quota.remaining === 0
  );
  assert.equal(f.calls.length, 2, 'no transient retry for quota-exceeded');
  const cached = await client.getCachedQuota();
  assert.equal(cached.quota.remaining, 0);
  assert.equal(cached.quota.used, 6);
});

test('429 quota-exceeded with reason region-unsupported: a code of its own, no retry, cached quota untouched', async () => {
  const f = scriptedFetch(
    registerOk('tok_region', SAMPLE_QUOTA),
    fakeResponse(429, { ok: false, error: 'quota-exceeded', detail: '此地區不支援免費 AI，請改用自備金鑰（自己的 API Key）。', reason: 'region-unsupported' })
  );
  const { client } = makeClient({ fetchImpl: f });
  await assert.rejects(client.translateLines({ movieId: 'ep99', lines: ['Hello'], targetLang: 'zh-TW' }),
    (e) => e.code === 'region-unsupported' && e.detail === '此地區不支援免費 AI，請改用自備金鑰。' && !e.quota);
  assert.equal(f.calls.length, 2, 'asked once');
  assert.equal((await client.getCachedQuota()).quota.remaining, SAMPLE_QUOTA.remaining);
});

test('502 retries with backoff; 429 rate-limited is handed to the job runner with its Retry-After', async () => {
  const sleeps = [];
  const f = scriptedFetch(
    registerOk('tok_retry'),
    fakeResponse(502, { ok: false, error: 'provider-error', detail: 'upstream hiccup' }),
    fakeResponse(200, { ok: true, translations: ['你好'], model: 'hosted-fast', cached: false, usage: { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.00001 }, quota: SAMPLE_QUOTA })
  );
  const { client } = makeClient({ fetchImpl: f, sleepImpl: async (ms) => { sleeps.push(ms); } });
  const res = await client.translateLines({ movieId: 'ep1', lines: ['Hello'], targetLang: 'zh-TW' });
  assert.deepEqual(res.translations, ['你好']);
  assert.equal(sleeps.length, 1);

  // The per-minute limit: no blocking sleep in here (Retry-After can be a
  // minute), the error carries it, and it never reads as the daily quota.
  const sleeps2 = [];
  const f2 = scriptedFetch(
    registerOk('tok_rl'),
    fakeResponse(429, { ok: false, error: 'rate-limited', detail: 'too many requests, slow down', quota: Object.assign({}, SAMPLE_QUOTA, { remaining: 4 }) }, { 'retry-after': '57' })
  );
  const { client: c2 } = makeClient({ fetchImpl: f2, sleepImpl: async (ms) => { sleeps2.push(ms); } });
  await assert.rejects(c2.translateLines({ movieId: 'ep1', lines: ['Hello'], targetLang: 'zh-TW' }),
    (e) => e.code === 'rate-limited' && e.retryAfter === 57 && /自動重試/.test(e.detail));
  assert.deepEqual(sleeps2, []);

  // quota-exceeded stays the daily quota.
  const f3 = scriptedFetch(
    registerOk('tok_q'),
    fakeResponse(429, { ok: false, error: 'quota-exceeded', detail: 'daily limit reached', quota: Object.assign({}, SAMPLE_QUOTA, { remaining: 0 }) }, { 'retry-after': '3600' })
  );
  const { client: c3 } = makeClient({ fetchImpl: f3 });
  await assert.rejects(c3.translateLines({ movieId: 'ep1', lines: ['Hello'], targetLang: 'zh-TW' }), (e) => e.code === 'quota-exceeded');
});

test('network failure maps to network error code; abort maps to AbortError', async () => {
  const f = scriptedFetch(new TypeError('Failed to fetch'));
  const { client } = makeClient({ fetchImpl: f });
  await assert.rejects(
    client.testEngine('zh-TW'),
    (e) => e instanceof HostedLLM.HostedLLMError && e.code === 'network'
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    client.testEngine('zh-TW', { signal: ac.signal }),
    (e) => e.name === 'AbortError' || e.code === 'cancelled'
  );
});

// ---------------------------------------------------------------------------
// Cumulative hostedUsage accounting
// ---------------------------------------------------------------------------
test('hostedUsage accumulates totalLines, tokens, costUsd, deduplicates seenMovieIds, ignores unknown', async () => {
  let now = 1700001000000;
  const f = scriptedFetch(
    registerOk('tok_u'),
    fakeResponse(200, {
      ok: true,
      translations: ['一', '二'],
      model: 'm',
      cached: false,
      usage: { inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0.00025 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      annotations: [[], [], []],
      model: 'm',
      cached: false,
      usage: { inputTokens: 200, outputTokens: 80, estimatedCostUsd: 0.00045 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      glossary: { A: '甲' },
      model: 'm',
      cached: false,
      usage: { inputTokens: 60, outputTokens: 20, estimatedCostUsd: 0.0001 },
      quota: SAMPLE_QUOTA
    }),
    fakeResponse(200, {
      ok: true,
      entries: [],
      model: 'm',
      cached: false,
      usage: { inputTokens: 40, outputTokens: 10, estimatedCostUsd: 0.00005 },
      quota: SAMPLE_QUOTA
    })
  );
  const { client, storage } = makeClient({ fetchImpl: f, nowImpl: () => now });

  // Initially zero
  const initial = await client.getUsage();
  assert.equal(initial.firstUsedAt, 0);
  assert.equal(initial.totalLines, 0);
  assert.equal(initial.totalEpisodes, 0);
  assert.equal(initial.totalCostUsd, 0);

  // Episode 1 translate (2 lines)
  await client.translateLines({ movieId: 'ep_001', lines: ['One', 'Two'], targetLang: 'zh-TW' });
  now += 5000;
  // Same episode annotate (3 lines) -> should NOT increment totalEpisodes
  await client.annotateLines({ movieId: 'ep_001', lines: ['A', 'B', 'C'], sourceLang: 'en', targetLang: 'zh-TW', level: 'B1' });
  // Episode 2 glossary (2 pairs) -> increments totalEpisodes to 2
  await client.extractGlossary({ movieId: 'ep_002', pairs: [{ source: 'A', reference: '甲' }, { source: 'B', reference: '乙' }], targetLang: 'zh-TW' });
  // Unknown movieId vocab (4 lines) -> should NOT increment totalEpisodes
  await client.extractVocabSegment({ movieId: 'ep_002', lines: ['w1', 'w2', 'w3', 'w4'], targetLang: 'zh-TW' });
  // C-1: no usable movieId -> refused locally, nothing sent, nothing counted.
  await assert.rejects(client.extractVocabSegment({ movieId: '', lines: ['w'], targetLang: 'zh-TW' }), (e) => e.code === 'bad-request');
  await assert.rejects(client.translateLines({ movieId: 'unknown', lines: ['w'], targetLang: 'zh-TW' }), (e) => e.code === 'bad-request');

  const usage = await client.getUsage();
  assert.equal(usage.firstUsedAt, 1700001000000);
  assert.equal(usage.totalLines, 2 + 3 + 2 + 4);
  assert.equal(usage.totalEpisodes, 2);
  assert.equal(usage.totalRequests, 4);
  assert.equal(usage.totalInputTokens, 400);
  assert.equal(usage.totalOutputTokens, 160);
  assert.ok(Math.abs(usage.totalCostUsd - 0.00085) < 1e-9);

  // New client reading the same storage sees identical persisted usage
  const { client: client2 } = makeClient({ storage });
  const persisted = await client2.getUsage();
  assert.deepEqual(persisted, usage);
});

test('hostedUsage counts shared-cache hits apart: they cost nothing, fresh calls add their cost', async () => {
  const f = scriptedFetch(
    registerOk('tok_c'),
    fakeResponse(200, { ok: true, translations: ['一', '二'], model: 'm', cached: true, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, quota: SAMPLE_QUOTA }),
    fakeResponse(200, { ok: true, translations: ['三'], model: 'm', cached: false, usage: { inputTokens: 328, outputTokens: 36, estimatedCostUsd: 0.000047 }, quota: SAMPLE_QUOTA })
  );
  const { client } = makeClient({ fetchImpl: f });
  await client.translateLines({ movieId: 'ep_c1', lines: ['One', 'Two'], targetLang: 'zh-TW' });
  let u = await client.getUsage();
  assert.equal(u.totalCostUsd, 0);
  assert.equal(u.cachedRequests, 1);
  assert.equal(u.cachedLines, 2);
  await client.translateLines({ movieId: 'ep_c1', lines: ['Three'], targetLang: 'zh-TW' });
  u = await client.getUsage();
  assert.equal(u.totalRequests, 2);
  assert.equal(u.cachedRequests, 1);
  assert.equal(u.totalInputTokens, 328);
  assert.ok(Math.abs(u.totalCostUsd - 0.000047) < 1e-12);
});
