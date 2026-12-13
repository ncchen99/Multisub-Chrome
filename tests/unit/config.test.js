'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Config = require('../../extension/lib/config.js');
const { createMemoryStorage } = require('./helpers.js');

// ---------------------------------------------------------------------------
// normalizedBaseURL
// ---------------------------------------------------------------------------
test('normalizedBaseURL lowercases scheme/host, drops default port, trailing slashes, credentials, query, fragment', () => {
  assert.equal(Config.normalizedBaseURL('HTTPS://API.Example.com:443/v1/'), 'https://api.example.com/v1');
  assert.equal(Config.normalizedBaseURL('http://localhost:80/v1'), 'http://localhost/v1');
  assert.equal(Config.normalizedBaseURL('http://localhost:11434/v1///'), 'http://localhost:11434/v1');
  assert.equal(Config.normalizedBaseURL('https://x.com/v1?a=1#frag'), 'https://x.com/v1');
  assert.equal(Config.normalizedBaseURL('https://u:p@x.com/v1'), 'https://x.com/v1');
  assert.equal(Config.normalizedBaseURL('  https://x.com/V1  '), 'https://x.com/V1', 'trims, keeps path case');
  assert.equal(Config.normalizedBaseURL('https://x.com:8443'), 'https://x.com:8443');
  assert.equal(Config.normalizedBaseURL('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');
  assert.equal(Config.normalizedBaseURL('http://x.com:443/v1'), 'http://x.com:443/v1', '443 only default for https');
});

test('normalizedBaseURL rejects non-http(s), hostless and malformed input', () => {
  for (const bad of ['ftp://x.com', 'https://', 'not a url', '', null, 'file:///etc/passwd',
    'http://x.com:abc/v1', 'http://x.com/%zz', 'javascript:alert(1)', 'https://[::1/v1']) {
    assert.equal(Config.normalizedBaseURL(bad), null, String(bad));
  }
});

// ---------------------------------------------------------------------------
// baseURLProblem
// ---------------------------------------------------------------------------
test('baseURLProblem accepts ordinary API addresses', () => {
  for (const ok of [
    'https://api.example.com/v1',
    'http://localhost:11434/v1',
    'http://127.0.0.1:1234/v1',
    'http://[::1]:8080/v1',
    'https://my-server.internal_lan.example:65535/api/v1/',
    '  https://api.example.com/v1  ',
    'HTTPS://API.EXAMPLE.COM/v1'
  ]) {
    assert.equal(Config.baseURLProblem(ok), null, ok);
  }
});

test('L-3: plain http only for loopback; remote servers need https', () => {
  for (const ok of ['http://localhost:11434/v1', 'http://LOCALHOST/v1', 'http://127.0.0.1:1234/v1', 'http://127.1.2.3/v1', 'http://[::1]:8080/v1', 'https://192.168.1.5/v1']) {
    assert.equal(Config.baseURLProblem(ok), null, ok);
  }
  for (const bad of ['http://api.example.com/v1', 'http://192.168.1.5:11434/v1', 'http://localhost.evil.com/v1', 'http://10.0.0.1/v1', 'http://128.0.0.1/v1']) {
    const p = Config.baseURLProblem(bad);
    assert.ok(p && p.includes('https://'), bad + ' -> ' + p);
  }
});

test('baseURLProblem rejects invalid schemes with the scheme message', () => {
  for (const bad of ['ftp://api.example.com', 'api.example.com/v1', 'ws://localhost:1234', '', 'javascript://x']) {
    const p = Config.baseURLProblem(bad);
    assert.ok(p && p.includes('http://'), bad + ' -> ' + p);
  }
});

test('baseURLProblem rejects credentials, backslashes, whitespace/control chars and obfuscated IPv4', () => {
  const bad = [
    'https://user:pass@api.example.com/v1',
    'https://user@api.example.com/v1',
    'https://evil.com@api.example.com/v1',
    'https://api.example.com\\@evil.com/v1',
    'https://api.example.com\\v1',
    'https://api.exa mple.com/v1',
    'https://api.example.com/v 1',
    'https://api.example.com/v1\u0000',
    'https://api.example.com/​v1', // format char (Cf)
    'https://api.example.com/v1\t/x',
    'http://0x7f.1/v1',
    'http://0x7f000001/v1',
    'http://2130706433/v1',
    'http://017700000001/v1',
    'http://127.1/v1',
    'http://127.0.0.01/v1',
    'http://256.1.1.1/v1',
    'http://1.2.3.4.5/v1',
    'http://api.example.com:99999/v1',
    'http://api.example.com:12a/v1',
    'https://例子.com/v1',
    'http://[::1]x/v1',
    'http://[zz::1]/v1',
    'http://:8080/v1'
  ];
  for (const b of bad) {
    const p = Config.baseURLProblem(b);
    assert.ok(p, 'expected a problem for ' + JSON.stringify(b));
    assert.match(p, /API 網址格式不正確/);
  }
});

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------
test('consentKey: provider id, or custom:<normalized address>', () => {
  assert.equal(Config.consentKey('anthropic', 'ignored'), 'anthropic');
  assert.equal(Config.consentKey('openai'), 'openai');
  assert.equal(Config.consentKey('custom', 'HTTP://LOCALHOST:11434/v1/'), 'custom:http://localhost:11434/v1');
  assert.equal(Config.consentKey('custom', 'nope'), null);
  assert.equal(Config.consentKey('custom', ''), null);
});

test('per-address custom consent: recorded for one address only', () => {
  const c = Config.defaultConfig();
  assert.equal(Config.hasCloudConsent(c, 'custom', 'http://localhost:11434/v1'), false);
  Config.recordCloudConsent(c, 'custom', 'http://localhost:11434/v1/', 1234);
  assert.deepEqual(c.cloudConsent, { 'custom:http://localhost:11434/v1': 1234 });
  assert.equal(Config.hasCloudConsent(c, 'custom', 'http://LOCALHOST:11434/v1'), true);
  assert.equal(Config.hasCloudConsent(c, { provider: 'custom', baseURL: 'http://localhost:11434/v1' }), true);
  assert.equal(Config.hasCloudConsent(c, 'custom', 'http://localhost:1234/v1'), false, 'different port');
  assert.equal(Config.hasCloudConsent(c, 'custom', 'http://localhost:11434/v2'), false, 'different path');
  assert.equal(Config.hasCloudConsent(c, 'custom', 'garbage'), false);
  assert.equal(Config.hasCloudConsent(c, 'anthropic'), false, 'custom consent never covers a provider');
});

test('provider consent is independent per provider; recordCloudConsent on unusable address is a no-op', () => {
  const c = Config.defaultConfig();
  Config.recordCloudConsent(c, 'anthropic');
  assert.equal(typeof c.cloudConsent.anthropic, 'number');
  assert.equal(Config.hasCloudConsent(c, 'anthropic'), true);
  assert.equal(Config.hasCloudConsent(c, 'openai'), false);
  const before = JSON.stringify(c.cloudConsent);
  Config.recordCloudConsent(c, 'custom', 'bad url');
  assert.equal(JSON.stringify(c.cloudConsent), before);
  assert.equal(Config.hasCloudConsent(null, 'anthropic'), false);
  assert.equal(Config.hasCloudConsent({ cloudConsent: { toString: 1 } }, 'toString'), true, 'own keys only');
  assert.equal(Config.hasCloudConsent({}, 'toString'), false);
});

test('normalizeConfig migrates legacy plain "custom" consent to the saved address and drops bad values', () => {
  const c = Config.normalizeConfig({
    cloud: { provider: 'custom', baseURL: 'http://localhost:1234/v1/', model: 'qwen' },
    cloudConsent: { custom: 42, anthropic: 'yes', openai: 7, gemini: NaN },
    futureField: { a: 1 }
  });
  assert.deepEqual(c.cloudConsent, { 'custom:http://localhost:1234/v1': 42, openai: 7 });
  assert.deepEqual(c.futureField, { a: 1 }, 'unknown keys survive');
  assert.equal(c.cloud.provider, 'custom');
});

test('normalizeConfig defaults: unknown provider, bad engine, legacy consent migration, prefs', () => {
  const c = Config.normalizeConfig({ cloud: { provider: 'skynet', model: 5 }, engine: 'quantum', prefs: { mode: 'translate', updatedAt: 'x' } });
  assert.deepEqual(c.cloud, { provider: 'anthropic', model: '', baseURL: '' });
  assert.equal(c.engine, 'hosted');
  assert.deepEqual(c.prefs, { updatedAt: 0, mode: 'translate' });
  assert.equal(c.onboardingCompleted, false);
  assert.deepEqual(Config.normalizeConfig(null), Config.defaultConfig());
  assert.equal(Config.defaultConfig().engine, 'hosted');

  // Legacy v1.0 config with recorded BYOK consent and no explicit engine migrates to 'auto'
  const legacy = Config.normalizeConfig({ cloudConsent: { anthropic: 100 } });
  assert.equal(legacy.engine, 'auto');
});

test('resolvedEngine: hosted default, auto fallback, explicit cloud requires BYOK', () => {
  const fresh = Config.resolvedEngine(Config.defaultConfig(), {});
  assert.equal(fresh.kind, 'hosted');
  assert.equal(fresh.active, 'hosted');
  // H-3: hosted is the default but not ready until the user consents.
  assert.equal(fresh.ready, false);
  assert.equal(fresh.needsConsent, true);
  assert.equal(fresh.label, 'MultiSub 免費 AI');
  const consented = Config.recordHostedConsent(Config.defaultConfig(), 123);
  assert.equal(Config.hasHostedConsent(consented), true);
  assert.equal(Config.resolvedEngine(consented, {}).ready, true);
  assert.equal(Config.resolvedEngine(consented, {}).needsConsent, false);
  assert.equal(Config.normalizeConfig({ hostedConsent: 123 }).hostedConsent, 123);
  assert.equal(Config.normalizeConfig({ hostedConsent: 'yes' }).hostedConsent, null);
  assert.equal(Config.normalizeConfig({}).hostedConsent, null);

  // 'auto' with no BYOK falls back to hosted; with valid BYOK uses cloud
  const autoNoByok = Config.resolvedEngine({ engine: 'auto' }, {});
  assert.equal(autoNoByok.kind, 'hosted');
  assert.equal(autoNoByok.active, 'hosted');

  const autoByok = Config.resolvedEngine(
    { engine: 'auto', cloud: { provider: 'anthropic', model: '' }, cloudConsent: { anthropic: 1 } },
    { anthropic: 'sk-ant-test' }
  );
  assert.equal(autoByok.kind, 'cloud');
  assert.equal(autoByok.active, 'cloud');
  assert.equal(autoByok.ready, true);

  // Explicit 'cloud' never falls back to hosted
  const cloudMissingKey = Config.resolvedEngine(
    { engine: 'cloud', cloud: { provider: 'anthropic', model: '' }, cloudConsent: { anthropic: 1 } },
    {}
  );
  assert.equal(cloudMissingKey.kind, 'cloud');
  assert.equal(cloudMissingKey.active, undefined);
  assert.equal(cloudMissingKey.ready, false);
});

test('resolvedModel uses the trimmed setting else provider default', () => {
  assert.equal(Config.resolvedModel({ provider: 'anthropic', model: '  ' }), 'claude-haiku-5-5');
  assert.equal(Config.resolvedModel({ provider: 'openai', model: '' }), 'gpt-6-luna');
  assert.equal(Config.resolvedModel({ provider: 'openrouter' }), 'anthropic/claude-haiku-5.5');
  assert.equal(Config.resolvedModel({ provider: 'gemini' }), 'gemini-3.1-flash-lite');
  assert.equal(Config.resolvedModel({ provider: 'custom', model: ' qwen2.5:14b ' }), 'qwen2.5:14b');
  assert.equal(Config.resolvedModel({ provider: 'custom' }), '');
});

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------
test('normalizeStyles falls back per field', () => {
  const d = Config.defaultStyles();
  assert.deepEqual(Config.normalizeStyles(null), d);
  assert.deepEqual(Config.normalizeStyles('x'), d);
  const s = Config.normalizeStyles({
    textColor: '#ffcc00', backgroundOpacity: Infinity, boldEnabled: 'yes', lineHeight: 1.8, outlineEnabled: false, extra: 1
  });
  assert.equal(s.textColor, '#ffcc00');
  assert.equal(s.backgroundOpacity, d.backgroundOpacity);
  assert.equal(s.boldEnabled, false);
  assert.equal(s.lineHeight, 1.8);
  assert.equal(s.outlineEnabled, false);
  assert.equal('extra' in s, false);
  assert.deepEqual(Object.keys(s).sort(), Object.keys(d).sort());
});

test('style defaults match the spec and shared.js', () => {
  const MS = require('../../extension/shared.js');
  assert.deepEqual(Config.defaultStyles(), Object.assign({}, MS.DEFAULT_STYLES));
  assert.match(Config.SubtitleStyle.defaultFontFamily, /Netflix Sans.*Segoe UI.*Microsoft JhengHei/);
  assert.equal(Config.FONT_OPTIONS.length, 3);
  assert.deepEqual(Config.FONT_OPTIONS.map((f) => f.label), ['預設 Netflix Sans', '系統預設', '襯線體']);
});

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------
test('store: loadConfig defaults, saveConfig normalizes, updateConfig round-trips', async () => {
  const area = createMemoryStorage();
  const store = Config.createStore(area);
  assert.deepEqual(await store.loadConfig(), Config.defaultConfig());
  await store.updateConfig((c) => { c.styles.textColor = '#123456'; c.onboardingCompleted = true; });
  const raw = area.data.get('config');
  assert.equal(raw.styles.textColor, '#123456');
  assert.equal(raw.onboardingCompleted, true);
  // mutate may return a fresh object
  await store.updateConfig((c) => Object.assign({}, c, { engine: 'cloud' }));
  assert.equal((await store.loadConfig()).engine, 'cloud');
});

test('store: concurrent updateConfig calls are serialized (no lost writes)', async () => {
  const area = createMemoryStorage();
  const store = Config.createStore(area);
  await Promise.all([
    store.updateConfig(async (c) => { await new Promise((r) => setTimeout(r, 5)); Config.recordCloudConsent(c, 'anthropic', '', 1); }),
    store.updateConfig((c) => { Config.recordCloudConsent(c, 'openai', '', 2); }),
    store.updateConfig((c) => { c.styles.boldEnabled = true; })
  ]);
  const c = await store.loadConfig();
  assert.deepEqual(c.cloudConsent, { anthropic: 1, openai: 2 });
  assert.equal(c.styles.boldEnabled, true);
});

test('store: a throwing mutate does not wedge the queue', async () => {
  const store = Config.createStore(createMemoryStorage());
  await assert.rejects(store.updateConfig(() => { throw new Error('boom'); }), /boom/);
  await store.updateConfig((c) => { c.engine = 'cloud'; });
  assert.equal((await store.loadConfig()).engine, 'cloud');
});

test('store: secrets are trimmed, empty removes, removeSecret, non-strings ignored', async () => {
  const area = createMemoryStorage({ secrets: { openai: 'sk-old', bogus: 5, empty: '' } });
  const store = Config.createStore(area);
  assert.deepEqual(await store.loadSecrets(), { openai: 'sk-old' });
  await store.saveSecret('anthropic', '  sk-ant-123  ');
  assert.equal(await store.getSecret('anthropic'), 'sk-ant-123');
  assert.equal(await store.hasSecret('anthropic'), true);
  await store.saveSecret('openai', '   ');
  assert.equal(await store.getSecret('openai'), null);
  await store.removeSecret('anthropic');
  assert.equal(await store.hasSecret('anthropic'), false);
  assert.equal(await store.getSecret('toString'), null);
  assert.equal(area.data.has('config'), false, 'secrets never touch config');
});

test('store: setStorage swaps the area; no area -> clear error', async () => {
  const store = Config.createStore(null);
  await assert.rejects(store.loadConfig(), /chrome\.storage\.local is not available/);
  const area = createMemoryStorage({ config: { engine: 'cloud' } });
  store.setStorage(area);
  assert.equal((await store.loadConfig()).engine, 'cloud');
});

test('trimWS trims Unicode whitespace and newlines only at the ends', () => {
  assert.equal(Config.trimWS('　 \n\tsk-abc  \r\n'), 'sk-abc');
  assert.equal(Config.trimWS('a b'), 'a b');
  assert.equal(Config.trimWS(null), '');
});

test('normalizeStyles: a saved style still at the old default moves to the Netflix-like default', () => {
  const legacy = Object.assign({}, Config.LEGACY_DEFAULT_STYLES);
  assert.deepEqual(Config.normalizeStyles(legacy), Config.defaultStyles());
  // Upper-case hex as some color pickers write it is still the old default.
  assert.deepEqual(Config.normalizeStyles(Object.assign({}, legacy, { textColor: '#FFFFFF' })), Config.defaultStyles());
  assert.equal(Config.defaultStyles().backgroundOpacity, 0);
  assert.equal(Config.defaultStyles().outlineStyle, 'soft');
});

test('normalizeStyles: an older style the user changed keeps its box and its crisp outline', () => {
  const s = Config.normalizeStyles(Object.assign({}, Config.LEGACY_DEFAULT_STYLES, { textColor: '#ffd966', backgroundOpacity: 0.65 }));
  assert.equal(s.textColor, '#ffd966');
  assert.equal(s.backgroundOpacity, 0.65);
  assert.equal(s.outlineStyle, 'hard');
});

test('normalizeStyles: outlineStyle is soft or hard, anything else falls back to soft', () => {
  const d = Config.defaultStyles();
  assert.equal(Config.normalizeStyles(Object.assign({}, d, { outlineStyle: 'hard' })).outlineStyle, 'hard');
  assert.equal(Config.normalizeStyles(Object.assign({}, d, { outlineStyle: 'soft', backgroundOpacity: 0.5 })).outlineStyle, 'soft');
  assert.equal(Config.normalizeStyles(Object.assign({}, d, { outlineStyle: 'glow' })).outlineStyle, 'soft');
  assert.equal(Config.normalizeStyles(Object.assign({}, d, { outlineStyle: 3 })).outlineStyle, 'soft');
});
