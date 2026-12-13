'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const LLM = require('../../extension/lib/cloud-llm.js');
const { fakeResponse, scriptedFetch, anthropicReply, openaiReply } = require('./helpers.js');

const KEY = 'sk-ant-api03-SECRETSECRETSECRET';

function client(provider, fetchImpl, extra) {
  const sleeps = [];
  const c = LLM.createClient(Object.assign({
    provider,
    apiKey: provider === 'custom' ? undefined : KEY,
    fetchImpl,
    sleepImpl: async (ms) => { sleeps.push(ms); },
    randomImpl: () => 0
  }, extra || {}));
  return { c, sleeps };
}

// ---------------------------------------------------------------------------
// Request formatting
// ---------------------------------------------------------------------------
test('Anthropic: endpoint, required browser-access headers, body without sampling params', async () => {
  const f = scriptedFetch(anthropicReply('你好'));
  const { c } = client('anthropic', f);
  const out = await c.complete({ system: 'SYS', user: 'Hello', maxTokens: 321 });
  assert.equal(out, '你好');
  assert.equal(f.calls.length, 1);
  const { url, init, body } = f.calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(init.headers['anthropic-version'], '2026-10-21');
  assert.equal(init.headers['anthropic-version'], LLM.ANTHROPIC_VERSION);
  assert.equal(init.headers['x-api-key'], KEY);
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers.authorization, undefined, 'no bearer header for Anthropic');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.credentials, 'omit');
  assert.ok(init.signal, 'request carries an AbortSignal for the timeout');
  assert.deepEqual(body, {
    model: 'claude-haiku-5-5', max_tokens: 321,
    messages: [{ role: 'user', content: 'Hello' }],
    system: 'SYS',
    output_config: { effort: 'low' }
  });
  for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(k in body, false, k);
});

test('Anthropic: joins multiple text blocks and ignores other block types; default maxTokens 2048', async () => {
  const f = scriptedFetch(fakeResponse(200, { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'A' }, { type: 'text', text: 'B' }], stop_reason: 'end_turn' }));
  const { c } = client('anthropic', f, { model: '  claude-sonnet-5-5  ' });
  assert.equal(await c.complete({ user: 'x' }), 'AB');
  assert.equal(f.calls[0].body.model, 'claude-sonnet-5-5');
  assert.equal(f.calls[0].body.max_tokens, 2048);
  assert.equal('system' in f.calls[0].body, false, 'empty system omitted');
});

test('OpenAI: chat/completions, bearer auth, max_completion_tokens, reasoning_effort none', async () => {
  const f = scriptedFetch(openaiReply('hi'));
  const { c } = client('openai', f);
  assert.equal(await c.complete({ system: 'S', user: 'U', maxTokens: 100 }), 'hi');
  const { url, init, body } = f.calls[0];
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.headers.authorization, 'Bearer ' + KEY);
  assert.equal(init.headers['x-api-key'], undefined);
  assert.equal(init.headers['anthropic-dangerous-direct-browser-access'], undefined);
  assert.deepEqual(body, {
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
    max_completion_tokens: 100,
    reasoning_effort: 'none'
  });
});

test('OpenRouter: title header, max_tokens, reasoning.effort low', async () => {
  const f = scriptedFetch(openaiReply('ok'));
  const { c } = client('openrouter', f);
  await c.complete({ user: 'U', maxTokens: 50 });
  const { url, init, body } = f.calls[0];
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(init.headers['X-OpenRouter-Title'], 'MultiSub');
  assert.equal(init.headers.authorization, 'Bearer ' + KEY);
  assert.deepEqual(body, {
    model: 'anthropic/claude-haiku-5.5',
    messages: [{ role: 'user', content: 'U' }],
    max_tokens: 50,
    reasoning: { effort: 'low' }
  });
});

test('Gemini: OpenAI-compatible endpoint, reasoning_effort minimal', async () => {
  const f = scriptedFetch(openaiReply('ok'));
  const { c } = client('gemini', f);
  await c.complete({ user: 'U', maxTokens: 10 });
  assert.equal(f.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(f.calls[0].body.model, 'gemini-3.1-flash-lite');
  assert.equal(f.calls[0].body.max_tokens, 10);
  assert.equal(f.calls[0].body.reasoning_effort, 'minimal');
});

test('Custom: user base URL (suffixes stripped), no optional params, key optional', async () => {
  const f = scriptedFetch(openaiReply('ok'), openaiReply('ok2'));
  const { c } = client('custom', f, { baseURL: ' http://localhost:11434/v1/chat/completions/ ', model: 'qwen2.5:14b' });
  assert.equal(c.baseURL, 'http://localhost:11434/v1');
  await c.complete({ user: 'U' });
  assert.equal(f.calls[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(f.calls[0].init.headers.authorization, undefined);
  assert.deepEqual(f.calls[0].body, { model: 'qwen2.5:14b', messages: [{ role: 'user', content: 'U' }], max_tokens: 2048 });

  const keyed = LLM.createClient({ provider: 'custom', baseURL: 'http://127.0.0.1:1234/v1/models', apiKey: 'lm-key', model: 'm', fetchImpl: f });
  assert.equal(keyed.baseURL, 'http://127.0.0.1:1234/v1');
  await keyed.complete({ user: 'U' });
  assert.equal(f.calls[1].init.headers.authorization, 'Bearer lm-key');
});

test('Custom: an unsafe base URL is refused before any request', async () => {
  for (const baseURL of ['http://user:pw@evil.com/v1', 'http://0x7f.1/v1', 'ftp://x/v1', '']) {
    const f = scriptedFetch();
    const c = LLM.createClient({ provider: 'custom', baseURL, model: 'm', fetchImpl: f });
    await assert.rejects(c.complete({ user: 'U' }), (e) => e instanceof LLM.CloudLLMError && e.code === 'network' && /API 網址格式不正確/.test(e.message));
    assert.equal(f.calls.length, 0, baseURL);
  }
});

test('named providers ignore a supplied baseURL; unknown provider falls back to anthropic', async () => {
  const f = scriptedFetch(openaiReply('ok'), anthropicReply('ok'));
  await LLM.createClient({ provider: 'openai', baseURL: 'http://evil.example/v1', apiKey: 'k', fetchImpl: f }).complete({ user: 'u' });
  assert.equal(new URL(f.calls[0].url).host, 'api.openai.com');
  const c = LLM.createClient({ provider: 'nope', apiKey: 'k', fetchImpl: f });
  assert.equal(c.provider, 'anthropic');
  await c.complete({ user: 'u' });
  assert.equal(f.calls[1].url, 'https://api.anthropic.com/v1/messages');
});

// ---------------------------------------------------------------------------
// Retries
// ---------------------------------------------------------------------------
test('400 retries once without optional params (Anthropic output_config)', async () => {
  const f = scriptedFetch(
    fakeResponse(400, { type: 'error', error: { type: 'invalid_request_error', message: 'output_config: Extra inputs are not permitted' } }),
    anthropicReply('ok'));
  const { c, sleeps } = client('anthropic', f);
  assert.equal(await c.complete({ user: 'U' }), 'ok');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0].body.output_config, { effort: 'low' });
  assert.equal('output_config' in f.calls[1].body, false);
  assert.deepEqual(sleeps, [], 'no backoff for a 400 fallback');
});

test('400 retry drops reasoning params for OpenAI-compatible providers; a second 400 is an error', async () => {
  for (const [provider, field] of [['openai', 'reasoning_effort'], ['openrouter', 'reasoning'], ['gemini', 'reasoning_effort']]) {
    const f = scriptedFetch(fakeResponse(400, { error: { message: 'Unrecognized request argument' } }), fakeResponse(400, { error: { message: 'still bad' } }));
    const { c } = client(provider, f);
    await assert.rejects(c.complete({ user: 'U' }), (e) => e.code === 'provider-error' && e.status === 400 && /HTTP 400/.test(e.message) && /still bad/.test(e.message));
    assert.equal(f.calls.length, 2, provider);
    assert.ok(field in f.calls[0].body);
    assert.equal(field in f.calls[1].body, false);
  }
});

test('400 that looks like an auth or credit problem is not retried', async () => {
  const f = scriptedFetch(fakeResponse(400, { error: { message: 'invalid x-api-key' } }));
  await assert.rejects(client('anthropic', f).c.complete({ user: 'U' }), (e) => e.code === 'auth-failed');
  assert.equal(f.calls.length, 1);
  const g = scriptedFetch(fakeResponse(400, { error: { message: 'Your credit balance is too low' } }));
  await assert.rejects(client('anthropic', g).c.complete({ user: 'U' }), (e) => e.code === 'provider-quota' && e.kind === 'quotaExhausted' && /額度不足/.test(e.message));
  assert.equal(g.calls.length, 1);
});

test('429 honours Retry-After seconds, then succeeds', async () => {
  const f = scriptedFetch(fakeResponse(429, { error: { message: 'slow down' } }, { 'retry-after': '3' }), anthropicReply('ok'));
  const { c, sleeps } = client('anthropic', f);
  assert.equal(await c.complete({ user: 'U' }), 'ok');
  assert.deepEqual(sleeps, [3000]);
});

test('Retry-After variants: retry-after-ms, capped at 8 s, HTTP date, exponential default', async () => {
  const now = Date.parse('2026-12-12T00:00:00Z');
  const f = scriptedFetch(
    fakeResponse(429, '', { 'retry-after-ms': '1500' }),
    fakeResponse(503, '', { 'retry-after': '120' }),
    anthropicReply('ok'),
    fakeResponse(500, '', { 'retry-after': new Date(now + 4000).toUTCString() }),
    fakeResponse(502, ''),
    anthropicReply('ok'));
  const { c, sleeps } = client('anthropic', f, { nowImpl: () => now });
  await c.complete({ user: 'U' });
  await c.complete({ user: 'U' });
  // second request: date header -> 4 s, then no header on attempt 1 -> 2^1 s
  assert.deepEqual(sleeps, [1500, 8000, 4000, 2000]);
});

test('429 and 529 give up after two retries with the right error', async () => {
  const f = scriptedFetch(fakeResponse(429, { error: { message: 'rate limit' } }));
  f.repeatLast = true;
  const { c, sleeps } = client('anthropic', f);
  await assert.rejects(c.complete({ user: 'U' }), (e) => e.code === 'rate-limited' && e.kind === 'rateLimited' && e.status === 429);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);

  const g = scriptedFetch(fakeResponse(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
  g.repeatLast = true;
  await assert.rejects(client('anthropic', g).c.complete({ user: 'U' }), (e) => e.code === 'provider-error' && /服務暫時過載/.test(e.message));
  assert.equal(g.calls.length, 3);
});

test('429 with a quota/credit message is not retried', async () => {
  const f = scriptedFetch(fakeResponse(429, { error: { message: 'You exceeded your current quota' } }));
  const { c, sleeps } = client('openai', f);
  await assert.rejects(c.complete({ user: 'U' }), (e) => e.code === 'provider-quota' && e.kind === 'quotaExhausted' && /額度不足/.test(e.message));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(sleeps, []);
});

// ---------------------------------------------------------------------------
// Refusal / output-limit detection
// ---------------------------------------------------------------------------
test('Anthropic stop_reason refusal -> refused error', async () => {
  const f = scriptedFetch(anthropicReply('', { stop_reason: 'refusal' }));
  await assert.rejects(client('anthropic', f).c.complete({ user: 'U' }), (e) => e.isRefusal && e.kind === 'refused' && e.code === 'provider-error' && e.message === LLM.refusalMessage);
});

test('OpenAI-compatible refusals: content_filter, safety, message.refusal, refusal content part', async () => {
  const replies = [
    openaiReply(null, 'content_filter'),
    openaiReply('', 'SAFETY'),
    openaiReply(null, 'stop', { refusal: "I can't help with that." }),
    openaiReply([{ type: 'refusal', refusal: 'no' }], 'stop')
  ];
  for (const r of replies) {
    const f = scriptedFetch(r);
    await assert.rejects(client('openai', f).c.complete({ user: 'U' }), (e) => e.isRefusal === true);
  }
});

test('max_tokens / length with no text -> refused (no answer); with text -> returned', async () => {
  const f = scriptedFetch(anthropicReply('', { stop_reason: 'max_tokens' }), anthropicReply('partial', { stop_reason: 'max_tokens' }), openaiReply('', 'length'));
  const { c } = client('anthropic', f);
  await assert.rejects(c.complete({ user: 'U' }), (e) => e.isRefusal && e.message === LLM.noAnswerMessage);
  assert.equal(await c.complete({ user: 'U' }), 'partial');
  const o = LLM.createClient({ provider: 'openai', apiKey: 'k', fetchImpl: f });
  await assert.rejects(o.complete({ user: 'U' }), (e) => e.message === LLM.noAnswerMessage);
});

test('content parts array is joined; empty normal reply returns ""', async () => {
  const f = scriptedFetch(openaiReply([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), openaiReply(''));
  const { c } = client('openai', f);
  assert.equal(await c.complete({ user: 'U' }), 'ab');
  assert.equal(await c.complete({ user: 'U' }), '');
});

test('bad response shapes -> provider-error; 200 with an error object is classified', async () => {
  for (const body of ['not json', '[]', '{"choices":[]}', '{"content":"x"}']) {
    const f = scriptedFetch(fakeResponse(200, body));
    const provider = body.includes('content') ? 'anthropic' : 'openai';
    await assert.rejects(client(provider, f).c.complete({ user: 'U' }), (e) => e.code === 'provider-error' && /格式不正確/.test(e.message), body);
  }
  const f = scriptedFetch(fakeResponse(200, { error: { message: 'Invalid API key provided', code: 401 } }));
  await assert.rejects(client('openrouter', f).c.complete({ user: 'U' }), (e) => e.code === 'auth-failed');
});

// ---------------------------------------------------------------------------
// stripReasoning
// ---------------------------------------------------------------------------
test('stripReasoning removes leading <think>/<thinking> blocks', () => {
  assert.deepEqual(LLM.stripReasoning('<think>plan</think>\n\n你好'), { text: '你好', unclosed: false });
  assert.deepEqual(LLM.stripReasoning('  <THINKING>x</thinking>Hi'), { text: 'Hi', unclosed: false });
  assert.deepEqual(LLM.stripReasoning('<think a="1">x</think><think>y</think> ok'), { text: 'ok', unclosed: false });
  assert.deepEqual(LLM.stripReasoning('<think>never closed'), { text: '', unclosed: true });
  assert.deepEqual(LLM.stripReasoning('reasoning leaked</think>\nanswer'), { text: 'answer', unclosed: false }, 'orphan closing tag');
  assert.deepEqual(LLM.stripReasoning('plain <think> later'), { text: 'plain <think> later', unclosed: false });
  assert.deepEqual(LLM.stripReasoning(null), { text: '', unclosed: false });
});

test('reasoning is stripped from replies; unclosed reasoning counts as no answer', async () => {
  const f = scriptedFetch(openaiReply('<think>hmm</think>\n1. 你好'), openaiReply('<think>forever...'));
  const { c } = client('custom', f, { baseURL: 'http://localhost:11434/v1', model: 'qwen3' });
  assert.equal(await c.complete({ user: 'U' }), '1. 你好');
  await assert.rejects(c.complete({ user: 'U' }), (e) => e.message === LLM.noAnswerMessage);
});

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------
test('classify maps statuses and messages to codes', () => {
  const cases = [
    [401, 'x', 'auth-failed', 'authFailed'],
    [403, 'x', 'auth-failed', 'authFailed'],
    [400, 'API key not valid. Please pass a valid API key.', 'auth-failed', 'authFailed'],
    [402, 'x', 'provider-quota', 'quotaExhausted'],
    [400, 'insufficient_quota', 'provider-quota', 'quotaExhausted'],
    [429, 'x', 'rate-limited', 'rateLimited'],
    [404, 'model not found', 'provider-error', 'provider'],
    [529, 'x', 'provider-error', 'provider'],
    [500, 'boom', 'provider-error', 'provider']
  ];
  for (const [status, detail, code, kind] of cases) {
    const e = LLM.classify(status, detail);
    assert.ok(e instanceof LLM.CloudLLMError);
    assert.equal(e.code, code, status + ' ' + detail);
    assert.equal(e.kind, kind);
    assert.equal(e.status, status);
  }
  assert.match(LLM.classify(404, 'x').message, /找不到這個模型或網址/);
  assert.match(LLM.classify(500, 'boom').message, /HTTP 500.*boom/);
});

test('network failures: TypeError, other errors, timeout, cancellation', async () => {
  const typeErr = new TypeError('Failed to fetch');
  await assert.rejects(client('anthropic', scriptedFetch(typeErr)).c.complete({ user: 'U' }), (e) => e.code === 'network' && /連不上伺服器/.test(e.message));

  const other = new Error('socket hang up with ' + KEY);
  await assert.rejects(client('anthropic', scriptedFetch(other)).c.complete({ user: 'U' }), (e) => e.code === 'network' && !e.message.includes(KEY) && e.message.includes('••••'));

  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  await assert.rejects(client('anthropic', scriptedFetch(hang), { timeoutMs: 20 }).c.complete({ user: 'U' }), (e) => e.code === 'network' && /連線逾時/.test(e.message));

  const ac = new AbortController();
  const p = client('anthropic', scriptedFetch(hang)).c.complete({ user: 'U', signal: ac.signal });
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(p, (e) => LLM.isAbortError(e) && e.code === 'cancelled');

  const pre = new AbortController();
  pre.abort();
  const f = scriptedFetch(anthropicReply('x'));
  await assert.rejects(client('anthropic', f).c.complete({ user: 'U', signal: pre.signal }), (e) => LLM.isAbortError(e));
  assert.equal(f.calls.length, 0);
});

test('error details: JSON message preferred, HTML replaced by status phrase, long text truncated', async () => {
  const html = scriptedFetch(fakeResponse(502, '<html><body>Bad Gateway</body></html>'));
  html.repeatLast = true;
  await assert.rejects(client('openai', html).c.complete({ user: 'U' }), (e) => /bad gateway/.test(e.message) && !/<html/.test(e.message));
  const long = scriptedFetch(fakeResponse(418, 'x'.repeat(500)));
  await assert.rejects(client('openai', long).c.complete({ user: 'U' }), (e) => e.message.includes('x'.repeat(200) + '…') && !e.message.includes('x'.repeat(201)));
  const gem = scriptedFetch(fakeResponse(400, [{ error: { code: 400, message: 'API key not valid', status: 'INVALID_ARGUMENT' } }]));
  await assert.rejects(client('gemini', gem).c.complete({ user: 'U' }), (e) => e.code === 'auth-failed', 'Gemini wraps errors in an array');
});

// ---------------------------------------------------------------------------
// API key scrubbing
// ---------------------------------------------------------------------------
test('API keys never appear in error messages', async () => {
  const f = scriptedFetch(fakeResponse(401, { error: { message: 'Incorrect API key provided: ' + KEY + '. You can find yours at ...' } }));
  const { c } = client('openai', f);
  await assert.rejects(c.complete({ user: 'U' }), (e) => {
    assert.equal(e.code, 'auth-failed');
    assert.ok(!e.message.includes(KEY), e.message);
    assert.ok(!e.detail.includes('SECRETSECRET'));
    assert.ok(e.message.includes('••••'));
    return true;
  });
});

test('scrub masks the exact key and anything key-shaped', () => {
  assert.equal(LLM.scrub('key=abc123xyz end', 'abc123xyz'), 'key=•••• end');
  assert.equal(LLM.scrub('sk-proj-ABCDEFGH1234 and AIzaSyA1234567890abcdef and Bearer tok.en'), '•••• and •••• and ••••');
  assert.equal(LLM.scrub(null), '');
  assert.equal(LLM.scrub('sk-abc'), 'sk-abc', 'too short to be a key');
});

test('the client object never exposes the key', () => {
  const c = LLM.createClient({ provider: 'anthropic', apiKey: KEY, fetchImpl: scriptedFetch() });
  assert.ok(Object.isFrozen(c));
  assert.equal(c.hasKey, true);
  assert.ok(!JSON.stringify(c).includes(KEY));
  assert.ok(!String(c).includes(KEY));
  assert.ok(!Object.values(c).some((v) => v === KEY));
  assert.equal(c.scrub('leak ' + KEY), 'leak ••••');
  assert.equal(LLM.createClient({ provider: 'custom', apiKey: '   ' }).hasKey, false);
});

// ---------------------------------------------------------------------------
// listModels
// ---------------------------------------------------------------------------
test('listModels: Anthropic endpoint + headers, keeps order, dedupes', async () => {
  const f = scriptedFetch(fakeResponse(200, { data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-5-5' }, { id: 'claude-haiku-5-5' }, { id: '' }, { name: 'x' }] }));
  const { c } = client('anthropic', f);
  assert.deepEqual(await c.listModels(), ['claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.equal(f.calls[0].url, 'https://api.anthropic.com/v1/models?limit=1000');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(f.calls[0].init.headers['x-api-key'], KEY);
});

test('listModels: OpenAI filters non-chat models', async () => {
  const ids = ['gpt-6-luna', 'text-embedding-3-large', 'tts-1', 'whisper-1', 'dall-e-3', 'gpt-image-1', 'omni-moderation-latest',
    'gpt-realtime', 'gpt-audio', 'gpt-4o-transcribe', 'gpt-4o-search-preview', 'gpt-6.1-sol'];
  const f = scriptedFetch(fakeResponse(200, { object: 'list', data: ids.map((id) => ({ id })) }));
  assert.deepEqual(await client('openai', f).c.listModels(), ['gpt-6-luna', 'gpt-6.1-sol']);
  assert.equal(f.calls[0].url, 'https://api.openai.com/v1/models');
});

test('listModels: Gemini strips models/ prefix and filters embedding/imagen/veo/aqa', async () => {
  const ids = ['models/gemini-3.1-flash-lite', 'models/text-embedding-004', 'models/imagen-4', 'models/veo-3', 'models/aqa', 'gemini-3.5-flash-lite', 'models/gemini-3.5-flash-lite'];
  const f = scriptedFetch(fakeResponse(200, { data: ids.map((id) => ({ id })) }));
  assert.deepEqual(await client('gemini', f).c.listModels(), ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
  assert.equal(f.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/models');
});

test('listModels: custom endpoints keep every model; bad shapes are errors', async () => {
  const f = scriptedFetch(fakeResponse(200, { data: [{ id: 'nomic-embed-text' }, { id: 'qwen2.5:14b' }, { id: 'models/x' }] }));
  const c = LLM.createClient({ provider: 'custom', baseURL: 'http://localhost:11434/v1', fetchImpl: f });
  assert.deepEqual(await c.listModels(), ['nomic-embed-text', 'qwen2.5:14b', 'models/x']);
  assert.equal(f.calls[0].url, 'http://localhost:11434/v1/models');
  for (const body of ['{}', '{"data":"x"}', '{"data":[1]}', 'html']) {
    const g = scriptedFetch(fakeResponse(200, body));
    await assert.rejects(client('openai', g).c.listModels(), (e) => e.code === 'provider-error' && /模型清單/.test(e.message));
  }
  const unauth = scriptedFetch(fakeResponse(401, { error: { message: 'bad key' } }));
  await assert.rejects(client('openai', unauth).c.listModels(), (e) => e.code === 'auth-failed');
});

test('isNonChatModel and provider metadata', () => {
  assert.ok(LLM.isNonChatModel('text-embedding-3-small'));
  assert.ok(!LLM.isNonChatModel('claude-haiku-5-5'));
  assert.deepEqual(LLM.PROVIDER_IDS, ['anthropic', 'openai', 'openrouter', 'gemini', 'custom']);
  assert.equal(LLM.providerInfo('nope').id, 'anthropic');
  assert.equal(LLM.PROVIDERS.custom.keyRequired, false);
  assert.equal(LLM.PROVIDERS.anthropic.defaultModel, 'claude-haiku-5-5');
  assert.deepEqual(LLM.PROVIDERS.anthropic.recommended.map((r) => r.id), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
});
