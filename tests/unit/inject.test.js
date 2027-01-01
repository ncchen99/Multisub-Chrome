'use strict';
// inject.js's subtitle parsers, run in Node (tests/unit/inject-parsers.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const MS = require('../../extension/shared.js');
const { loadInjectParsers } = require('./inject-parsers.js');

const EXT = process.env.EXT || path.join(__dirname, '..', '..', 'extension');
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const P = loadInjectParsers(EXT);
// Objects from another realm (the vm the parsers run in): compare via JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------------------
// Same-time cues: when a file has one cue per positioned line, the lower line
// may come first. They must merge top to bottom, or the bilingual overlay
// shows all four lines (2 original + 2 second language) upside down.
// ---------------------------------------------------------------------------
const VTT_HEAD = 'WEBVTT\n\n';
const vttCue = (n, a, b, line, text) =>
  n + '\n' + a + ' --> ' + b + ' position:50.00%,middle align:middle size:80.00%' + (line ? ' line:' + line : '') + '\n' + text + '\n\n';
const ttml = (regions, body) => '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling" ttp:tickRate="10000000">\n' +
  '<head><layout>' + regions + '</layout></head>\n<body>' + body + '</body></tt>';
const texts = (cues) => plain(cues).map((c) => c.text);
const timed = (cues) => plain(cues).map((c) => ({ start: c.start, end: c.end, text: c.text }));

test('WebVTT: same-time cues listed bottom-first merge top to bottom by line:%', () => {
  const vtt = VTT_HEAD +
    vttCue(1, '00:00:05.000', '00:00:08.000', '84.67%', '&lrm;-No, I swear.') +
    vttCue(2, '00:00:05.000', '00:00:08.000', '79.33%', '&lrm;-Did you touch the machine?');
  assert.deepEqual(timed(P.parseWebVTT(vtt)), [{ start: 5, end: 8, text: '-Did you touch the machine?\n-No, I swear.' }]);
});

test('WebVTT: three stacked lines, any file order, come out top to bottom', () => {
  const vtt = VTT_HEAD +
    vttCue(1, '00:00:01.000', '00:00:03.000', '74%', 'two') +
    vttCue(2, '00:00:01.000', '00:00:03.000', '84%', 'three') +
    vttCue(3, '00:00:01.000', '00:00:03.000', '64%', 'one');
  assert.deepEqual(texts(P.parseWebVTT(vtt)), ['one\ntwo\nthree']);
});

test('WebVTT: line numbers (negative from the bottom) order the same way', () => {
  const vtt = VTT_HEAD +
    vttCue(1, '00:00:01.000', '00:00:03.000', '-1', 'lower') +
    vttCue(2, '00:00:01.000', '00:00:03.000', '-2', 'upper');
  assert.deepEqual(texts(P.parseWebVTT(vtt)), ['upper\nlower']);
});

test('WebVTT: same-time cues without a line setting keep the file order', () => {
  const vtt = VTT_HEAD + vttCue(1, '00:00:01.000', '00:00:03.000', null, 'first') +
    vttCue(2, '00:00:01.000', '00:00:03.000', null, 'second') +
    vttCue(3, '00:00:04.000', '00:00:05.000', '84%', 'a') + vttCue(4, '00:00:04.000', '00:00:05.000', null, 'b');
  assert.deepEqual(texts(P.parseWebVTT(vtt)), ['first\nsecond', 'a\nb']);
});

test('WebVTT: a single two-line cue and consecutive cues are unchanged', () => {
  const vtt = VTT_HEAD + vttCue(1, '00:00:01.000', '00:00:03.000', '79.33%', 'Nobody understands\nthe instructions.') +
    vttCue(2, '00:00:04.000', '00:00:05.000', '84.67%', 'Stay calm.');
  assert.deepEqual(timed(P.parseWebVTT(vtt)), [
    { start: 1, end: 3, text: 'Nobody understands\nthe instructions.' }, { start: 4, end: 5, text: 'Stay calm.' }]);
});

test('WebVTT: a duplicate same-time cue is still dropped', () => {
  const vtt = VTT_HEAD + vttCue(1, '00:00:01.000', '00:00:03.000', '84%', 'Hi.') + vttCue(2, '00:00:01.000', '00:00:03.000', '79%', 'Hi.');
  assert.deepEqual(texts(P.parseWebVTT(vtt)), ['Hi.']);
});

test('TTML: same-time <p>s in separate regions, lower region first, merge top to bottom', () => {
  const regions = '<region xml:id="bottom" tts:origin="10% 80%" tts:extent="80% 10%" tts:displayAlign="after"/>' +
    '<region xml:id="top" tts:origin="10% 70%" tts:extent="80% 10%" tts:displayAlign="after"/>';
  const body = '<div><p begin="50000000t" end="80000000t" region="bottom">－我發誓沒有。</p>' +
    '<p begin="50000000t" end="80000000t" region="top">－你碰了機器嗎？</p></div>';
  assert.deepEqual(timed(P.parseTTML(ttml(regions, body))), [{ start: 5, end: 8, text: '－你碰了機器嗎？\n－我發誓沒有。' }]);
});

test('TTML: displayAlign and extent decide where a region\'s text sits', () => {
  // Same origin; "after" puts the text at the region's bottom edge, below
  // the "before" region's text.
  const regions = '<region xml:id="low" tts:origin="10% 10%" tts:extent="80% 80%" tts:displayAlign="after"/>' +
    '<region xml:id="high" tts:origin="10% 10%" tts:extent="80% 80%" tts:displayAlign="before"/>';
  const body = '<div><p begin="1s" end="2s" region="low">下</p><p begin="1s" end="2s" region="high">上</p></div>';
  assert.deepEqual(texts(P.parseTTML(ttml(regions, body))), ['上\n下']);
});

test('TTML: a <p> without its own region takes its <div>\'s', () => {
  const regions = '<region xml:id="r80" tts:origin="10% 80%"/><region xml:id="r70" tts:origin="10% 70%"/>';
  const body = '<div region="r80"><p begin="1s" end="2s">lower</p></div><div region="r70"><p begin="1s" end="2s">upper</p></div>';
  assert.deepEqual(texts(P.parseTTML(ttml(regions, body))), ['upper\nlower']);
});

test('TTML: same region, or no region, keeps document order; <br/> lines unchanged', () => {
  const regions = '<region xml:id="r" tts:origin="10% 80%"/>';
  const body = '<div><p begin="1s" end="2s" region="r">一</p><p begin="1s" end="2s" region="r">二</p>' +
    '<p begin="3s" end="4s">甲</p><p begin="3s" end="4s">乙</p>' +
    '<p begin="5s" end="6s" region="r">沒有人看得懂<br/>這些說明。</p></div>';
  assert.deepEqual(texts(P.parseTTML(ttml(regions, body))), ['一\n二', '甲\n乙', '沒有人看得懂\n這些說明。']);
});

// What real files look like: public samples of Netflix's own WebVTT and DFXP
// (11,000+ cues looked at in review). Their WebVTT had one cue per subtitle,
// every one with a line:N%; older DFXP has one <p> per line, with the
// position on the <p> and none on its region.
const pair = (a, b) => `<div><p begin="1s" end="2s" ${a}>下</p><p begin="1s" end="2s" ${b}>上</p></div>`;
const doc = (attrs, head, body) => '<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ' +
  `xmlns:tts="http://www.w3.org/ns/ttml#styling" ${attrs}><head>${head}</head><body>${body}</body></tt>`;
const TTML_CASES = {
  'tts:origin on the <p>, its region without one (dfxp-ls-sdh)': doc('ttp:cellResolution="40 19" tts:extent="640px 480px"',
    '<layout><region xml:id="a"><style tts:displayAlign="center"/></region><region xml:id="b"><style tts:displayAlign="center"/></region></layout>',
    pair('region="b" tts:extent="60% 5.33%" tts:origin="17.5% 84.62%"', 'region="a" tts:extent="60% 5.33%" tts:origin="10% 79.29%"')),
  'tts:origin on the <p>, a region the file never defines (simplesdh)': doc('', '', pair('region="r" tts:origin="10% 84.67%"', 'region="r" tts:origin="10% 79.34%"')),
  'region position in nested <style>s': doc('', '<layout><region xml:id="a"><style tts:origin="10% 80%"/></region><region xml:id="b"><style tts:origin="10% 70%"/></region></layout>', pair('region="a"', 'region="b"')),
  'region position through style="id"': doc('', '<styling><style xml:id="s1" tts:origin="10% 80%"/><style xml:id="s2" style="s3"/><style xml:id="s3" tts:origin="10% 70%"/></styling><layout><region xml:id="a" style="s1"/><region xml:id="b" style="s2"/></layout>', pair('region="a"', 'region="b"')),
  'displayAlign on the region, the rest in <initial> (imsc1.1)': doc('', '<styling><initial tts:displayAlign="after" tts:extent="80% 80%" tts:origin="10% 10%"/></styling><layout><region xml:id="a"/><region xml:id="b" tts:displayAlign="before"/></layout>', pair('region="a"', 'region="b"')),
  'displayAlign on the region, origin and extent on the <p>': doc('', '<layout><region xml:id="a" tts:displayAlign="after"/><region xml:id="b" tts:displayAlign="before"/></layout>', pair('region="a" tts:origin="10% 10%" tts:extent="80% 80%"', 'region="b" tts:origin="10% 10%" tts:extent="80% 80%"')),
  'tts:origin on the <div>': doc('', '', '<div tts:origin="10% 80%"><p begin="1s" end="2s">下</p></div><div tts:origin="10% 70%"><p begin="1s" end="2s">上</p></div>'),
  'region on the <body>, another on one <p>': doc('', '<layout><region xml:id="bottom" tts:displayAlign="after" tts:origin="10% 50%" tts:extent="80% 40%"/><region xml:id="top" tts:displayAlign="before" tts:origin="10% 10%" tts:extent="80% 40%"/></layout>', pair('', 'region="top"')).replace('<body>', '<body region="bottom">'),
  'px against %': doc('tts:extent="640px 480px"', '<layout><region xml:id="a" tts:origin="10% 85%"/><region xml:id="b" tts:origin="64px 336px"/></layout>', pair('region="a"', 'region="b"')),
  'cells against %': doc('ttp:cellResolution="40 19"', '<layout><region xml:id="a" tts:origin="4c 16c"/><region xml:id="b" tts:origin="10% 60%"/></layout>', pair('region="a"', 'region="b"')),
  'one <p> placed at the top, the other nowhere': doc('', '<layout><region xml:id="b" tts:origin="10% 10%"/></layout>', pair('', 'region="b"')),
  'other namespace prefixes, on elements too': '<tt:tt xmlns:tt="http://www.w3.org/ns/ttml" xmlns:s="http://www.w3.org/ns/ttml#styling"><tt:head><tt:layout><tt:region xml:id="a" s:origin="10% 80%"/><tt:region xml:id="b" s:origin="10% 70%"/></tt:layout></tt:head><tt:body><tt:div>' +
    '<tt:p begin="1s" end="2s" region="a">下</tt:p><tt:p begin="1s" end="2s" region="b">上</tt:p></tt:div></tt:body></tt:tt>',
  'the 2006 TTML namespace': doc('', '', pair('tts:origin="10% 84%"', 'tts:origin="10% 79%"')).replace(/w3\.org\/ns\/ttml/g, 'w3.org/2006/10/ttaf1')
};
for (const name of Object.keys(TTML_CASES)) {
  test('TTML: ' + name, () => assert.deepEqual(texts(P.parseTTML(TTML_CASES[name])), ['上\n下']));
}

test('WebVTT: every way of writing line:, each pair listed bottom first', () => {
  const two = (a, b) => texts(P.parseWebVTT('WEBVTT\n\n00:01.000 --> 00:02.000 ' + a + '\n下\n\n00:01.000 --> 00:02.000 ' + b + '\n上\n'));
  const cases = [['line:-1', 'line:-2'], ['line:1', 'line:0'], ['line:-1', 'line:0'], ['line:90%,end', 'line:80%,end'],
    ['line:80%', 'line:80%,end'], ['line:80%,center', 'line:80%,end'], ['line:-1', 'line:79.33%'], ['line:84.67%', 'line:-3'],
    ['', 'line:10%'], ['line:auto', 'line:10%'], ['line:bogus', 'line:0'], ['align:middle\tline:84.67%', 'line:79.33%\talign:middle']];
  for (const [a, b] of cases) assert.deepEqual(two(a, b), ['上\n下'], JSON.stringify([a, b]));
  assert.deepEqual(two('line:auto', 'line:auto'), ['下\n上'], 'nothing to go by: file order');
});

test('WebVTT: a cue placed by a REGION', () => {
  const region = (id, y) => 'REGION\nid:' + id + '\nlines:2\nregionanchor:0%,100%\nviewportanchor:10%,' + y + '%\n\n';
  const vtt = 'WEBVTT\n\n' + region('low', 90) + region('high', 20) +
    '00:01.000 --> 00:02.000 region:low\n下\n\n00:01.000 --> 00:02.000 region:high\n上\n';
  assert.deepEqual(texts(P.parseWebVTT(vtt)), ['上\n下']);
});

test('merging drops repeated lines, never a short line that happens to occur in another', () => {
  const vtt = (a, b) => 'WEBVTT\n\n00:01.000 --> 00:02.000 line:79%\n' + a + '\n\n00:01.000 --> 00:02.000 line:84%\n' + b + '\n';
  assert.deepEqual(texts(P.parseWebVTT(vtt('-Oh no.', 'no'))), ['-Oh no.\nno']);
  assert.deepEqual(texts(P.parseWebVTT(vtt('好啊。', '好'))), ['好啊。\n好']);
  assert.deepEqual(texts(P.parseWebVTT(vtt('Hi.\nYou.', 'You.'))), ['Hi.\nYou.']);
});

test('cues carry `pos`, and `reordered` only where older versions had other lines', () => {
  const cue = (t, line, text) => t + ' line:' + line + '\n' + text + '\n\n';
  const a = '00:01.000 --> 00:02.000', b = '00:03.000 --> 00:04.000', c = '00:05.000 --> 00:06.000';
  const got = plain(P.parseWebVTT('WEBVTT\n\n' + cue(a, '84%', 'lower') + cue(a, '79%', 'upper') +
    cue(b, '79%', 'one') + cue(b, '84%', 'two') + cue(c, '10%', 'single') + '00:07.000 --> 00:08.000\nunplaced\n'));
  assert.deepEqual(got, [
    { start: 1, end: 2, text: 'upper\nlower', pos: 79, reordered: true },
    { start: 3, end: 4, text: 'one\ntwo', pos: 79 },
    { start: 5, end: 6, text: 'single', pos: 10 },
    { start: 7, end: 8, text: 'unplaced' }
  ]);
});

test('fixtures: the dialogue tracks parse top to bottom and pair up four lines at a time', () => {
  const en = P.parseWebVTT(fs.readFileSync(path.join(FIXTURES, 'dialogue', 'en.vtt'), 'utf8'));
  const zh = P.parseTTML(fs.readFileSync(path.join(FIXTURES, 'dialogue', 'zh-Hant.dfxp'), 'utf8'));
  assert.deepEqual(texts(en), ['Welcome back to the laboratory.', '-Did you touch the machine?\n-No, I swear.',
    'Nobody understands\nthe instructions.', 'Stay calm.']);
  assert.deepEqual(texts(zh), ['歡迎回到實驗室。', '－你碰了機器嗎？\n－我發誓沒有。', '沒有人看得懂\n這些說明。', '保持冷靜。']);
  // netflix mode: the Chinese line under the English one, both top to bottom.
  const snapped = MS.snapSecondCues(en, zh);
  const i = MS.findCueIndex(en, 6);
  const k = MS.findCueIndex(snapped, 6);
  assert.deepEqual([...en[i].text.split('\n'), ...snapped[k].text.split('\n')],
    ['-Did you touch the machine?', '-No, I swear.', '－你碰了機器嗎？', '－我發誓沒有。']);
  // translate mode: the official line the AI gets as its reference is in order too.
  assert.equal(MS.alignCues(en, zh)[1], '－你碰了機器嗎？\n－我發誓沒有。');
});

test('fixtures: the single-line tracks parse exactly as before', () => {
  const en = P.parseWebVTT(fs.readFileSync(path.join(FIXTURES, 'en.vtt'), 'utf8'));
  const zh = P.parseTTML(fs.readFileSync(path.join(FIXTURES, 'zh-Hant.dfxp'), 'utf8'));
  assert.deepEqual(texts(en), ['Welcome back to the laboratory.', 'Everything depends on this experiment.',
    'Nobody understands\nthe instructions.', 'Stay calm.', "Don't touch anything."]);
  assert.deepEqual(texts(zh), ['歡迎回到實驗室。', '一切都取決於這個實驗。', '沒有人看得懂\n這些說明。', '保持冷靜。', '什麼都別碰。']);
});

