// Port of MultiSub/Shared/LanguageNames.swift: language codes to the names
// the model understands, the default second language, and tag helpers.
// Pure; loaded via importScripts / <script> (globalThis.MSLang) or require.
(function (root) {
  'use strict';

  const NAMES = Object.freeze({
    'zh-TW': 'Traditional Chinese (Taiwan)',
    'zh-CN': 'Simplified Chinese',
    'en': 'English',
    'ja': 'Japanese',
    'ko': 'Korean',
    'es': 'Spanish',
    'fr': 'French',
    'de': 'German',
    'pt': 'Portuguese',
    'vi': 'Vietnamese',
    'th': 'Thai',
    'id': 'Indonesian'
  });

  /** Map extension language codes to names the model understands well. */
  function name(code) {
    const c = String(code == null ? '' : code);
    return Object.prototype.hasOwnProperty.call(NAMES, c) ? NAMES[c] : c;
  }

  const supportedCodes = Object.freeze(['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt', 'vi', 'th', 'id']);
  const fallbackTargetLang = 'zh-TW';
  const chineseDefaults = Object.freeze({ zh: 'zh-CN', yue: 'zh-TW', wuu: 'zh-CN' });

  /**
   * One BCP 47 tag to a code in supportedCodes, or null. Same behaviour as
   * MS.supportedLanguageFor in shared.js (null here is '' there).
   */
  function supportedLanguage(tag) {
    const base = String(tag == null ? '' : tag).split('@')[0];
    let parts = base.toLowerCase().split(/[-_]/).filter(Boolean);
    const singleton = parts.findIndex((p) => p.length === 1);
    if (singleton >= 0) parts = parts.slice(0, singleton);
    if (!parts.length) return null;
    const primary = parts[0];
    if (Object.prototype.hasOwnProperty.call(chineseDefaults, primary)) {
      const rest = parts.slice(1);
      if (rest.includes('hant')) return 'zh-TW';
      if (rest.includes('hans')) return 'zh-CN';
      if (rest.some((p) => p === 'tw' || p === 'hk' || p === 'mo')) return 'zh-TW';
      if (rest.some((p) => p === 'cn' || p === 'sg' || p === 'my')) return 'zh-CN';
      return chineseDefaults[primary];
    }
    return supportedCodes.includes(primary) ? primary : null;
  }

  /** The first preferred language decides, else fallbackTargetLang. */
  function defaultTargetLang(preferredLanguages) {
    let list = preferredLanguages;
    if (list == null) {
      try {
        const nav = root.navigator;
        list = nav && nav.languages && nav.languages.length ? Array.from(nav.languages)
          : (nav && nav.language ? [nav.language] : []);
      } catch (e) { list = []; }
    }
    const first = [].concat(list)[0];
    return (first != null && supportedLanguage(first)) || fallbackTargetLang;
  }

  /** Primary subtag, lowercased: "en-US" -> "en", "zh-Hant" -> "zh". */
  function primarySubtag(code) {
    const lower = String(code == null ? '' : code).toLowerCase();
    const first = lower.split(/[-_]/).filter(Boolean)[0];
    return first == null ? lower : first;
  }

  function isEnglish(code) { return primarySubtag(code) === 'en'; }

  function isCJK(code) { return ['zh', 'ja', 'ko'].includes(primarySubtag(code)); }

  const MSLang = Object.freeze({
    NAMES: NAMES,
    supportedCodes: supportedCodes,
    fallbackTargetLang: fallbackTargetLang,
    name: name,
    supportedLanguage: supportedLanguage,
    defaultTargetLang: defaultTargetLang,
    primarySubtag: primarySubtag,
    isEnglish: isEnglish,
    isCJK: isCJK
  });
  root.MSLang = MSLang;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSLang;
})(typeof globalThis !== 'undefined' ? globalThis : this);
