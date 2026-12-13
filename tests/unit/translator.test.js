'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../../extension/lib/translator.js');
const LLM = require('../../extension/lib/cloud-llm.js');
const Config = require('../../extension/lib/config.js');
const { scriptedFetch, anthropicReply } = require('./helpers.js');

const KEY = 'sk-ant-api03-TRANSLATORTESTKEY';

/** A client stand-in that returns scripted outputs and records every call. */
function fakeClient(...outputs) {
  const calls = [];
  return {
    calls,
    complete: async (args) => {
      calls.push(args);
      if (!outputs.length) throw new Error('fakeClient: unexpected call #' + calls.length);
      const next = outputs.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(args) : next;
    }
  };
}
const refusal = () => new LLM.CloudLLMError('refused', LLM.refusalMessage);

function cloudConfig(provider, baseURL, model) {
  const c = Config.defaultConfig();
  c.engine = 'cloud';
  c.cloud = { provider: provider || 'anthropic', model: model || '', baseURL: baseURL || '' };
  return c;
}

function consentedConfig(provider, baseURL, model) {
  const c = cloudConfig(provider, baseURL, model);
  Config.recordCloudConsent(c, c.cloud.provider, c.cloud.baseURL, 1);
  return c;
}

function fakeHostedClient(overrides) {
  const calls = [];
  return Object.assign({
    calls,
    async testEngine(targetLang) {
      calls.push({ method: 'testEngine', targetLang });
      return { ok: true, latencyMs: 15, sample: '測試譯文', model: 'hosted-fast', quota: { limit: 6, used: 0, remaining: 6 } };
    },
    async translateLines(args) {
      calls.push({ method: 'translateLines', args });
      return { translations: args.lines.map((l) => '譯:' + l), model: 'hosted-fast', cached: false, usage: null, quota: null };
    },
    async extractGlossary(args) {
      calls.push({ method: 'extractGlossary', args });
      return { glossary: { Hopper: '霍普' }, model: 'hosted-fast', cached: false, usage: null, quota: null };
    },
    async annotateLines(args) {
      calls.push({ method: 'annotateLines', args });
      return { annotations: args.lines.map(() => []), model: 'hosted-fast', cached: false, usage: null, quota: null };
    },
    async extractVocabSegment(args) {
      calls.push({ method: 'extractVocabSegment', args });
      return { entries: [], model: 'hosted-fast', cached: false, usage: null, quota: null };
    }
  }, overrides || {});
}

// ---------------------------------------------------------------------------
// Engine resolution & consent gating
// ---------------------------------------------------------------------------
const consentedDefault = () => Config.recordHostedConsent(Config.defaultConfig(), 1);

test('H-3: hosted without consent -> consent-required, the hosted client is never used', async () => {
  const hosted = fakeHostedClient();
  assert.throws(() => T.resolveEngine(Config.defaultConfig(), {}, { hostedClient: hosted }), (e) => e.code === 'consent-required');
  assert.throws(() => T.resolveEngine({ engine: 'auto' }, {}, { hostedClient: hosted }), (e) => e.code === 'consent-required');
  assert.equal(hosted.calls.length, 0);
});

test('resolveEngine: default config resolves to built-in free hosted AI', () => {
  const hosted = fakeHostedClient();
  const eng = T.resolveEngine(consentedDefault(), {}, { hostedClient: hosted });
  assert.equal(eng.kind, 'hosted');
  assert.equal(eng.isHosted, true);
  assert.equal(eng.ready, true);
  assert.equal(eng.hosted, hosted);
});

test('resolveEngine: explicit cloud engine without consent -> engine-not-ready even with a key', () => {
  const c = cloudConfig('anthropic');
  assert.throws(() => T.resolveEngine(c, { anthropic: KEY }), (e) => e.code === 'engine-not-ready' && /AI 引擎/.test(e.message));
});

test('resolveEngine: consent without key -> engine-not-ready; consent + key -> client', () => {
  const c = consentedConfig('anthropic');
  assert.throws(() => T.resolveEngine(c, {}), (e) => e.code === 'engine-not-ready');
  const client = T.resolveEngine(c, { anthropic: KEY });
  assert.equal(client.provider, 'anthropic');
  assert.equal(client.model, 'claude-haiku-5-5');
});

test('resolveEngine: consent for one provider does not cover another', () => {
  const c = consentedConfig('anthropic');
  c.cloud.provider = 'openai';
  assert.throws(() => T.resolveEngine(c, { openai: 'sk-openai-key-123', anthropic: KEY }), (e) => e.code === 'engine-not-ready');
});

test('custom endpoint: needs baseURL + model + consent for that exact address; key optional', () => {
  const c = consentedConfig('custom', 'http://localhost:11434/v1', 'qwen2.5:14b');
  const client = T.resolveEngine(c, {});
  assert.equal(client.baseURL, 'http://localhost:11434/v1');
  const moved = consentedConfig('custom', 'http://localhost:11434/v1', 'qwen2.5:14b');
  moved.cloud.baseURL = 'http://localhost:1234/v1';
  assert.throws(() => T.resolveEngine(moved, {}), (e) => e.code === 'engine-not-ready');
  const noModel = consentedConfig('custom', 'http://localhost:11434/v1', '');
  assert.throws(() => T.resolveEngine(noModel, {}), (e) => e.code === 'engine-not-ready');
});

test('translate without consent on cloud engine never calls the network', async () => {
  const f = scriptedFetch();
  await assert.rejects(
    T.translate({ lines: ['Hello'], targetLang: 'zh-TW', config: cloudConfig('anthropic'), secrets: { anthropic: KEY }, fetchImpl: f }),
    (e) => e.code === 'engine-not-ready');
  assert.equal(f.calls.length, 0);
});

test('translate with consent goes through the injected fetch to Anthropic', async () => {
  const f = scriptedFetch(anthropicReply('你好。'));
  const out = await T.translate({ lines: ['Hello.'], targetLang: 'zh-TW', config: consentedConfig('anthropic'), secrets: { anthropic: KEY }, fetchImpl: f });
  assert.deepEqual(out, ['你好。']);
  assert.equal(f.calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(f.calls[0].init.headers['x-api-key'], KEY);
});

test('hosted engine path: translate, testEngine, extractGlossary, annotate (with CEFR candidates), extractVocabulary', async () => {
  const hosted = fakeHostedClient({
    async annotateLines(args) {
      hosted.calls.push({ method: 'annotateLines', args });
      return { annotations: [[{ term: 'reluctant', gloss: '不情願' }, { term: 'not-in-line', gloss: '無' }]] };
    },
    async extractVocabSegment(args) {
      hosted.calls.push({ method: 'extractVocabSegment', args });
      return { entries: [vocabEntry('reluctantly', 'reluctant', 'C1')] };
    }
  });
  const eng = T.resolveEngine(consentedDefault(), {}, { hostedClient: hosted });

  const tr = await T.translate({ client: eng, movieId: '81234', totalCues: 200, lines: ['Hi'], targetLang: 'zh-TW' });
  assert.deepEqual(tr, ['譯:Hi']);
  assert.equal(hosted.calls[0].args.movieId, '81234');
  assert.equal(hosted.calls[0].args.totalCues, 200);

  const tst = await T.testEngine(eng);
  assert.equal(tst.sample, '測試譯文');
  assert.equal(tst.quota.remaining, 6);

  const gl = await T.extractGlossary({ client: eng, movieId: '81234', pairs: [{ source: 'Hopper', reference: '霍普' }], targetLang: 'zh-TW' });
  assert.deepEqual(gl, { Hopper: '霍普' });

  const ann = await T.annotate({ client: eng, movieId: '81234', lines: ['She was reluctant.'], sourceLang: 'en', targetLang: 'zh-TW', level: 'B1' });
  assert.deepEqual(ann, [[{ term: 'reluctant', gloss: '不情願' }]]);
  const annCall = hosted.calls.find((c) => c.method === 'annotateLines');
  assert.ok(Array.isArray(annCall.args.candidates) && annCall.args.candidates[0].includes('reluctant'));

  const voc = await T.extractVocabulary({ client: eng, movieId: '81234', lines: ['She answered reluctantly.'], targetLang: 'zh-TW' });
  assert.equal(voc.length, 1);
  assert.equal(voc[0].cefr, 'B2', 'word list overrides hosted model CEFR too');
});

test('engineStatus: shape, readiness, never includes a key', () => {
  const hostedDefault = T.engineStatus(consentedDefault(), {});
  assert.equal(hostedDefault.kind, 'hosted');
  assert.equal(hostedDefault.active, 'hosted');
  assert.equal(hostedDefault.ready, true);
  assert.equal(T.engineStatus(Config.defaultConfig(), {}).ready, false);

  const notReady = T.engineStatus(cloudConfig('anthropic'), { anthropic: KEY });
  assert.equal(notReady.active, undefined);
  assert.equal(notReady.hasKey, true);
  assert.equal(notReady.hasConsent, false);
  const ready = T.engineStatus(consentedConfig('anthropic'), { anthropic: KEY });
  assert.equal(ready.active, 'cloud');
  assert.equal(ready.provider, 'anthropic');
  assert.equal(ready.providerName, 'Anthropic Claude');
  assert.equal(ready.model, 'claude-haiku-5-5');
  assert.ok(!JSON.stringify(ready).includes(KEY));
  const custom = T.engineStatus(consentedConfig('custom', 'http://localhost:1234/v1', 'm'), {});
  assert.equal(custom.active, 'cloud');
  assert.equal(custom.baseURL, 'http://localhost:1234/v1');
});

// ---------------------------------------------------------------------------
// translate
// ---------------------------------------------------------------------------
test('translate: one batch request, parsed numbered output, references in prompt', async () => {
  const client = fakeClient('1. 歡迎回來。\n2. 一切都靠它 / 了。\n3. 別碰。');
  const out = await T.translate({ client, lines: ['Welcome back.', 'Everything\ndepends on it.', "Don't touch."], targetLang: 'zh-TW', reference: ['歡迎回到實驗室。', null, '什麼都別碰。'] });
  assert.deepEqual(out, ['歡迎回來。', '一切都靠它\n了。', '別碰。']);
  assert.equal(client.calls.length, 1);
  const { system, user, maxTokens } = client.calls[0];
  assert.match(system, /into Traditional Chinese \(Taiwan\)/);
  assert.match(user, /Translate the following 3 subtitle lines/);
  assert.match(user, /1\. Welcome back\.\n   \[Official\] 歡迎回到實驗室。/);
  assert.match(user, /2\. Everything \/ depends on it\./);
  assert.equal(maxTokens, 2048);
});

test('translate: a glossary replaces line references', async () => {
  const client = fakeClient('1. 麥克\n2. 嗨');
  await T.translate({ client, lines: ['Mike', 'Hi'], targetLang: 'zh-TW', reference: ['麥克', '嗨'], glossary: { Mike: '麥克' } });
  assert.match(client.calls[0].user, /^Established .* translations/);
  assert.match(client.calls[0].user, /Mike → 麥克/);
  assert.doesNotMatch(client.calls[0].user, /\[Official\]/);
});

test('translate: reference with the wrong length is ignored', async () => {
  const client = fakeClient('1. a\n2. b');
  await T.translate({ client, lines: ['A', 'B'], targetLang: 'ja', reference: ['only one'] });
  assert.doesNotMatch(client.calls[0].user, /Official/);
  assert.match(client.calls[0].system, /into Japanese/);
});

test('translate: batch refused -> line-by-line fallback; a refused single line becomes ""', async () => {
  const client = fakeClient(refusal(), '你好', refusal(), '再見');
  const out = await T.translate({ client, lines: ['Hello', 'Kill him', 'Bye'], targetLang: 'zh-TW' });
  assert.deepEqual(out, ['你好', '', '再見']);
  assert.equal(client.calls.length, 4);
  assert.match(client.calls[1].user, /^Translate this subtitle line into .*:\n\nHello$/);
});

test('translate: unparseable batch output -> line-by-line fallback', async () => {
  const client = fakeClient('1. only one line', ' 甲 \n', '乙');
  assert.deepEqual(await T.translate({ client, lines: ['A', 'B'], targetLang: 'zh-TW' }), ['甲', '乙']);
});

test('translate: a single line uses the single prompt; non-refusal errors propagate', async () => {
  const one = fakeClient('嗨');
  assert.deepEqual(await T.translate({ client: one, lines: ['Hi'], targetLang: 'zh-TW', reference: ['哈囉'] }), ['嗨']);
  assert.match(one.calls[0].user, /\[Official\].*哈囉$/);
  const auth = fakeClient(new LLM.CloudLLMError('authFailed', 'bad key', 401));
  await assert.rejects(T.translate({ client: auth, lines: ['a', 'b'], targetLang: 'zh-TW' }), (e) => e.code === 'auth-failed');
  assert.deepEqual(await T.translate({ lines: [], targetLang: 'zh-TW' }), [], 'no lines: no engine needed');
});

// ---------------------------------------------------------------------------
// testEngine
// ---------------------------------------------------------------------------
test('testEngine sends only the fixed test sentence into zh-TW and reports latency', async () => {
  const client = fakeClient('  我不敢相信你竟然在背後這樣對我。\n');
  const res = await T.testEngine(client);
  assert.equal(res.sample, '我不敢相信你竟然在背後這樣對我。');
  assert.equal(typeof res.latencyMs, 'number');
  assert.ok(res.latencyMs >= 0);
  assert.equal(client.calls.length, 1);
  assert.ok(client.calls[0].user.endsWith("\n\nI can't believe you did that behind my back."));
  assert.equal(T.testSentence, "I can't believe you did that behind my back.");
  assert.match(client.calls[0].system, /Traditional Chinese \(Taiwan\)/);
});

test('testEngine: empty sample is an error; config form respects consent', async () => {
  await assert.rejects(T.testEngine(fakeClient('   ')), (e) => e.code === 'provider-error' && /測試句沒有拿到譯文/.test(e.message));
  await assert.rejects(T.testEngine({ config: cloudConfig('anthropic'), secrets: { anthropic: KEY } }), (e) => e.code === 'engine-not-ready');
  const f = scriptedFetch(anthropicReply('好'));
  const res = await T.testEngine({ config: consentedConfig('anthropic'), secrets: { anthropic: KEY }, fetchImpl: f });
  assert.equal(res.sample, '好');
});

// ---------------------------------------------------------------------------
// extractGlossary
// ---------------------------------------------------------------------------
test('extractGlossary: builds the prompt from valid pairs and parses JSON', async () => {
  const client = fakeClient('```json\n[{"term":"Hopper","translation":"霍普"}]\n```');
  const g = await T.extractGlossary({ client, targetLang: 'zh-TW', pairs: [{ source: 'Hi Hopper.', reference: '嗨，霍普。' }, { source: 'x' }, null] });
  assert.deepEqual(g, { Hopper: '霍普' });
  assert.match(client.calls[0].system, /glossary of proper nouns/);
  assert.match(client.calls[0].user, /1\. Hi Hopper\.\n   official: 嗨，霍普。$/);
});

test('extractGlossary: refusal -> {}, no pairs -> {} without a request, other errors propagate', async () => {
  assert.deepEqual(await T.extractGlossary({ client: fakeClient(refusal()), pairs: [{ source: 'a', reference: 'b' }], targetLang: 'zh-TW' }), {});
  assert.deepEqual(await T.extractGlossary({ pairs: [], targetLang: 'zh-TW' }), {});
  await assert.rejects(T.extractGlossary({ client: fakeClient(new LLM.CloudLLMError('network', 'down')), pairs: [{ source: 'a', reference: 'b' }], targetLang: 'zh-TW' }), (e) => e.code === 'network');
});

// ---------------------------------------------------------------------------
// annotate
// ---------------------------------------------------------------------------
const ANN_LINES = ['She was reluctant to sign the meticulous audit.', 'We need to figure out what happened.'];

test('annotate: retries malformed JSON once with the retry suffix, then validates', async () => {
  const client = fakeClient('Sorry, here are my thoughts!', JSON.stringify([
    { i: 1, term: 'reluctant', gloss: '不情願' },
    { i: 1, term: 'meticulous', gloss: '一絲不苟' },
    { i: 1, term: 'audit', gloss: '稽核' }, // third pick on the line: dropped
    { i: 2, term: 'figure out', gloss: '弄清楚' },
    { i: 2, term: 'not in line', gloss: '無' },
    { i: 3, term: 'x', gloss: 'y' }
  ]));
  const out = await T.annotate({ client, lines: ANN_LINES, sourceLang: 'en', targetLang: 'zh-TW', level: 'B1', context: ['Earlier.'], reference: ['她不情願簽。', null] });
  assert.deepEqual(out, [
    [{ term: 'reluctant', gloss: '不情願' }, { term: 'meticulous', gloss: '一絲不苟' }],
    [{ term: 'figure out', gloss: '弄清楚' }]
  ]);
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[1].user.endsWith(require('../../extension/lib/prompts.js').annotateRetrySuffix));
  const first = client.calls[0];
  assert.match(first.system, /^You help a B1 learner of English/);
  assert.match(first.user, /Earlier lines \(context only, do not annotate\):\n- Earlier\./);
  assert.match(first.user, /Official: 她不情願簽。/);
  assert.match(first.user, /Candidates: reluctant, meticulous, audit\n2\. .*\n   Candidates: —$/,'English sources get word-list candidates');
});

test('annotate: two malformed replies -> empty picks; refusal -> empty picks', async () => {
  assert.deepEqual(await T.annotate({ client: fakeClient('nope', 'still nope'), lines: ANN_LINES, targetLang: 'zh-TW' }), [[], []]);
  assert.deepEqual(await T.annotate({ client: fakeClient(refusal()), lines: ANN_LINES, targetLang: 'zh-TW' }), [[], []]);
  await assert.rejects(T.annotate({ client: fakeClient(new LLM.CloudLLMError('rateLimited', 'slow', 429)), lines: ANN_LINES, targetLang: 'zh-TW' }), (e) => e.code === 'rate-limited');
});

test('annotate: English source drops glosses for words below the learner level; other sources keep them', async () => {
  const reply = JSON.stringify([
    { i: 1, term: 'need', gloss: '需要' },
    { i: 1, term: 'figure out', gloss: '弄清楚' },
    { i: 2, term: 'reluctant', gloss: '不情願' }
  ]);
  const lines = ['We need to figure out what happened.', 'She was reluctant to sign the meticulous audit.'];
  const en = await T.annotate({ client: fakeClient(reply), lines, sourceLang: 'en', targetLang: 'zh-TW', level: 'B1' });
  assert.deepEqual(en, [[{ term: 'figure out', gloss: '弄清楚' }], [{ term: 'reluctant', gloss: '不情願' }]]);
  const c1 = await T.annotate({ client: fakeClient(reply), lines, sourceLang: 'en', targetLang: 'zh-TW', level: 'C1' });
  assert.deepEqual(c1, [[{ term: 'figure out', gloss: '弄清楚' }], []], 'reluctant (B2) is known to a C1 learner');
  const fr = await T.annotate({ client: fakeClient(reply), lines, sourceLang: 'fr', targetLang: 'zh-TW', level: 'B1' });
  assert.equal(fr[0].length, 2, 'no English word list for French: picks kept');
});

test('annotate: non-English source has no candidates and a named source language', async () => {
  const client = fakeClient('[]');
  await T.annotate({ client, lines: ['Bonjour'], sourceLang: 'fr-CA', targetLang: 'en', level: 'A2' });
  assert.match(client.calls[0].system, /^You help an A2 learner of French watch/);
  assert.doesNotMatch(client.calls[0].user, /Candidates/);
  assert.match(client.calls[0].system, /at most 3 words/);
  const unknown = fakeClient('[]');
  await T.annotate({ client: unknown, lines: ['x'], sourceLang: ' ', targetLang: 'zh-TW' });
  assert.match(unknown.calls[0].system, /learner of the show's language/);
  const enUS = fakeClient('[]');
  await T.annotate({ client: enUS, lines: ['x'], sourceLang: 'en-US', targetLang: 'zh-TW' });
  assert.match(enUS.calls[0].system, /learner of English/);
});

// ---------------------------------------------------------------------------
// extractVocabulary
// ---------------------------------------------------------------------------
function vocabEntry(word, lemma, cefr) {
  return { word, lemma, pos: 'adjective', cefr, definitionEn: 'def of ' + lemma, translation: '譯' + lemma, example: 'An example with ' + word + '.', exampleTranslation: '例句' };
}

test('extractVocabulary: multi-segment, dedup by lemma, stopword filter, CEFR override, retry, cueIndex', async () => {
  const lines = [];
  for (let i = 0; i < 85; i++) lines.push('Filler line number ' + i + '.');
  lines[3] = 'He answered reluctantly.';
  lines[50] = 'An ominous silence.';
  lines[81] = 'So meticulous!';
  const client = fakeClient(
    JSON.stringify([vocabEntry('reluctantly', 'Reluctant', 'C1'), vocabEntry('the', 'the', 'A1')]),
    JSON.stringify([vocabEntry('Reluctant', 'reluctant', 'C2'), vocabEntry('ominous', 'ominous', 'c1')]),
    'Oops not JSON',
    '```json\n' + JSON.stringify([vocabEntry('meticulous', 'meticulous', 'B1'), vocabEntry('zyzzyva', 'zyzzyva', 'C2')]) + '\n```'
  );
  const progress = [];
  const words = await T.extractVocabulary({ client, lines, targetLang: 'zh-TW', progress: (d, t) => { progress.push([d, t]); } });
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
  assert.equal(client.calls.length, 4, '3 segments + 1 retry');
  assert.match(client.calls[0].user, /^Subtitle lines from this segment/);
  assert.match(client.calls[0].user, /\n40\. Filler line number 39\.$/);
  assert.match(client.calls[2].user, /\n1\. Filler line number 80\./);
  assert.ok(client.calls[3].user.endsWith(require('../../extension/lib/prompts.js').vocabRetrySuffix));
  assert.match(client.calls[0].system, /Traditional Chinese \(Taiwan\)/);

  assert.deepEqual(words.map((w) => w.lemma), ['Reluctant', 'ominous', 'meticulous', 'zyzzyva']);
  const by = Object.fromEntries(words.map((w) => [w.lemma.toLowerCase(), w]));
  assert.equal(by.reluctant.cefr, 'B2', 'word list overrides the model (said C1)');
  assert.equal(by.reluctant.word, 'reluctantly', 'first occurrence kept');
  assert.equal(by.meticulous.cefr, 'C2', 'word list overrides the model (said B1)');
  assert.equal(by.ominous.cefr, 'C1', 'unlisted: model level kept (uppercased)');
  assert.equal(by.reluctant.cueIndex, 3, 'matches "reluctantly"');
  assert.equal(by.ominous.cueIndex, 50);
  assert.equal(by.meticulous.cueIndex, 81);
  assert.equal(by.zyzzyva.cueIndex, -1);
  for (const w of words) {
    assert.deepEqual(Object.keys(w).sort(), ['cefr', 'cueIndex', 'definitionEn', 'example', 'exampleTranslation', 'lemma', 'pos', 'translation', 'word']);
  }
});

test('extractVocabulary: a failing segment is skipped; all failing rethrows; auth stops at once', async () => {
  const lines = Array.from({ length: 50 }, (_, i) => 'line ' + i + ' reluctant');
  const net = new LLM.CloudLLMError('network', 'down');
  const ok = await T.extractVocabulary({ client: fakeClient(net, JSON.stringify([vocabEntry('reluctant', 'reluctant', 'B2')])), lines, targetLang: 'zh-TW' });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].cueIndex, 0);

  await assert.rejects(T.extractVocabulary({ client: fakeClient(net, net), lines, targetLang: 'zh-TW' }), (e) => e === net);

  const auth = new LLM.CloudLLMError('authFailed', 'bad key', 401);
  const authClient = fakeClient(auth, '[]');
  await assert.rejects(T.extractVocabulary({ client: authClient, lines, targetLang: 'zh-TW' }), (e) => e.code === 'auth-failed');
  assert.equal(authClient.calls.length, 1);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(T.extractVocabulary({ client: fakeClient('[]'), lines, targetLang: 'zh-TW', signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.deepEqual(await T.extractVocabulary({ lines: [], targetLang: 'zh-TW' }), []);
});

test('vocabSegmentCount and firstCueIndex', () => {
  assert.equal(T.vocabSegmentSize, 40);
  assert.deepEqual([0, 1, 40, 41, 80, 81].map(T.vocabSegmentCount), [0, 1, 1, 2, 2, 3]);
  assert.equal(T.firstCueIndex('run', ['I ran', 'RUNNING late', 'run']), 1);
  assert.equal(T.firstCueIndex('run', ['rerun']), -1);
  assert.equal(T.firstCueIndex('', ['x']), -1);
  assert.equal(T.firstCueIndex('c++', ['I code c++ daily']), -1, 'non-word end needs a following word char');
  assert.equal(T.firstCueIndex('café', ['Le Café noir']), 0);
  assert.equal(T.firstCueIndex('a.b', ['axb a.b']), 0, 'regex metacharacters escaped');
  assert.equal(T.firstCueIndex('a.b', ['axb']), -1);
});
