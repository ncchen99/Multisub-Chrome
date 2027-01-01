'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const MS = require('../../extension/shared.js');
const Lang = require('../../extension/lib/language-names.js');
const Prompts = require('../../extension/lib/prompts.js');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

// Tiny parsers for the fixture files (inject.js does the real parsing in the page).
function parseVTT(text) {
  const cues = [];
  const ts = (s) => { const [h, m, rest] = s.split(':'); return Number(h) * 3600 + Number(m) * 60 + Number(rest); };
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    cues.push({ start: ts(a), end: ts(b), text: lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '') });
  }
  return cues;
}
function parseDFXP(text) {
  const cues = [];
  const re = /<p begin="(\d+)t" end="(\d+)t"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(text))) cues.push({ start: Number(m[1]) / 1e7, end: Number(m[2]) / 1e7, text: m[3].replace(/<br\s*\/>/g, '\n') });
  return cues;
}

// ---------------------------------------------------------------------------
// alignCues
// ---------------------------------------------------------------------------
test('alignCues: joins every overlapping reference cue, null when nothing overlaps', () => {
  const src = [{ start: 0, end: 2, text: 'a' }, { start: 2, end: 4, text: 'b' }, { start: 5, end: 6, text: 'c' }];
  const ref = [{ start: 0, end: 1, text: 'x' }, { start: 1, end: 3, text: 'y' }, { start: 4.5, end: 4.9, text: 'z' }];
  assert.deepEqual(MS.alignCues(src, ref), ['x y', 'y', null]);
});

test('alignCues: touching boundaries do not count; many-to-one keeps chronological order', () => {
  assert.deepEqual(MS.alignCues([{ start: 2, end: 3 }], [{ start: 0, end: 2, text: 'before' }, { start: 3, end: 4, text: 'after' }]), [null]);
  const src = [{ start: 0, end: 10 }];
  const ref = [{ start: 0, end: 3, text: '一' }, { start: 3, end: 6, text: '二' }, { start: 6, end: 9, text: '三' }];
  assert.deepEqual(MS.alignCues(src, ref), ['一 二 三']);
  // one long reference cue spanning several source cues reaches all of them
  assert.deepEqual(MS.alignCues([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }], [{ start: 0, end: 3, text: 'L' }]), ['L', 'L', 'L']);
});

test('alignCues: empty or missing inputs', () => {
  assert.deepEqual(MS.alignCues([{ start: 0, end: 1 }], []), [null]);
  assert.deepEqual(MS.alignCues([{ start: 0, end: 1 }], null), [null]);
  assert.deepEqual(MS.alignCues(null, [{ start: 0, end: 1, text: 'x' }]), []);
});

test('alignCues on the real fixtures pairs en.vtt with zh-Hant.dfxp 1:1', () => {
  const en = parseVTT(fs.readFileSync(path.join(FIXTURES, 'en.vtt'), 'utf8'));
  const zh = parseDFXP(fs.readFileSync(path.join(FIXTURES, 'zh-Hant.dfxp'), 'utf8'));
  assert.equal(en.length, 5);
  assert.equal(zh.length, 5);
  const aligned = MS.alignCues(en, zh);
  assert.equal(aligned[0], '歡迎回到實驗室。');
  assert.equal(aligned[2], '沒有人看得懂\n這些說明。');
  assert.ok(aligned.every((x) => typeof x === 'string' && x.length));
});

// ---------------------------------------------------------------------------
// snapSecondCues
// ---------------------------------------------------------------------------
test('snapSecondCues: snaps start/end within 0.6 s of an overlapping primary cue', () => {
  const primary = [{ start: 1, end: 4 }, { start: 5, end: 8 }];
  const second = [{ start: 1.2, end: 3.8, text: '甲' }, { start: 5.5, end: 8.3, text: '乙' }];
  const out = MS.snapSecondCues(primary, second);
  assert.deepEqual(out, [{ start: 1, end: 4, text: '甲' }, { start: 5, end: 8, text: '乙' }]);
  assert.deepEqual(second[0], { start: 1.2, end: 3.8, text: '甲' }, 'inputs not mutated');
  assert.notEqual(out[0], second[0]);
});

test('snapSecondCues: leaves boundaries beyond the limit alone; custom limit', () => {
  const primary = [{ start: 1, end: 4 }];
  assert.deepEqual(MS.snapSecondCues(primary, [{ start: 1.1, end: 4.9 }]), [{ start: 1, end: 4.9 }]);
  assert.deepEqual(MS.snapSecondCues(primary, [{ start: 1.1, end: 4.9 }], 1), [{ start: 1, end: 4 }]);
  assert.deepEqual(MS.snapSecondCues(primary, [{ start: 1.1, end: 4.9 }], 0), [{ start: 1.1, end: 4.9 }]);
  assert.equal(MS.SNAP_MAX_DELTA_SEC, 0.6);
});

test('snapSecondCues: consecutive cues never overlap after snapping', () => {
  const primary = [{ start: 0, end: 2.4 }, { start: 1.8, end: 4 }];
  const second = [{ start: 0, end: 2 }, { start: 2, end: 4 }];
  const out = MS.snapSecondCues(primary, second);
  assert.deepEqual(out, [{ start: 0, end: 1.8 }, { start: 1.8, end: 4 }]);
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].end <= out[i].start);
});

test('snapSecondCues: empty inputs', () => {
  assert.deepEqual(MS.snapSecondCues([{ start: 0, end: 1 }], []), []);
  assert.deepEqual(MS.snapSecondCues(null, null), []);
  const second = [{ start: 3, end: 4, text: 'x' }];
  const copy = MS.snapSecondCues([], second);
  assert.deepEqual(copy, second);
  assert.notEqual(copy[0], second[0]);
});

// ---------------------------------------------------------------------------
// Chunking & cue lookup
// ---------------------------------------------------------------------------
test('fixedChunks / chunkCues / orderChunks', () => {
  assert.deepEqual(MS.fixedChunks(5, 2), [[0, 2], [2, 4], [4, 5]]);
  assert.deepEqual(MS.fixedChunks(0, 2), []);
  // a pause > 5 s after >= 2 cues cuts the chunk; max 3 per chunk
  assert.deepEqual(MS.chunkCues([0, 1, 10, 11, 12, 13, 14], 3, 2, 5), [[0, 2], [2, 5], [5, 7]]);
  assert.deepEqual(MS.orderChunks([[0, 2], [2, 4], [4, 6]], 3, 6), [[2, 4], [4, 6], [0, 2]]);
  assert.deepEqual(MS.orderChunks([[0, 2], [2, 4]], 0, 4), [[0, 2], [2, 4]]);
});

test('showingCueIndexes: overlapping cues show together, top to bottom', () => {
  const at = (cues, t) => Array.from(MS.showingCueIndexes(cues, t));
  // B starts while A is still up (10.0-13.0 and 10.5-13.0).
  const cues = [{ start: 10, end: 13, text: 'A' }, { start: 10.5, end: 13, text: 'B' }, { start: 20, end: 21, text: 'C' }];
  assert.deepEqual(at(cues, 9), []);
  assert.deepEqual(at(cues, 10.2), [0]);
  assert.deepEqual(at(cues, 11), [0, 1], 'no positions: the one that started first on top');
  assert.deepEqual(at(cues, 20.5), [2]);
  const placed = (a, b) => [Object.assign({ pos: a }, cues[0]), Object.assign({ pos: b }, cues[1])];
  assert.deepEqual(at(placed(84.67, 79.33), 11), [1, 0], 'A sits lower');
  assert.deepEqual(at(placed(10, 84.67), 11), [0, 1]);
  // A short line inside a long one, before, during and after.
  const sign = [{ start: 0, end: 10, text: 'SIGN', pos: 10 }, { start: 2, end: 3, text: 'x', pos: 84 }];
  assert.deepEqual([1, 2.5, 5].map((t) => at(sign, t)), [[0], [0, 1], [0]]);
});

test('showingCueIndexes: timing slack, repeats and broken end times do not stack up', () => {
  const at = (cues, t) => Array.from(MS.showingCueIndexes(cues, t));
  assert.deepEqual(at([{ start: 1, end: 3.2, text: 'a' }, { start: 3, end: 5, text: 'b' }], 3.1), [1], '0.2 s of slack');
  assert.deepEqual(at([{ start: 1, end: 3, text: 'a' }, { start: 3.05, end: 5, text: 'b' }], 3.1), [1], 'the hold past the end is not an overlap');
  assert.deepEqual(at([{ start: 1, end: 5, text: 'a' }, { start: 2, end: 5, text: 'a' }], 3), [1], 'same text once');
  const broken = Array.from({ length: 50 }, (_, i) => ({ start: i, end: 1000, text: 'l' + i }));
  assert.deepEqual(at(broken, 49.5), [47, 48, 49]);
});

test('findCueIndex / cueIndexAtOrAfter', () => {
  const cues = [{ start: 0, end: 10 }, { start: 2, end: 3 }, { start: 12, end: 13 }];
  assert.equal(MS.findCueIndex(cues, 2.5), 1);
  assert.equal(MS.findCueIndex(cues, 5), 0, 'the longer, earlier cue comes back');
  assert.equal(MS.findCueIndex(cues, 11), -1);
  assert.equal(MS.findCueIndex(cues, 10.1), 0, 'hold bridges tiny gaps');
  assert.equal(MS.cueIndexAtOrAfter(cues, 11), 2);
  assert.equal(MS.cueIndexAtOrAfter(cues, 99), 2);
  assert.equal(MS.findCueIndex([], 1), -1);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
test('mergeSettings: defaults and validation', () => {
  const d = MS.mergeSettings(null);
  assert.equal(d.mode, 'netflix');
  assert.equal(d.enabled, true);
  assert.equal(d.annotateLevel, 'B1');
  assert.equal('mergedMode' in d, false, 'the merged-display switch was removed');
  assert.equal(d.prefsUpdatedAt, 0);
  assert.equal(d.targetLang, MS.DEFAULT_SETTINGS.targetLang);
  assert.deepEqual(d.styles, Object.assign({}, MS.DEFAULT_STYLES));

  const s = MS.mergeSettings({ mode: 'karaoke', annotateLevel: 'Z9', targetLang: '', fontScale: 0, bottomOffset: 'abc', enabled: false, prefsUpdatedAt: '12', styles: { textColor: '#ff0000' } });
  assert.equal(s.mode, 'netflix');
  assert.equal(s.annotateLevel, 'B1');
  assert.equal(s.targetLang, MS.DEFAULT_SETTINGS.targetLang);
  assert.equal(s.fontScale, 1);
  assert.equal(s.bottomOffset, 10);
  assert.equal(s.enabled, false);
  assert.equal(s.prefsUpdatedAt, 12);
  assert.equal(s.styles.textColor, '#ff0000');
  assert.equal(s.styles.outlineEnabled, true);

  const ok = MS.mergeSettings({ mode: 'annotate', annotateLevel: 'C1', targetLang: 'ja', fontScale: 1.5, bottomOffset: 0, prefsUpdatedAt: 5 });
  assert.deepEqual([ok.mode, ok.annotateLevel, ok.targetLang, ok.fontScale, ok.bottomOffset], ['annotate', 'C1', 'ja', 1.5, 0]);
});

test('mergeSettings: a stored mergedMode (removed in 1.1.2) is dropped', () => {
  assert.equal('mergedMode' in MS.mergeSettings({ fontScale: 1.2, mergedMode: false }), false);
  assert.equal('mergedMode' in MS.mergeSettings({ prefsUpdatedAt: 0, mergedMode: true }), false);
});

test('storedSettings drops unchosen shared prefs, keeps chosen ones', () => {
  const unchosen = MS.storedSettings(MS.mergeSettings({ prefsUpdatedAt: 0, fontScale: 1.3 }));
  assert.equal('mode' in unchosen, false);
  assert.equal('annotateLevel' in unchosen, false);
  assert.equal('targetLang' in unchosen, false);
  assert.equal(unchosen.fontScale, 1.3);
  const chosen = MS.storedSettings(MS.mergeSettings({ mode: 'translate', prefsUpdatedAt: 99 }));
  assert.equal(chosen.mode, 'translate');
  assert.equal(chosen.prefsUpdatedAt, 99);
  assert.deepEqual(MS.prefsOf(chosen), { mode: 'translate', targetLang: chosen.targetLang, annotateLevel: 'B1', updatedAt: 99 });
});

test('reconcilePrefs: newest updatedAt wins', () => {
  const local = MS.mergeSettings({ mode: 'netflix', targetLang: 'ja', annotateLevel: 'B1', prefsUpdatedAt: 100 });
  const remoteNewer = MS.reconcilePrefs(local, { mode: 'annotate', annotateLevel: 'C1', updatedAt: 200 });
  assert.equal(remoteNewer.push, false);
  assert.equal(remoteNewer.adopt.mode, 'annotate');
  assert.equal(remoteNewer.adopt.annotateLevel, 'C1');
  assert.equal(remoteNewer.adopt.targetLang, 'ja', 'field absent remotely keeps local value');
  assert.equal(remoteNewer.adopt.prefsUpdatedAt, 200);

  assert.deepEqual(MS.reconcilePrefs(local, { mode: 'translate', updatedAt: 50 }), { adopt: null, push: true });
  assert.deepEqual(MS.reconcilePrefs(local, { mode: 'translate', updatedAt: 100 }), { adopt: null, push: false });
  assert.deepEqual(MS.reconcilePrefs(local, null), { adopt: null, push: true });
  assert.deepEqual(MS.reconcilePrefs(MS.mergeSettings(null), null), { adopt: null, push: false });
  const bad = MS.reconcilePrefs(local, { mode: 'bogus', updatedAt: 300 });
  assert.equal(bad.adopt.mode, 'netflix', 'invalid remote mode is normalized');
});

// ---------------------------------------------------------------------------
// Cache keys & error text
// ---------------------------------------------------------------------------
test('cache keys share the ms: prefix', () => {
  assert.equal(MS.cacheGroup('81234', 'zh-TW', 'en'), '81234:zh-TW:en');
  assert.equal(MS.cacheGroup('81234', 'zh-TW', ''), '81234:zh-TW:unknown');
  assert.equal(MS.translateKey('81234', 'zh-TW', 'en'), 'ms:81234:zh-TW:en');
  assert.equal(MS.glossaryKey('81234', 'zh-TW', 'en'), 'ms:gl:81234:zh-TW:en');
  assert.equal(MS.annotateKey('81234', 'zh-TW', null), 'ms:an:81234:zh-TW:unknown');
  for (const k of [MS.GLOSSARY_PREFIX, MS.ANNOTATE_PREFIX]) assert.ok(k.startsWith(MS.CACHE_PREFIX));
});

test('errorText: known codes use Chrome copy, unknown codes are wrapped', () => {
  assert.equal(MS.errorText('auth-failed'), MS.ERROR_TEXT['auth-failed']);
  assert.match(MS.errorText('engine-not-ready'), /Chrome 工具列/);
  assert.equal(MS.errorText('weird-code'), '出了點問題（weird-code）');
  assert.equal(MS.errorText(''), '出了點問題（unknown）');
  for (const text of Object.values(MS.ERROR_TEXT)) {
    assert.doesNotMatch(text, /Safari|MultiSub App/, 'no Safari-era copy: ' + text);
  }
});

// ---------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------
test('supportedLanguageFor agrees with MSLang.supportedLanguage', () => {
  for (const tag of ['zh-TW', 'zh-CN', 'zh-Hant-HK', 'zh-Hans-HK', 'yue-Hans-CN', 'yue', 'wuu', 'pt-BR', 'es-419', 'ja-JP', 'ru', '', 'en_US', 'zh-u-ca-chinese']) {
    assert.equal(MS.supportedLanguageFor(tag), Lang.supportedLanguage(tag) || '', tag);
  }
  assert.equal(MS.defaultTargetLang(['ru']), 'zh-TW');
  assert.equal(MS.defaultTargetLang('pt-BR'), 'pt');
});

test('normalizeBcp47 / sameLanguage / languageName', () => {
  assert.ok(MS.sameLanguage('zh-Hant', 'zh-TW'));
  assert.ok(MS.sameLanguage('zh-Hans', 'zh-CN'));
  assert.ok(!MS.sameLanguage('zh-Hant', 'zh-CN'));
  assert.ok(MS.sameLanguage('pt-BR', 'pt'));
  assert.ok(!MS.sameLanguage('', ''));
  assert.equal(MS.languageName('zh-Hant'), '繁體中文');
  assert.equal(MS.languageName('es-419'), '西班牙文');
  assert.equal(MS.languageName('xx'), 'xx');
});

// ---------------------------------------------------------------------------
// Annotation matching parity with prompts.termOccurs
// ---------------------------------------------------------------------------
test('findTerm agrees with Prompts.termOccurs', () => {
  const cases = [
    ['keys', 'The monkeys stole my keys.'],
    ['keys', 'The monkeys.'],
    ["can't", 'I can’t go'],
    ['figure out', 'figure\nout'],
    ['承認', '她承認了'],
    ['café', 'the café'],
    ['run', 'running']
  ];
  for (const [term, line] of cases) {
    assert.equal(MS.findTerm(line, term) != null, Prompts.termOccurs(term, line), term + ' in ' + line);
  }
  assert.deepEqual(MS.findTerm('The monkeys stole my keys.', 'keys'), [21, 25]);
});

test('matchAnnotations builds ordered segments; longer match wins ties', () => {
  const segs = MS.matchAnnotations('We must come up with a plan.', [
    { term: 'come', gloss: '來' }, { term: 'come up with', gloss: '想出' }, { term: 'plan', gloss: '計畫' }, { term: 'zebra', gloss: '斑馬' }
  ]);
  assert.deepEqual(segs, [
    { text: 'We must ' }, { text: 'come up with', gloss: '想出' }, { text: ' a ' }, { text: 'plan', gloss: '計畫' }, { text: '.' }
  ]);
  assert.deepEqual(MS.matchAnnotations('', [{ term: 'a', gloss: 'b' }]), []);
  assert.deepEqual(MS.matchAnnotations('abc', null), [{ text: 'abc' }]);
});

test('module constants and hosted helpers', () => {
  assert.ok(Object.isFrozen(MS));
  assert.deepEqual(MS.MODES.map((m) => m.id), ['netflix', 'translate', 'annotate']);
  assert.deepEqual(MS.MODES.map((m) => m.short), ['Netflix 字幕', 'AI 翻譯', '生字標註']);
  assert.deepEqual(MS.LEVELS.map((l) => l.id), ['A2', 'B1', 'B2', 'C1']);
  assert.equal(MS.LANGUAGES.length, 12);
  assert.deepEqual(MS.NETFLIX_ORIGINS, ['*://*.netflix.com/*']);
  assert.equal(MS.HOSTED_API_BASE, 'https://multisub-api.ncchen99.workers.dev');
  assert.equal(MS.SUPPORT_URL, 'https://buymeacoffee.com/ncchen');
  assert.ok(MS.ERROR_TEXT['quota-exceeded']);
  assert.ok(MS.FATAL_CODES.includes('quota-exceeded'));
  assert.equal(MS.errorText('region-unsupported'), '此地區不支援免費 AI，請改用自備金鑰');
  assert.ok(MS.FATAL_CODES.includes('region-unsupported'));
  const sig = MS.collectDeviceSignals();
  assert.equal(typeof sig, 'object');
  assert.equal(typeof sig.hasWindowSignals, 'boolean');
});

// ---------------------------------------------------------------------------
// outlineShadow
// ---------------------------------------------------------------------------
test('outlineShadow: soft is blurred layers in em in the outline colour, no hard offsets', () => {
  const soft = MS.outlineShadow(true, '#102030', 'soft');
  const layers = soft.split(/,\s*(?=0 )/);
  assert.ok(layers.length >= 3, soft);
  for (const layer of layers) {
    assert.match(layer, /^0 [\d.]+(em)? [\d.]+em rgba\(16, 32, 48, [\d.]+\)$/, layer);
  }
  assert.doesNotMatch(soft, /px/);
  // Anything that isn't 'hard' is the soft default, including a missing value.
  assert.equal(MS.outlineShadow(true, '#102030'), soft);
  assert.equal(MS.outlineShadow(true, '#102030', 'glow'), soft);
});

test('outlineShadow: hard is the crisp 1px outline, none when switched off', () => {
  assert.equal(MS.outlineShadow(true, '#000000', 'hard'), '-1px -1px 0 #000000, 1px -1px 0 #000000, -1px 1px 0 #000000, 1px 1px 0 #000000');
  assert.equal(MS.outlineShadow(false, '#000000', 'soft'), 'none');
  assert.equal(MS.outlineShadow(false, '#000000', 'hard'), 'none');
});

test('DEFAULT_STYLES: no box behind the text and a soft outline, like Netflix', () => {
  assert.equal(MS.DEFAULT_STYLES.backgroundOpacity, 0);
  assert.equal(MS.DEFAULT_STYLES.outlineStyle, 'soft');
  assert.equal(MS.DEFAULT_STYLES.outlineEnabled, true);
});

// ---------------------------------------------------------------------------
// pickSpeechVoice (生詞本 pronunciation)
// ---------------------------------------------------------------------------
const MAC_VOICES = [
  { name: 'Albert', lang: 'en-US', localService: true },
  { name: 'Bad News', lang: 'en-US', localService: true },
  { name: 'Eddy (English (US))', lang: 'en-US', localService: true },
  { name: 'Samantha', lang: 'en-US', localService: true, default: true },
  { name: 'Daniel', lang: 'en-GB', localService: true },
  { name: 'Ava (Premium)', lang: 'en-US', localService: true },
  { name: 'Google US English', lang: 'en-US', localService: false },
  { name: 'Google UK English Female', lang: 'en-GB', localService: false },
  { name: 'Mei-Jia', lang: 'zh-TW', localService: true }
];

test('pickSpeechVoice: a Premium voice beats Google and plain voices; never a novelty voice', () => {
  assert.equal(MS.pickSpeechVoice(MAC_VOICES, 'en-US').name, 'Ava (Premium)');
  const noPremium = MAC_VOICES.filter((v) => !/Premium/.test(v.name));
  assert.equal(MS.pickSpeechVoice(noPremium, 'en-US').name, 'Google US English');
  const plain = noPremium.filter((v) => !/^Google/.test(v.name));
  assert.equal(MS.pickSpeechVoice(plain, 'en-US').name, 'Samantha', 'not Albert, Bad News or Eddy');
  const onlyNovelty = MAC_VOICES.filter((v) => ['Albert', 'Bad News', 'Eddy (English (US))'].includes(v.name));
  assert.equal(MS.pickSpeechVoice(onlyNovelty, 'en-US'), null);
});

test('pickSpeechVoice: exact accent first, then any English; underscores and case in lang are fine', () => {
  assert.equal(MS.pickSpeechVoice(MAC_VOICES, 'en-GB').name, 'Google UK English Female');
  assert.equal(MS.pickSpeechVoice(MAC_VOICES.filter((v) => !/^Google/.test(v.name)), 'en-GB').name, 'Daniel');
  assert.equal(MS.pickSpeechVoice([{ name: 'Karen', lang: 'en_AU' }, { name: 'Mei-Jia', lang: 'zh-TW' }], 'en-GB').name, 'Karen');
  assert.equal(MS.pickSpeechVoice([{ name: 'Mei-Jia', lang: 'zh-TW' }], 'en-US'), null);
  assert.equal(MS.pickSpeechVoice([], 'en-US'), null);
  assert.equal(MS.pickSpeechVoice(undefined, 'en-US'), null);
  // Windows Edge neural voices
  const edge = [{ name: 'Microsoft David - English (United States)', lang: 'en-US' },
    { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' }];
  assert.match(MS.pickSpeechVoice(edge, 'en-US').name, /Aria/);
});

test('isNaturalVoice / isNoveltyVoice', () => {
  assert.equal(MS.isNaturalVoice({ name: 'Ava (Enhanced)' }), true);
  assert.equal(MS.isNaturalVoice({ name: 'Ava (優質)' }), true);
  assert.equal(MS.isNaturalVoice({ name: 'Zoe (高品質)' }), true);
  assert.equal(MS.isNaturalVoice({ name: 'Google US English' }), true);
  assert.equal(MS.isNaturalVoice({ name: 'Samantha' }), false);
  assert.equal(MS.isNoveltyVoice({ name: 'Grandma (English (US))' }), true);
  assert.equal(MS.isNoveltyVoice({ name: 'Eddy (英文（美國）)' }), true);
  assert.equal(MS.isNoveltyVoice({ name: 'Samantha' }), false);
  // Localized macOS Premium/Enhanced voice still beats Google cloud voice.
  assert.equal(
    MS.pickSpeechVoice([
      { name: 'Google US English', lang: 'en-US' },
      { name: 'Ava (優質)', lang: 'en-US' }
    ], 'en-US').name,
    'Ava (優質)'
  );
});
