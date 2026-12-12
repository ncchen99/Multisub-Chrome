'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Lang = require('../../extension/lib/language-names.js');

test('supportedLanguage: Chinese tags by script, region, then default', () => {
  const cases = {
    'zh-TW': 'zh-TW',
    'zh-CN': 'zh-CN',
    'zh-Hant-HK': 'zh-TW',
    'zh-Hans-HK': 'zh-CN', // script wins over region
    'zh-HK': 'zh-TW',
    'zh-MO': 'zh-TW',
    'zh-SG': 'zh-CN',
    'zh_TW': 'zh-TW',
    'zh': 'zh-CN',
    'yue-Hans-CN': 'zh-CN',
    'yue-Hant-HK': 'zh-TW',
    'yue': 'zh-TW',
    'wuu': 'zh-CN',
    'wuu-Hant': 'zh-TW'
  };
  for (const [tag, want] of Object.entries(cases)) {
    assert.equal(Lang.supportedLanguage(tag), want, tag);
  }
});

test('supportedLanguage: other languages match on primary subtag', () => {
  assert.equal(Lang.supportedLanguage('pt-BR'), 'pt');
  assert.equal(Lang.supportedLanguage('es-419'), 'es');
  assert.equal(Lang.supportedLanguage('ja-JP'), 'ja');
  assert.equal(Lang.supportedLanguage('en_US'), 'en');
  assert.equal(Lang.supportedLanguage('EN-gb'), 'en');
  assert.equal(Lang.supportedLanguage('de-DE@calendar=gregorian'), 'de');
  assert.equal(Lang.supportedLanguage('fr-x-private'), 'fr');
  // extension singleton drops the rest: zh-u-... has no region info left
  assert.equal(Lang.supportedLanguage('zh-u-nu-hanidec-tw'), 'zh-CN');
});

test('supportedLanguage: unsupported or empty is null', () => {
  assert.equal(Lang.supportedLanguage('ru-RU'), null);
  assert.equal(Lang.supportedLanguage('ar'), null);
  assert.equal(Lang.supportedLanguage(''), null);
  assert.equal(Lang.supportedLanguage(null), null);
  assert.equal(Lang.supportedLanguage(undefined), null);
});

test('defaultTargetLang: first preference decides, else zh-TW fallback', () => {
  assert.equal(Lang.defaultTargetLang(['ja-JP', 'en-US']), 'ja');
  assert.equal(Lang.defaultTargetLang(['ru-RU', 'ja-JP']), 'zh-TW');
  assert.equal(Lang.defaultTargetLang([]), 'zh-TW');
  assert.equal(Lang.defaultTargetLang('yue-Hans-CN'), 'zh-CN');
  assert.equal(Lang.fallbackTargetLang, 'zh-TW');
});

test('name maps codes to model-friendly names, unknown passes through', () => {
  assert.equal(Lang.name('zh-TW'), 'Traditional Chinese (Taiwan)');
  assert.equal(Lang.name('zh-CN'), 'Simplified Chinese');
  assert.equal(Lang.name('ja'), 'Japanese');
  assert.equal(Lang.name('id'), 'Indonesian');
  assert.equal(Lang.name('xx-YY'), 'xx-YY');
  assert.equal(Lang.name(null), '');
  assert.equal(Lang.name('toString'), 'toString', 'prototype keys are not names');
  for (const code of Lang.supportedCodes) assert.ok(Lang.NAMES[code], code);
});

test('primarySubtag / isEnglish / isCJK', () => {
  assert.equal(Lang.primarySubtag('en-US'), 'en');
  assert.equal(Lang.primarySubtag('zh-Hant'), 'zh');
  assert.equal(Lang.primarySubtag(''), '');
  assert.ok(Lang.isEnglish('en'));
  assert.ok(Lang.isEnglish('EN-GB'));
  assert.ok(Lang.isEnglish('en_US'));
  assert.ok(!Lang.isEnglish('es'));
  assert.ok(!Lang.isEnglish(''));
  assert.ok(Lang.isCJK('zh-TW'));
  assert.ok(Lang.isCJK('zh-Hans'));
  assert.ok(Lang.isCJK('ja'));
  assert.ok(Lang.isCJK('ko-KR'));
  assert.ok(!Lang.isCJK('vi'));
  assert.ok(!Lang.isCJK('th'));
  assert.ok(!Lang.isCJK(null));
});

test('module is frozen', () => {
  assert.ok(Object.isFrozen(Lang));
  assert.ok(Object.isFrozen(Lang.NAMES));
});
