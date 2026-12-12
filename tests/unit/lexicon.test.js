'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readData } = require('./helpers.js');
const Lexicon = require('../../extension/lib/lexicon.js');

// The real bundled word lists, loaded exactly as the extension ships them.
const STOPWORDS = readData('stopwords-en.txt');
const CEFR = readData('cefr-wordlist-en.txt');

test.before(() => Lexicon.initFromText(STOPWORDS, CEFR));

test('real data files load: sizes and format', () => {
  assert.ok(Lexicon.isLoaded());
  assert.ok(Lexicon.stopwords.size > 100, 'stopwords: ' + Lexicon.stopwords.size);
  assert.ok(Lexicon.cefrWordlist.size > 5000, 'cefr: ' + Lexicon.cefrWordlist.size);
  for (const [word, level] of Lexicon.cefrWordlist) {
    assert.ok(Lexicon.levels.includes(level), word + ' -> ' + level);
    assert.equal(word, word.toLowerCase());
  }
  // comment/header lines are not words
  assert.equal(Lexicon.cefrWordlist.has('#'), false);
});

test('ensureLoaded via injected loader resolves once; failing loader can be retried', async () => {
  // Fresh copy of the module so its state is independent.
  delete require.cache[require.resolve('../../extension/lib/lexicon.js')];
  const L2 = require('../../extension/lib/lexicon.js');
  // module also writes globalThis.MSLexicon; restore it afterwards
  let calls = 0;
  await assert.rejects(L2.ensureLoaded(async () => { calls++; throw new Error('io'); }), /io/);
  assert.equal(L2.isLoaded(), false);
  await L2.ensureLoaded(async (name) => { calls++; return name === 'stopwords-en' ? 'the\nA\r\n' : 'cat\tA1\nzebra\tb2\nbad line\n'; });
  assert.ok(L2.isLoaded());
  assert.ok(L2.isStopword('THE'));
  assert.ok(L2.isStopword('a'), 'CRLF stripped and lowercased');
  assert.equal(L2.cefrLevel('zebras'), 'B2');
  const before = calls;
  await L2.ensureLoaded(async () => { calls++; return ''; });
  assert.equal(calls, before, 'second ensureLoaded does not reload');
  // Default Node loader reads extension/data from disk.
  delete require.cache[require.resolve('../../extension/lib/lexicon.js')];
  const L3 = require('../../extension/lib/lexicon.js');
  await L3.ensureLoaded();
  assert.equal(L3.cefrWordlist.size, Lexicon.cefrWordlist.size);
  globalThis.MSLexicon = Lexicon;
});

test('isStopword uses the real list, case-insensitive', () => {
  for (const w of ['the', 'The', 'YOU', 'a', 'this']) assert.ok(Lexicon.isStopword(w), w);
  for (const w of ['laboratory', 'reluctant', 'gonna']) assert.ok(!Lexicon.isStopword(w), w);
});

test('lemmaCandidates: irregular forms come first', () => {
  assert.equal(Lexicon.lemmaCandidates('thought')[0], 'think');
  assert.equal(Lexicon.lemmaCandidates('children')[0], 'child');
  assert.equal(Lexicon.lemmaCandidates('Understood')[0], 'understand');
  assert.equal(Lexicon.lemmaCandidates('people')[0], 'person');
  assert.equal(Lexicon.lemmaCandidates('frozen')[0], 'freeze');
});

test('lemmaCandidates: suffix rules', () => {
  const has = (w, lemma) => assert.ok(Lexicon.lemmaCandidates(w).includes(lemma), w + ' -> ' + lemma + ' in ' + JSON.stringify(Lexicon.lemmaCandidates(w)));
  has('studies', 'study');
  assert.equal(Lexicon.lemmaCandidates('studies')[0], 'study');
  has('carried', 'carry');
  has('boxes', 'box');
  has('makes', 'make');
  has('cats', 'cat');
  has('walked', 'walk');
  has('hoped', 'hope');
  has('making', 'make');
  has('walking', 'walk');
  has('happily', 'happy');
  has('basically', 'basic');
  has('quickly', 'quick');
  has('happier', 'happy');
  has('faster', 'fast');
  has('later', 'late');
  has('happiest', 'happy');
  has('fastest', 'fast');
});

test('lemmaCandidates: doubled consonants are undone, but not for s/l/z/vowels', () => {
  assert.ok(Lexicon.lemmaCandidates('stopped').includes('stop'));
  assert.ok(Lexicon.lemmaCandidates('running').includes('run'));
  assert.ok(Lexicon.lemmaCandidates('bigger').includes('big'));
  assert.ok(Lexicon.lemmaCandidates('biggest').includes('big'));
  assert.ok(!Lexicon.lemmaCandidates('falling').includes('fal'), 'll is not undoubled');
  assert.ok(!Lexicon.lemmaCandidates('kissing').includes('kis'), 'ss is not undoubled');
  assert.ok(!Lexicon.lemmaCandidates('buzzing').includes('buz'), 'zz is not undoubled');
  assert.ok(!Lexicon.lemmaCandidates('seeing').includes('se'), 'ee is not undoubled');
});

test('lemmaCandidates: never includes the word itself, short words, or duplicates', () => {
  for (const w of ['kiss', 'is', 'as', 'bus', 'ties', 'stopped', 'studies']) {
    const c = Lexicon.lemmaCandidates(w);
    assert.ok(!c.includes(w.toLowerCase()), w);
    assert.equal(new Set(c).size, c.length, 'dupes in ' + w);
    for (const x of c) assert.ok(Array.from(x).length >= 2, x);
  }
  assert.deepEqual(Lexicon.lemmaCandidates('kiss'), []);
  assert.deepEqual(Lexicon.lemmaCandidates('is'), []);
});

test('cefrLevel: listed words, inflections via the easiest lemma, unknown -> null', () => {
  assert.equal(Lexicon.cefrLevel('reluctant'), 'B2');
  assert.equal(Lexicon.cefrLevel('RELUCTANT'), 'B2');
  assert.equal(Lexicon.cefrLevel('laboratory'), 'B1');
  assert.equal(Lexicon.cefrLevel('meticulous'), 'C2');
  assert.equal(Lexicon.cefrLevel('scrutinize'), 'C1');
  assert.equal(Lexicon.cefrLevel('instructions'), 'B1', 'plural via instruction');
  assert.equal(Lexicon.cefrLevel('stopped'), 'A1', 'doubled consonant via stop');
  assert.equal(Lexicon.cefrLevel('brought'), 'A1', 'irregular via bring');
  assert.equal(Lexicon.cefrLevel('sworn'), 'B1', 'irregular via swear');
  assert.equal(Lexicon.cefrLevel('thought'), 'A2', 'listed form (noun) wins over the irregular lemma');
  assert.equal(Lexicon.cefrLevel('running'), 'A2', 'listed as written wins over lemma');
  assert.equal(Lexicon.cefrLevel('ominous'), null);
  assert.equal(Lexicon.cefrLookup('ominous'), undefined);
  assert.equal(Lexicon.cefrLookup('Audit'), 'B2');
});

test('rank orders A1..C2', () => {
  assert.deepEqual(['A1', 'a2', 'B1', 'B2', 'C1', 'C2'].map(Lexicon.rank), [0, 1, 2, 3, 4, 5]);
  assert.equal(Lexicon.rank('D1'), null);
  assert.equal(Lexicon.rank(null), null);
});

test('candidates: picks words above the learner level only', () => {
  const line = 'She was reluctant to audit the meticulous laboratory.';
  assert.deepEqual(Lexicon.candidates(line, 'B1'), ['reluctant', 'audit', 'meticulous']);
  assert.deepEqual(Lexicon.candidates(line, 'A2'), ['reluctant', 'audit', 'meticulous', 'laboratory']);
  assert.deepEqual(Lexicon.candidates(line, 'B2'), ['meticulous']);
  assert.deepEqual(Lexicon.candidates(line, 'C1'), ['meticulous']);
  // unknown level falls back to B1
  assert.deepEqual(Lexicon.candidates(line, 'Z9'), Lexicon.candidates(line, 'B1'));
});

test('candidates: speaker tags and bracketed sound cues are removed', () => {
  assert.deepEqual(Lexicon.candidates('[Meticulous] Hello there.', 'B1'), []);
  assert.deepEqual(Lexicon.candidates('(ominous music playing) Hi.', 'B1'), []);
  assert.deepEqual(Lexicon.candidates('-[Dustin] That sounds ominous.', 'B1'), ['ominous']);
});

test('candidates: contractions, digits and ALL-CAPS are skipped', () => {
  assert.deepEqual(Lexicon.candidates("Reluctant? I can't, you shouldn't, it ain’t ominous.", 'B1'), ['Reluctant', 'ominous']);
  assert.deepEqual(Lexicon.candidates('Agent 007 and the X5000 meticulous.', 'B1'), ['meticulous']);
  assert.deepEqual(Lexicon.candidates('NASA said OMINOUS things, meticulous ones.', 'B1'), ['meticulous']);
});

test('candidates: mid-sentence capitalized names are skipped; sentence starts are not', () => {
  assert.deepEqual(Lexicon.candidates('We visited Zanzibar yesterday.', 'B1'), []);
  assert.deepEqual(Lexicon.candidates('Scrutinize everything.', 'B1'), ['Scrutinize']);
  assert.deepEqual(Lexicon.candidates('Okay. Scrutinize it.', 'B1'), ['Scrutinize']);
  assert.deepEqual(Lexicon.candidates('Wait… Scrutinize it!', 'B1'), ['Scrutinize']);
  assert.deepEqual(Lexicon.candidates('- Hi.\n- Scrutinize it.', 'B1'), ['Scrutinize']);
  assert.deepEqual(Lexicon.candidates('we need to\nScrutinize it', 'B1'), [], 'a bare line break is not a sentence start');
});

test('candidates: stopwords dropped, first occurrence only, rare unlisted words >= 5 letters kept', () => {
  assert.deepEqual(Lexicon.candidates('Ominous, ominous, OMINOUS sky.', 'B1'), ['Ominous']);
  assert.deepEqual(Lexicon.candidates('the zork', 'B1'), [], 'unlisted 4-letter word is not rare enough');
  assert.deepEqual(Lexicon.candidates('a glrp blarghs', 'B1'), ['blarghs']);
  assert.deepEqual(Lexicon.candidates('', 'B1'), []);
  assert.deepEqual(Lexicon.candidates(null, 'B1'), []);
});

test('candidates on the fixture lines', () => {
  assert.deepEqual(Lexicon.candidates('Welcome back to the laboratory.', 'B1'), []);
  assert.deepEqual(Lexicon.candidates('Welcome back to the laboratory.', 'A2'), ['laboratory']);
  assert.deepEqual(Lexicon.candidates('Nobody understands\nthe instructions.', 'A2'), ['instructions']);
});

test('startsSentence', () => {
  assert.ok(Lexicon.startsSentence('. '));
  assert.ok(Lexicon.startsSentence('?! '));
  assert.ok(Lexicon.startsSentence(': '));
  assert.ok(Lexicon.startsSentence('\n- '));
  assert.ok(Lexicon.startsSentence('\n — '));
  assert.ok(!Lexicon.startsSentence(', '));
  assert.ok(!Lexicon.startsSentence('\n'));
});
