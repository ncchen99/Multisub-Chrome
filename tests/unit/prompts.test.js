'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../extension/lib/prompts.js');

const ZH = 'Traditional Chinese (Taiwan)';

// ---------------------------------------------------------------------------
// Translation prompts
// ---------------------------------------------------------------------------
test('systemPrompt names the language and the speaker-tag convention', () => {
  const s = P.systemPrompt(ZH);
  assert.match(s, /^You are a professional subtitle translator\. Translate movie\/TV subtitles into Traditional Chinese \(Taiwan\)\./);
  assert.match(s, /\[托賓\] 你真的覺得那台舊鍋爐鬧鬼嗎？/);
  assert.match(s, /Output ONLY the translation/);
});

test('singlePrompt with and without reference / glossary', () => {
  assert.equal(P.singlePrompt('Hi.', ZH, null, null), 'Translate this subtitle line into ' + ZH + ':\n\nHi.');
  const withRef = P.singlePrompt('Hi.', ZH, '嗨。', null);
  assert.match(withRef, /\n\n\[Official\] The official .* subtitle for this moment — match its names\/proper nouns only, don't copy its phrasing: 嗨。$/);
  assert.equal(P.singlePrompt('Hi.', ZH, '', null), P.singlePrompt('Hi.', ZH, null, null), 'empty reference ignored');
  const withGloss = P.singlePrompt('Hi Mike.', ZH, null, 'GLOSSARY');
  assert.ok(withGloss.startsWith('GLOSSARY\n\nTranslate this subtitle line'));
});

test('batchPrompt numbers lines, flattens line breaks, and adds [Official] only where present', () => {
  const p = P.batchPrompt(['Hello.', 'Line one\nline two', 'Bye.'], ZH, ['哈囉。', null, ''], null);
  assert.match(p, /^Translate the following 3 subtitle lines into Traditional Chinese \(Taiwan\)\. /);
  assert.match(p, /Reply with exactly 3 numbered lines/);
  assert.match(p, /Some lines are followed by an \[Official\] line/);
  assert.ok(p.endsWith('\n\n1. Hello.\n   [Official] 哈囉。\n2. Line one / line two\n3. Bye.'));
  const noRef = P.batchPrompt(['a', 'b'], ZH, [null, null], null);
  assert.doesNotMatch(noRef, /\[Official\]/);
  const glossed = P.batchPrompt(['a', 'b'], ZH, null, 'G');
  assert.ok(glossed.startsWith('G\n\nTranslate the following 2'));
});

test('glossaryBlock sorts terms and returns null for nothing', () => {
  assert.equal(P.glossaryBlock(null, ZH), null);
  assert.equal(P.glossaryBlock({}, ZH), null);
  const b = P.glossaryBlock({ Mike: '麥克', Eleven: '小十一', Dustin: '達斯汀' }, ZH);
  assert.ok(b.startsWith('Established ' + ZH + ' translations for names/terms in this episode'));
  assert.ok(b.endsWith('\nDustin → 達斯汀\nEleven → 小十一\nMike → 麥克'));
});

test('cleanLine trims whitespace and newlines', () => {
  assert.equal(P.cleanLine('\n  你好。 \n'), '你好。');
});

// ---------------------------------------------------------------------------
// parseNumbered
// ---------------------------------------------------------------------------
test('parseNumbered: basic, with preamble and assorted numbering styles', () => {
  assert.deepEqual(P.parseNumbered('1. 你好\n2. 世界', 2), ['你好', '世界']);
  assert.deepEqual(P.parseNumbered('Here are the translations:\n\n  1) 一\n2、二\n3.三  \n', 3), ['一', '二', '三']);
  assert.deepEqual(P.parseNumbered('', 0), []);
});

test('parseNumbered: " / " and fullwidth ／ become line breaks', () => {
  assert.deepEqual(P.parseNumbered('1. 第一行 / 第二行\n2. 甲／乙\n3. 丙 ／ 丁\n4. and/or', 4),
    ['第一行\n第二行', '甲\n乙', '丙\n丁', 'and/or']);
});

test('parseNumbered: an unnumbered continuation line belongs to the item above (real Claude output)', () => {
  // Captured from claude-haiku-5-5 for the en.vtt fixture: the two-row cue
  // came back with its second row on its own line.
  const real = '1. 歡迎回到實驗室。\n2. 一切都要看這次實驗的結果。\n3. 沒有人看得懂\n這些說明。\n4. 保持冷靜。\n5. 什麼都別碰。\n6. 我們得查出是誰弄壞了機器。';
  assert.deepEqual(P.parseNumbered(real, 6), [
    '歡迎回到實驗室。', '一切都要看這次實驗的結果。', '沒有人看得懂\n這些說明。', '保持冷靜。', '什麼都別碰。', '我們得查出是誰弄壞了機器。'
  ]);
  assert.deepEqual(P.parseNumbered('1. a\n   b / c\n2. d', 2), ['a\nb\nc', 'd'], 'indented continuation, with " / " inside');
  assert.deepEqual(P.parseNumbered('1.\n甲\n2. 乙', 2), ['甲', '乙'], 'number alone, text on the next line');
});

test('parseNumbered: a blank line ends an item; preamble and trailing prose are ignored', () => {
  assert.deepEqual(P.parseNumbered('Sure, here you go:\n1. 甲\n2. 乙\n\nLet me know if you need changes.', 2), ['甲', '乙']);
  assert.deepEqual(P.parseNumbered('1. 甲\n\n2. 乙\n   \n', 2), ['甲', '乙']);
  assert.deepEqual(P.parseNumbered('1. 甲\n9. out of range\nstray\n2. 乙', 2), ['甲', '乙'], 'continuation of an ignored item is ignored');
  assert.deepEqual(P.parseNumbered('1. first\n1. dup\nmore\n2. two', 2), ['first', 'two'], 'continuation of a duplicate is ignored');
});

test('parseNumbered: out-of-range numbers ignored, first duplicate wins', () => {
  assert.deepEqual(P.parseNumbered('0. zero\n1. one\n2. two\n3. three\n1. again', 2), ['one', 'two']);
});

test('parseNumbered: incomplete output is null', () => {
  assert.equal(P.parseNumbered('1. one\n3. three', 3), null);
  assert.equal(P.parseNumbered('just prose', 1), null);
  assert.equal(P.parseNumbered('1. one', 2), null);
});

// ---------------------------------------------------------------------------
// Glossary
// ---------------------------------------------------------------------------
test('glossary prompts', () => {
  assert.match(P.glossarySystemPrompt(ZH), /Output ONLY a JSON array like \[\{"term":"Mike","translation":"麥克"\}\]/);
  const p = P.glossaryExtractionPrompt([{ source: 'Hi Mike.', reference: '嗨麥克。' }, { source: 'a\nb', reference: '甲\n乙' }], ZH);
  assert.ok(p.endsWith('\n1. Hi Mike.\n   official: 嗨麥克。\n2. a / b\n   official: 甲 / 乙'));
});

test('parseGlossaryJSON: plain, fenced, trims, skips bad entries', () => {
  assert.deepEqual(P.parseGlossaryJSON('[{"term":"Mike","translation":"麥克"}]'), { Mike: '麥克' });
  assert.deepEqual(P.parseGlossaryJSON('```json\n[{"term":" Hawkins ","translation":" 霍金斯 "},{"term":"","translation":"x"},{"term":"X","translation":5},{"term":"Y"}]\n```'), { Hawkins: '霍金斯' });
  assert.deepEqual(P.parseGlossaryJSON('```\n[]\n```'), {});
  assert.deepEqual(P.parseGlossaryJSON('not json'), {});
  assert.deepEqual(P.parseGlossaryJSON('[1,2]'), {});
  assert.deepEqual(P.parseGlossaryJSON('{"term":"a","translation":"b"}'), {});
});

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------
test('vocab prompts', () => {
  const s = P.vocabSystemPrompt(ZH);
  assert.match(s, /its Traditional Chinese \(Taiwan\) translation/);
  assert.match(s, /Output ONLY a JSON array like:/);
  assert.equal(P.vocabExtractionPrompt(['a', 'b\nc']), 'Subtitle lines from this segment (for context only - extract vocabulary appearing in them):\n\n1. a\n2. b / c');
  assert.match(P.vocabRetrySuffix, /not valid JSON/);
});

test('parseVocabJSON: validates entries, uppercases CEFR, null for non-arrays', () => {
  const good = { word: 'Reluctant', lemma: 'reluctant', pos: 'adjective', cefr: 'b2', definitionEn: 'unwilling', translation: '不情願的', example: 'He was reluctant to go.', exampleTranslation: '他不情願去。' };
  const out = P.parseVocabJSON('```json\n' + JSON.stringify([good,
    Object.assign({}, good, { word: '' }),
    Object.assign({}, good, { translation: '   ' }),
    Object.assign({}, good, { cefr: undefined }),
    Object.assign({}, good, { lemma: 'x', pos: '', example: '', exampleTranslation: '' })
  ]) + '\n```');
  assert.equal(out.length, 2);
  assert.equal(out[0].cefr, 'B2');
  assert.equal(out[0].word, 'Reluctant');
  assert.equal(out[1].pos, '', 'empty pos/example allowed');
  assert.deepEqual(P.parseVocabJSON('[]'), []);
  assert.equal(P.parseVocabJSON('nope'), null);
  assert.equal(P.parseVocabJSON('[1]'), null);
  assert.equal(P.parseVocabJSON('{"word":"x"}'), null);
});

// ---------------------------------------------------------------------------
// Annotate prompts
// ---------------------------------------------------------------------------
test('annotateSystemPrompt: article, level descriptor, gloss rule per target', () => {
  const zh = P.annotateSystemPrompt({ sourceLanguage: 'English', targetLanguage: ZH, targetLang: 'zh-TW', level: 'b1' });
  assert.match(zh, /^You help a B1 learner of English watch a show with English subtitles\./);
  assert.match(zh, /Learner level B1 — intermediate:/);
  assert.match(zh, /1–6 characters, a bare word or phrase \(no trailing 的 or 了\)/);
  assert.match(zh, /"Candidates" lists the single words/);
  assert.match(zh, /承認/);
  assert.match(zh, /At most 2 picks per line/);

  const a2 = P.annotateSystemPrompt({ sourceLanguage: 'English', targetLanguage: 'Japanese', targetLang: 'ja', level: 'A2', hasCandidates: false });
  assert.match(a2, /^You help an A2 learner/);
  assert.match(a2, /Learner level A2 — elementary/);
  assert.match(a2, /, 1–6 characters\. If the Official/);
  assert.doesNotMatch(a2, /Candidates/);
  assert.match(a2, /pick a single word only if it is clearly less common/);
  assert.match(a2, /切らす/);

  const es = P.annotateSystemPrompt({ sourceLanguage: 'English', targetLanguage: 'Spanish', targetLang: 'es', level: 'C1' });
  assert.match(es, /at most 3 words/);
  assert.match(es, /advanced:/);
  assert.match(es, /quedarse sin/);

  const cn = P.annotateSystemPrompt({ sourceLanguage: 'English', targetLanguage: 'Simplified Chinese', targetLang: 'zh-CN', level: 'B2' });
  assert.match(cn, /承认/);
  assert.match(cn, /upper-intermediate/);
  assert.match(P.annotateExample('vi'), /have none left/);
});

test('annotatePrompt: context, official lines, candidates', () => {
  const p = P.annotatePrompt({
    lines: ['She owned up to it.', 'Quit beating around\nthe bush.'],
    context: ['Earlier.', ''],
    reference: ['她承認了。', null],
    candidates: [['owned'], []],
    targetLanguage: ZH
  });
  assert.equal(p,
    'Earlier lines (context only, do not annotate):\n- Earlier.\n\n' +
    'Lines to annotate (with the official ' + ZH + ' subtitle shown at the same moment):\n' +
    '\n1. She owned up to it.\n   Official: 她承認了。\n   Candidates: owned' +
    '\n2. Quit beating around / the bush.\n   Candidates: —');
  const bare = P.annotatePrompt({ lines: ['x'], candidates: null, targetLanguage: ZH });
  assert.equal(bare, 'Lines to annotate:\n\n1. x');
});

// ---------------------------------------------------------------------------
// parseAnnotations
// ---------------------------------------------------------------------------
test('parseAnnotations groups by line number and drops malformed items', () => {
  const out = P.parseAnnotations('Sure! ```json\n' + JSON.stringify([
    { i: 1, term: 'audit', gloss: '稽核' },
    { i: '2', term: 'bush', gloss: '灌木' },
    { i: 3, term: 'x', gloss: 'y' }, // out of range
    { i: 0, term: 'x', gloss: 'y' },
    { i: 1.5, term: 'x', gloss: 'y' },
    { i: 1, term: 5, gloss: 'y' },
    { i: 2, term: 'z' },
    'junk',
    { i: true, term: 'owned up', gloss: '承認' } // Swift NSNumber quirk: true -> 1
  ]) + '```', 2);
  assert.deepEqual(out, [
    [{ term: 'audit', gloss: '稽核' }, { term: 'owned up', gloss: '承認' }],
    [{ term: 'bush', gloss: '灌木' }]
  ]);
  assert.deepEqual(P.parseAnnotations('[]', 2), [[], []]);
  assert.equal(P.parseAnnotations('no json here', 2), null);
  assert.equal(P.parseAnnotations('[{"i":1,', 2), null, 'truncated output');
});

// ---------------------------------------------------------------------------
// validateAnnotations
// ---------------------------------------------------------------------------
test('validateAnnotations: at most 2 per line, in order', () => {
  const line = 'The audit was meticulous and reluctant.';
  const out = P.validateAnnotations([[
    { term: 'audit', gloss: '稽核' }, { term: 'meticulous', gloss: '一絲不苟' }, { term: 'reluctant', gloss: '不情願' }
  ]], [line], 'zh-TW');
  assert.deepEqual(out, [[{ term: 'audit', gloss: '稽核' }, { term: 'meticulous', gloss: '一絲不苟' }]]);
});

test('validateAnnotations: drops gloss==term, long terms, missing terms, duplicates; trims', () => {
  const line = 'Figure it out, figure it OUT, and the monkeys ran off with the keys.';
  const out = P.validateAnnotations([[
    { term: 'keys', gloss: 'Keys' },
    { term: 'a b c d e f g', gloss: '太長' },
    { term: 'zebra', gloss: '斑馬' },
    { term: '  figure it out ', gloss: ' 弄清楚 ' },
    { term: 'FIGURE IT OUT', gloss: '弄懂' },
    { term: 'ran off with', gloss: '拿走' }
  ]], [line], 'zh-TW');
  assert.deepEqual(out, [[{ term: 'figure it out', gloss: '弄清楚' }, { term: 'ran off with', gloss: '拿走' }]]);
});

test('validateAnnotations: gloss length CJK (<=12 chars) vs non-CJK (<=4 words, <=40 chars)', () => {
  const line = 'An ominous omen.';
  const cjk = P.validateAnnotations([[
    { term: 'ominous', gloss: '一二三四五六七八九十一二三' }, // 13
    { term: 'omen', gloss: '一二三四五六七八九十一二' } // 12
  ]], [line], 'ja');
  assert.deepEqual(cjk, [[{ term: 'omen', gloss: '一二三四五六七八九十一二' }]]);

  const es = P.validateAnnotations([[
    { term: 'ominous', gloss: 'que da muy mala espina' }, // 5 words
    { term: 'omen', gloss: 'presagio' }
  ]], [line], 'es');
  assert.deepEqual(es, [[{ term: 'omen', gloss: 'presagio' }]]);

  const long = P.validateAnnotations([[{ term: 'omen', gloss: 'extraordinarilylongwordthatkeepsgoingonandon' }]], [line], 'fr');
  assert.deepEqual(long, [[]]);
  const fourWords = P.validateAnnotations([[{ term: 'omen', gloss: 'un très mauvais signe' }]], [line], 'fr');
  assert.equal(fourWords[0].length, 1);
});

test('validateAnnotations tolerates non-array input and missing lines', () => {
  assert.deepEqual(P.validateAnnotations(null, ['a', 'b'], 'zh-TW'), [[], []]);
  assert.deepEqual(P.validateAnnotations([[null, { term: 1 }]], ['a'], 'zh-TW'), [[]]);
});

// ---------------------------------------------------------------------------
// termOccurs
// ---------------------------------------------------------------------------
test('termOccurs: word boundaries for spaced scripts', () => {
  assert.ok(P.termOccurs('keys', 'Where are my keys?'));
  assert.ok(!P.termOccurs('keys', 'The monkeys are loose.'));
  assert.ok(!P.termOccurs('run', 'running'));
  assert.ok(P.termOccurs('Figure Out', 'we need to figure out this'));
  assert.ok(P.termOccurs('figure out', 'we need to figure\nout this'), 'line break counts as space');
  assert.ok(P.termOccurs('figure out', 'figure    out'), 'any run of whitespace');
  assert.ok(P.termOccurs('café', 'Meet me at the café.'));
  assert.ok(!P.termOccurs('caf', 'Meet me at the café.'), 'accented letter is a word char');
  assert.ok(P.termOccurs('C++', 'I love C++ a lot'));
  assert.ok(P.termOccurs('(sic)', 'he said (sic) twice'));
  assert.ok(!P.termOccurs('', 'anything'));
  assert.ok(!P.termOccurs('   ', 'anything'));
});

test("termOccurs: curly apostrophes match straight ones both ways", () => {
  assert.ok(P.termOccurs("can't", 'I can’t believe it.'));
  assert.ok(P.termOccurs('can’t', "I can't believe it."));
  assert.ok(P.termOccurs('‘em', "get 'em"));
});

test('termOccurs: CJK and other unspaced scripts are plain substrings', () => {
  assert.ok(P.termOccurs('承認', '她終於承認了。'));
  assert.ok(P.termOccurs('切らす', '醤油を切らした'.replace('した', 'す')));
  assert.ok(!P.termOccurs('否認', '她終於承認了。'));
  assert.ok(P.usesSpacedScript('Привет'));
  assert.ok(P.usesSpacedScript('Ωmega 42'));
  assert.ok(!P.usesSpacedScript('承認 ok'));
});

// ---------------------------------------------------------------------------
// extractJSONArray / stripFence
// ---------------------------------------------------------------------------
test('stripFence handles ```json and bare ``` fences', () => {
  assert.equal(P.stripFence('```json\n[1]\n```'), '[1]');
  assert.equal(P.stripFence('  ```\n[]\n```  '), '[]');
  assert.equal(P.stripFence('```json\n[1]'), '[1]', 'unclosed fence');
  assert.equal(P.stripFence('[2]'), '[2]');
});

test('extractJSONArray: whole text, fences, prose around it', () => {
  assert.deepEqual(P.extractJSONArray('[{"i":1}]'), [{ i: 1 }]);
  assert.deepEqual(P.extractJSONArray('```json\n[{"i":1}]\n```'), [{ i: 1 }]);
  assert.deepEqual(P.extractJSONArray('Here you go:\n[{"i":2,"term":"x"}]\nHope that helps!'), [{ i: 2, term: 'x' }]);
  assert.deepEqual(P.extractJSONArray('Nothing needs a gloss: []'), []);
  assert.deepEqual(P.extractJSONArray('[]'), []);
});

test('extractJSONArray: skips [1]-style false positives and arrays of plain values', () => {
  assert.deepEqual(P.extractJSONArray('See line [1] and [2, 3]: [{"i":1,"term":"a","gloss":"b"}]'), [{ i: 1, term: 'a', gloss: 'b' }]);
  assert.equal(P.extractJSONArray('[1] only'), null);
  assert.equal(P.extractJSONArray('["a","b"]'), null);
  assert.deepEqual(P.extractJSONArray('[1, {"a":1}]'), [1, { a: 1 }], 'mixed array with an object is accepted');
});

test('extractJSONArray: brackets and escaped quotes inside JSON strings', () => {
  const s = 'Note [x then: [{"term":"a]b","gloss":"[c"},{"term":"say \\"hi]\\"","gloss":"說嗨"}] end';
  assert.deepEqual(P.extractJSONArray(s), [{ term: 'a]b', gloss: '[c' }, { term: 'say "hi]"', gloss: '說嗨' }]);
  assert.deepEqual(P.extractJSONArray('[[{"i":1}]]'), [{ i: 1 }], 'nested: the inner array of objects');
  assert.equal(P.extractJSONArray('[{"i":1}'), null, 'unbalanced');
  assert.equal(P.extractJSONArray(''), null);
  assert.equal(P.extractJSONArray(null), null);
});

test('flatten joins line breaks with " / "', () => {
  assert.equal(P.flatten('a\nb\nc'), 'a / b / c');
  assert.equal(P.flatten(null), '');
});
