// Port of MultiSub/Shared/Prompts.swift: every prompt the engines run, and
// the parsers for their output. Text must stay byte-for-byte identical to
// the Swift original (including its line joins).
//
// Depends on MSLang (lib/language-names.js).
// globalThis.MSPrompts + module.exports.
(function (root) {
  'use strict';

  const Lang = root.MSLang || (typeof require === 'function' ? require('./language-names.js') : null);

  // String.trimmingCharacters(in: .whitespaces) / (in: .whitespacesAndNewlines)
  const WS = '\\t\\p{Zs}';
  const WSNL = WS + '\\n\\u000B\\f\\r\\u0085\\u2028\\u2029';
  const TRIM_WS = new RegExp('^[' + WS + ']+|[' + WS + ']+$', 'gu');
  const TRIM_WSNL = new RegExp('^[' + WSNL + ']+|[' + WSNL + ']+$', 'gu');
  const trimWS = (s) => String(s).replace(TRIM_WS, '');
  const trimWSNL = (s) => String(s).replace(TRIM_WSNL, '');
  const SPLIT_WS = new RegExp('[' + WSNL + ']+', 'u');
  const splitWords = (s) => String(s).split(SPLIT_WS).filter((p) => p.length > 0);

  // Character (grapheme) count, like Swift's String.count.
  const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  function charCount(s) {
    if (segmenter) {
      let n = 0;
      for (const _ of segmenter.segment(String(s))) n++; // eslint-disable-line no-unused-vars
      return n;
    }
    return Array.from(String(s)).length;
  }

  // ---------------------------------------------------------------------------
  // Translation
  // ---------------------------------------------------------------------------
  function systemPrompt(language) {
    return 'You are a professional subtitle translator. Translate movie/TV subtitles into ' + language + '. ' +
      'Keep the tone natural and conversational, matching how native speakers talk. ' +
      'Render names the way they are commonly rendered in ' + language + '. ' +
      'Some lines are prefixed with a speaker tag in brackets, e.g. "[Name]" or "-[Name]" — a captioning ' +
      'convention (from closed-caption/SDH tracks) marking who\'s speaking, not part of the sentence grammar. ' +
      'Preserve this convention in your output: keep the same bracket/dash format around the name (translated ' +
      'into ' + language + ' if you know its established form), then translate only the dialogue naturally after ' +
      'it. Do NOT restructure it into a narrated attribution with invented punctuation — the tag is a label, ' +
      'not a sentence. For example, translating into Chinese: "[Tobin] You really think the old boiler\'s haunted?" should ' +
      'become "[托賓] 你真的覺得那台舊鍋爐鬧鬼嗎？", never "托氏：「你真的認為那個舊鍋爐是被鬼魂佔據的？」". ' +
      'Output ONLY the translation with no explanations, notes, or quotation marks beyond what\'s in the source.';
  }

  function singlePrompt(line, language, reference, glossaryBlockText) {
    let prompt = '';
    if (glossaryBlockText != null) prompt += glossaryBlockText + '\n\n';
    prompt += 'Translate this subtitle line into ' + language + ':\n\n' + line;
    if (reference != null && reference !== '') {
      prompt += '\n\n[Official] The official ' + language + ' subtitle for this moment — ' +
        "match its names/proper nouns only, don't copy its phrasing: " + reference;
    }
    return prompt;
  }

  function batchPrompt(lines, language, reference, glossaryBlockText) {
    const ref = Array.isArray(reference) ? reference : [];
    const hasReference = ref.some((r) => r != null && r !== '');
    let prompt = '';
    if (glossaryBlockText != null) prompt += glossaryBlockText + '\n\n';
    prompt += 'Translate the following ' + lines.length + ' subtitle lines into ' + language + '. ' +
      'The lines are consecutive dialogue from the same scene, so use context across lines. ' +
      'Reply with exactly ' + lines.length + ' numbered lines in the same order, one translation per line, ' +
      'and nothing else. If a line is a sound effect or music mark, translate it appropriately.';
    if (hasReference) {
      prompt += ' Some lines are followed by an [Official] line: the official ' + language + ' subtitle ' +
        'for that moment. Use it only to match its established names and proper-noun translations — ' +
        "translate everything else naturally and idiomatically in your own words, don't copy its phrasing.";
    }
    prompt += '\n';
    lines.forEach((line, i) => {
      prompt += '\n' + (i + 1) + '. ' + flatten(line);
      if (i < ref.length && ref[i] != null && ref[i] !== '') {
        prompt += '\n   [Official] ' + flatten(ref[i]);
      }
    });
    return prompt;
  }

  /** The glossary block prepended to translation prompts, or null. */
  function glossaryBlock(glossary, language) {
    if (!glossary || typeof glossary !== 'object') return null;
    const keys = Object.keys(glossary);
    if (!keys.length) return null;
    const lines = keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => k + ' → ' + glossary[k]);
    return 'Established ' + language + ' translations for names/terms in this episode — ' +
      "use these exactly when they appear, don't invent alternatives:\n" + lines.join('\n');
  }

  function cleanLine(s) {
    return trimWSNL(s);
  }

  const numberedLine = /^\s*(\d+)[.)、]\s*(.*)$/u;

  // A two-row subtitle goes out flattened as "a / b"; models answer with
  // " / ", a fullwidth "／", or by putting the second row on its own
  // unnumbered line right after the numbered one ("3. 沒有人看得懂\n這些說明。").
  // Such a continuation line belongs to the item above it; a blank line ends
  // the item, so trailing prose after the list is not swallowed.
  function parseNumbered(output, expected) {
    const results = new Array(Math.max(0, expected)).fill(null);
    const rows = (s) => trimWS(s.split(' / ').join('\n').replace(/\s*／\s*/gu, '\n'));
    let current = -1;
    for (const line of String(output).split('\n')) {
      if (!trimWSNL(line)) { current = -1; continue; }
      const m = numberedLine.exec(line);
      if (!m) {
        if (current >= 0) {
          const more = rows(line);
          if (more) results[current] = results[current] ? results[current] + '\n' + more : more;
        }
        continue;
      }
      current = -1;
      const num = parseInt(m[1], 10);
      const idx = num - 1;
      if (!(idx >= 0 && idx < expected)) continue;
      if (results[idx] == null) {
        results[idx] = rows(m[2]);
        current = idx;
      }
    }
    const filled = results.filter((x) => x != null);
    if (filled.length !== expected) return null;
    return filled;
  }

  // ---------------------------------------------------------------------------
  // Glossary extraction
  // ---------------------------------------------------------------------------
  function glossarySystemPrompt(language) {
    return 'You compare original subtitle dialogue with its official ' + language + ' translation and extract a ' +
      'glossary of proper nouns — character names, place names, organizations, or other recurring terms — ' +
      'together with the exact wording used for them in the official translation. ' +
      'Output ONLY a JSON array like [{"term":"Mike","translation":"麥克"}], no other text, no markdown fence. ' +
      "Skip common words and anything that isn't a proper noun or recurring term. If nothing qualifies, output [].";
  }

  function glossaryExtractionPrompt(pairs, language) {
    let prompt = 'Original subtitle lines paired with their official ' + language + ' translation, from the same episode:\n';
    pairs.forEach((pair, i) => {
      prompt += '\n' + (i + 1) + '. ' + flatten(pair.source) + '\n   official: ' + flatten(pair.reference);
    });
    return prompt;
  }

  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  // JSONSerialization ... as? [[String: Any]]: an array whose every element
  // is an object, else null.
  function parseArrayOfObjects(text) {
    let v;
    try { v = JSON.parse(text); } catch (e) { return null; }
    if (!Array.isArray(v) || !v.every(isPlainObject)) return null;
    return v;
  }

  function parseGlossaryJSON(output) {
    const arr = parseArrayOfObjects(stripFence(output));
    const result = {};
    if (!arr) return result;
    for (const entry of arr) {
      if (typeof entry.term !== 'string' || typeof entry.translation !== 'string') continue;
      const term = trimWS(entry.term);
      const translation = trimWS(entry.translation);
      if (!term || !translation) continue;
      result[term] = translation;
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Vocabulary extraction
  // ---------------------------------------------------------------------------
  function vocabSystemPrompt(language) {
    return [
      'You are a language-learning assistant. Given consecutive subtitle lines from a TV show/movie in ' +
        'English, extract notable vocabulary worth studying for a learner targeting CEFR levels A1-C2. For ' +
        'each word/phrase worth noting, output its dictionary form (lemma), part of speech, a rough CEFR ' +
        'level estimate, an English-English definition, its ' + language + ' translation, an original example ' +
        "sentence, and that example's " + language + ' translation.',
      '',
      'The example sentence is the part learners actually study from, so it needs to stand on its own:',
      '- Write your OWN sentence. Do NOT copy or lightly edit the subtitle line - subtitle lines are ' +
        '  often clipped mid-sentence, informal reactions, or closed-caption stage directions (e.g. ' +
        '  "[door creaks]", "Yeah.", "gonna be late, come on") and make poor teaching examples verbatim.',
      '- It must be a complete, grammatical sentence with a clear subject and verb - never a fragment, ' +
        '  a single word, or a bare interjection.',
      "- It doesn't need to be long, but it needs to carry enough context to show how the word is " +
        '  actually used without the reader needing to see the original scene - a bare-minimum clause ' +
        '  like "He was reluctant." fails this even though it\'s grammatical.',
      '- You may borrow the topic/tone of the surrounding subtitle lines as inspiration, but the wording ' +
        '  must be yours.',
      '',
      'Skip: function words (articles, pronouns, prepositions, basic conjunctions), A1-level everyday ' +
        'vocabulary, and proper nouns (names, places - those belong in a glossary, not a vocabulary list).',
      '',
      'Output ONLY a JSON array like:',
      '[{"word":"reluctant","lemma":"reluctant","pos":"adjective","cefr":"B2",',
      '  "definitionEn":"unwilling and hesitant","translation":"...",',
      '  "example":"Despite the pressure from his colleagues, he was reluctant to sign the contract.",',
      '  "exampleTranslation":"..."}]',
      'No markdown fence, no other text. If nothing in this segment qualifies, output [].'
    ].join('\n');
  }

  function vocabExtractionPrompt(lines) {
    let prompt = 'Subtitle lines from this segment (for context only - extract vocabulary appearing in them):\n';
    lines.forEach((line, i) => { prompt += '\n' + (i + 1) + '. ' + flatten(line); });
    return prompt;
  }

  const vocabRetrySuffix =
    '\n\n(Your previous output was not valid JSON. Output ONLY the JSON array described above, nothing else.)';

  /** null when the output isn't a JSON array of objects at all. */
  function parseVocabJSON(output) {
    const arr = parseArrayOfObjects(stripFence(output));
    if (!arr) return null;
    const result = [];
    const str = (v) => (typeof v === 'string' ? trimWS(v) : null);
    for (const entry of arr) {
      const word = str(entry.word);
      const lemma = str(entry.lemma);
      const pos = str(entry.pos);
      const cefr = str(entry.cefr);
      const definitionEn = str(entry.definitionEn);
      const translation = str(entry.translation);
      const example = str(entry.example);
      const exampleTranslation = str(entry.exampleTranslation);
      if (!word || !lemma || pos == null || cefr == null || !definitionEn || !translation ||
          example == null || exampleTranslation == null) continue;
      result.push({
        word: word, lemma: lemma, pos: pos, cefr: cefr.toUpperCase(),
        definitionEn: definitionEn, translation: translation,
        example: example, exampleTranslation: exampleTranslation
      });
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Annotate
  // ---------------------------------------------------------------------------
  function levelDescriptor(level) {
    switch (String(level).toUpperCase()) {
      case 'A2':
        return 'elementary: knows everyday words for people, places, food and routines; ' +
          'most other vocabulary, idioms and phrasal verbs are new';
      case 'B2':
        return 'upper-intermediate: follows most dialogue and knows common idioms; ' +
          'only less common words, slang and trickier idioms are worth a gloss';
      case 'C1':
        return 'advanced: understands nearly everything; only rare words, specialist terms ' +
          'and unusual idioms are worth a gloss';
      default:
        return 'intermediate: handles everyday conversation and common words; ' +
          'less common words, idioms and phrasal verbs are often unknown';
    }
  }

  function annotateExample(targetLang) {
    switch (Lang.primarySubtag(targetLang)) {
      case 'zh': {
        const lower = String(targetLang).toLowerCase();
        const traditional = lower !== 'zh-cn' && !lower.includes('hans');
        const official1 = traditional ? '稽核過後，她終於承認了。' : '稽核过后，她终于承认了。';
        const official2 = traditional ? '別兜圈子了，快說。' : '别兜圈子了，快说。';
        const gloss1 = traditional ? '承認' : '承认';
        return [
          'Example (another show):',
          '1. She finally owned up to it after the audit.',
          '   Official: ' + official1,
          '2. Quit beating around the bush and tell me.',
          '   Official: ' + official2,
          'Output: [{"i":1,"term":"owned up to","gloss":"' + gloss1 + '"},{"i":1,"term":"audit","gloss":"稽核"},' +
            '{"i":2,"term":"beating around the bush","gloss":"兜圈子"}]'
        ].join('\n');
      }
      case 'ja': return 'Example output: [{"i":3,"term":"run out of","gloss":"切らす"}]';
      case 'ko': return 'Example output: [{"i":3,"term":"run out of","gloss":"다 떨어지다"}]';
      case 'es': return 'Example output: [{"i":3,"term":"run out of","gloss":"quedarse sin"}]';
      case 'fr': return 'Example output: [{"i":3,"term":"run out of","gloss":"manquer de"}]';
      case 'de': return 'Example output: [{"i":3,"term":"run out of","gloss":"ausgehen"}]';
      default: return 'Example output: [{"i":3,"term":"run out of","gloss":"have none left"}]';
    }
  }

  /**
   * annotateSystemPrompt({sourceLanguage, targetLanguage, targetLang, level, hasCandidates = true})
   */
  function annotateSystemPrompt(opts) {
    const o = opts || {};
    const sourceLanguage = o.sourceLanguage;
    const targetLanguage = o.targetLanguage;
    const targetLang = o.targetLang;
    const hasCandidates = o.hasCandidates !== false;
    const level = String(o.level).toUpperCase();
    const article = level.startsWith('A') ? 'an' : 'a';
    const singleWords = hasCandidates
      ? '- Then single words ' + article + ' ' + level + ' learner probably hasn\'t met yet. "Candidates" lists the single words ' +
        'a word list rates above ' + level + '; idioms and phrasal verbs are never listed. A single word that is ' +
        'not a candidate is usually known: pick it only if ' + article + ' ' + level + ' learner may well not know it yet. ' +
        'Skip a candidate that is easy in context.'
      : '- Then single words ' + article + ' ' + level + ' learner probably hasn\'t met yet. Most words in everyday dialogue ' +
        'are known at this level: pick a single word only if it is clearly less common.';
    let glossRule;
    if (Lang.primarySubtag(targetLang) === 'zh') glossRule = '1–6 characters, a bare word or phrase (no trailing 的 or 了)';
    else if (Lang.isCJK(targetLang)) glossRule = '1–6 characters';
    else glossRule = 'at most 3 words';
    return [
      'You help ' + article + ' ' + level + ' learner of ' + sourceLanguage + ' watch a show with ' + sourceLanguage + ' subtitles. In each ' +
        'line, mark only the words or phrases this learner would likely not understand, and give each a very ' +
        'short ' + targetLanguage + ' gloss: what it means in this line.',
      '',
      'Learner level ' + level + ' — ' + levelDescriptor(level) + '.',
      '',
      'How to pick:',
      '- First check every line for idioms and phrasal verbs (e.g. "figure out", "run out of", ' +
        '"break the ice"). They are the most useful picks; mark the whole phrase, never a word inside it.',
      singleWords,
      '- A term is an idiom, a phrasal verb or one word. Never add too, so, very or really to a word ' +
        '("exhausted", not "too exhausted").',
      '- At most 2 picks per line. Many lines need none.',
      '- Skip names, places, interjections, numbers, sound cues, and everyday words such as ' +
        '"phone", "leave", "tonight".',
      '',
      'How to write each pick:',
      '- "term": copied exactly from the line, in the same form ("stumbled", not "stumble").',
      '- "gloss": the meaning in this line, in ' + targetLanguage + ', ' + glossRule + '. If the Official line has ' +
        'words for this idea, even a loose rendering, copy those words exactly as the gloss instead of a ' +
        'dictionary translation. Write your own only when it has none. Never translate the whole line.',
      '',
      annotateExample(targetLang),
      'Output ONLY the JSON array ("i" is the line number), or [] when no line needs a gloss. ' +
        'No markdown fence, no other text.'
    ].join('\n');
  }

  /**
   * annotatePrompt({lines, context, reference, candidates, targetLanguage});
   * `candidates` is null for sources the word list doesn't cover.
   */
  function annotatePrompt(opts) {
    const o = opts || {};
    const lines = o.lines || [];
    const reference = o.reference || [];
    const candidates = o.candidates == null ? null : o.candidates;
    let prompt = '';
    const context = (o.context || []).map(flatten).filter((l) => l.length > 0);
    if (context.length) {
      prompt += 'Earlier lines (context only, do not annotate):\n';
      for (const line of context) prompt += '- ' + line + '\n';
      prompt += '\n';
    }
    const hasReference = reference.some((r) => r != null && r !== '');
    prompt += hasReference
      ? 'Lines to annotate (with the official ' + o.targetLanguage + ' subtitle shown at the same moment):\n'
      : 'Lines to annotate:\n';
    lines.forEach((line, i) => {
      prompt += '\n' + (i + 1) + '. ' + flatten(line);
      if (i < reference.length && reference[i] != null && reference[i] !== '') {
        prompt += '\n   Official: ' + flatten(reference[i]);
      }
      if (candidates) {
        const list = i < candidates.length ? candidates[i] : [];
        prompt += '\n   Candidates: ' + (list.length ? list.join(', ') : '—');
      }
    });
    return prompt;
  }

  const annotateRetrySuffix =
    '\n\n(Your previous output was not a valid JSON array. Output ONLY the JSON array described above, nothing else.)';

  function lineNumber(value) {
    if (typeof value === 'number') return Number.isInteger(value) ? value : null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string') {
      const t = trimWS(value);
      return /^[+-]?\d+$/.test(t) ? parseInt(t, 10) : null;
    }
    return null;
  }

  /** Picks grouped by line, or null when no JSON array is found at all. */
  function parseAnnotations(output, lineCount) {
    const items = extractJSONArray(output);
    if (!items) return null;
    const n = Math.max(lineCount, 0);
    const result = [];
    for (let i = 0; i < n; i++) result.push([]);
    for (const item of items) {
      if (!isPlainObject(item)) continue;
      const num = lineNumber(item.i);
      if (num == null) continue;
      const index = num - 1;
      if (!(index >= 0 && index < lineCount)) continue;
      if (typeof item.term !== 'string' || typeof item.gloss !== 'string') continue;
      result[index].push({ term: item.term, gloss: item.gloss });
    }
    return result;
  }

  function glossFits(gloss, cjkTarget) {
    if (cjkTarget) return charCount(gloss) <= 12;
    return splitWords(gloss).length <= 4 && charCount(gloss) <= 40;
  }

  /** Drops every pick that breaks a rule; never repairs one. */
  function validateAnnotations(raw, lines, targetLang) {
    const cjkTarget = Lang.isCJK(targetLang);
    return lines.map((line, i) => {
      const picks = Array.isArray(raw) && i < raw.length && Array.isArray(raw[i]) ? raw[i] : [];
      const seen = new Set();
      const kept = [];
      for (const pick of picks) {
        if (kept.length >= 2) break;
        if (!pick || typeof pick.term !== 'string' || typeof pick.gloss !== 'string') continue;
        const term = trimWSNL(pick.term);
        const gloss = trimWSNL(pick.gloss);
        if (!term || !gloss) continue;
        if (gloss.toLowerCase() === term.toLowerCase()) continue;
        if (splitWords(term).length > 6) continue;
        if (!glossFits(gloss, cjkTarget)) continue;
        if (!termOccurs(term, line)) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push({ term: term, gloss: gloss });
      }
      return kept;
    });
  }

  function normalizeForMatch(s) {
    return trimWS(String(s).replace(/’/g, "'").replace(/‘/g, "'").replace(/\n/g, ' '));
  }

  const ALPHABETIC = /\p{Alphabetic}/u;
  function usesSpacedScript(s) {
    for (const ch of s) {
      if (!ALPHABETIC.test(ch)) continue;
      const c = ch.codePointAt(0);
      const spaced = c <= 0x024F || (c >= 0x1E00 && c <= 0x1EFF) ||
        (c >= 0x0370 && c <= 0x03FF) || (c >= 0x1F00 && c <= 0x1FFF) ||
        (c >= 0x0400 && c <= 0x052F);
      if (!spaced) return false;
    }
    return true;
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }

  /**
   * Case-insensitive. Latin/Greek/Cyrillic terms must sit on word
   * boundaries; terms in scripts written without spaces are plain substrings.
   */
  function termOccurs(term, line) {
    const t = normalizeForMatch(term);
    const l = normalizeForMatch(line);
    if (!t) return false;
    if (!usesSpacedScript(t)) return l.toLowerCase().includes(t.toLowerCase());
    const escaped = escapeRegExp(t).replace(/ /g, '\\s+');
    let re;
    try {
      re = new RegExp('(?<![\\p{L}\\p{M}\\p{N}])' + escaped + '(?![\\p{L}\\p{M}\\p{N}])', 'iu');
    } catch (e) { return false; }
    return re.test(l);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function flatten(line) {
    return String(line == null ? '' : line).split('\n').join(' / ');
  }

  function stripFence(output) {
    let text = trimWSNL(output == null ? '' : output);
    if (text.startsWith('```')) {
      text = text.slice(3);
      if (text.startsWith('json')) text = text.slice(4);
      const close = text.indexOf('```');
      if (close >= 0) text = text.slice(0, close);
      text = trimWSNL(text);
    }
    return text;
  }

  /**
   * The first JSON array of objects (or an empty array) in `output`, or
   * null. Arrays of plain values are passed over; brackets in strings are
   * skipped.
   */
  function extractJSONArray(output) {
    const accepted = (s) => {
      let v;
      try { v = JSON.parse(s); } catch (e) { return null; }
      if (!Array.isArray(v)) return null;
      if (!(v.length === 0 || v.some(isPlainObject))) return null;
      return v;
    };
    const text = stripFence(output);
    const whole = accepted(text);
    if (whole) return whole;
    let start = 0;
    for (;;) {
      const open = text.indexOf('[', start);
      if (open < 0) break;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let j = open; j < text.length; j++) {
        const c = text[j];
        if (inString) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') inString = false;
          continue;
        }
        if (c === '"') inString = true;
        else if (c === '[') depth++;
        else if (c === ']') {
          depth--;
          if (depth === 0) { end = j; break; }
        }
      }
      if (end < 0) { start = open + 1; continue; }
      const arr = accepted(text.slice(open, end + 1));
      if (arr) return arr;
      start = open + 1;
    }
    return null;
  }

  const MSPrompts = Object.freeze({
    systemPrompt: systemPrompt,
    singlePrompt: singlePrompt,
    batchPrompt: batchPrompt,
    glossaryBlock: glossaryBlock,
    cleanLine: cleanLine,
    parseNumbered: parseNumbered,
    glossarySystemPrompt: glossarySystemPrompt,
    glossaryExtractionPrompt: glossaryExtractionPrompt,
    parseGlossaryJSON: parseGlossaryJSON,
    vocabSystemPrompt: vocabSystemPrompt,
    vocabExtractionPrompt: vocabExtractionPrompt,
    vocabRetrySuffix: vocabRetrySuffix,
    parseVocabJSON: parseVocabJSON,
    levelDescriptor: levelDescriptor,
    annotateSystemPrompt: annotateSystemPrompt,
    annotatePrompt: annotatePrompt,
    annotateRetrySuffix: annotateRetrySuffix,
    annotateExample: annotateExample,
    parseAnnotations: parseAnnotations,
    validateAnnotations: validateAnnotations,
    termOccurs: termOccurs,
    normalizeForMatch: normalizeForMatch,
    usesSpacedScript: usesSpacedScript,
    flatten: flatten,
    stripFence: stripFence,
    extractJSONArray: extractJSONArray
  });
  root.MSPrompts = MSPrompts;
  if (typeof module !== 'undefined' && module.exports) module.exports = MSPrompts;
})(typeof globalThis !== 'undefined' ? globalThis : this);
