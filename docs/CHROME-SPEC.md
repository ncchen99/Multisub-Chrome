# MultiSub for Chrome — Product & Engineering Specification (PM Spec)

**Source of Truth Reference**: `/Users/ncchen/Documents/Multisub` (original Safari/macOS app by `snch1211`, maintained with BYOK/3-modes by `ncchen99`).
**Target Repository**: `/Users/ncchen/Documents/Multisub-Chrome` (Chrome Extension MV3, cross-platform Windows & macOS, zero build step, pure vanilla JS/HTML/CSS).

---

## 1. Product Goals & Feature Parity

Bring 100% of MultiSub's core capabilities to Google Chrome (Windows + macOS) as a self-contained Manifest V3 extension — eliminating the macOS SwiftUI host app and replacing it with an extension **Options Dashboard Web Page (`options.html`)** plus the **Toolbar Popup (`popup.html`)**.

### Supported Features
1. **Three Subtitle Modes** (selectable in Popup & Options):
   - `netflix` (**Netflix 雙語字幕**, default): Original subtitle + Netflix official second-language subtitle (no AI needed; cue snapping via `MS.snapSecondCues`).
   - `translate` (**AI 翻譯雙語字幕**): Original subtitle + AI-translated second language (12 languages), using official subtitle as terminology reference + episode proper-noun glossary extraction.
   - `annotate` (**生字標註**): Original subtitle only, with concise inline glosses after words/idioms above learner's CEFR level (`A2`, `B1`, `B2`, `C1`), reusing official subtitle phrasing when available, CEFR + morphology pre-filtering for English sources, max 2 glosses per line, max 3 glosses per term per episode.
2. **AI Engine (Cloud BYOK + Custom OpenAI-Compatible Endpoint)**:
   - Providers:
     - `anthropic` (Anthropic Claude — `https://api.anthropic.com/v1/messages`, `anthropic-version: 2026-10-21`, **MUST include header `'anthropic-dangerous-direct-browser-access': 'true'`** for browser extension fetch; default model `claude-haiku-5-5`, recommended: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`)
     - `openai` (OpenAI — `https://api.openai.com/v1/chat/completions`, default `gpt-6-luna`, recommended: `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol`)
     - `openrouter` (OpenRouter — `https://openrouter.ai/api/v1/chat/completions`, `X-OpenRouter-Title: MultiSub`, default `anthropic/claude-haiku-5.5`)
     - `gemini` (Google Gemini OpenAI-compatible — `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`, default `gemini-3.1-flash-lite`)
     - `custom` (Any OpenAI-compatible base URL, e.g. local Ollama `http://localhost:11434/v1` or LM Studio `http://localhost:1234/v1`; API key optional)
   - **Dynamic `/models` listing**: Fetch available models from the provider's `/models` endpoint (filtering out non-chat models for named providers; stripping `models/` prefix for Gemini).
   - **Explicit Consent (`config.cloudConsent`)**:
     - Keyed by provider id (e.g. `anthropic`) or `custom:<normalizedBaseURL>` for custom endpoints.
     - Strict URL validation (`baseURLProblem` + `normalizedBaseURL` ported from `Config.swift`) preventing ambiguous authority/credentials/backslashes/IPv4 obfuscation.
     - No subtitle text is sent to any provider/custom URL without recorded consent.
   - **Test Before Save**: Clicking 「測試並儲存」 runs one fixed test sentence (`"I can't believe you did that behind my back."` → `zh-TW`) and ONLY saves config + API key + consent if the test succeeds!
   - **Optional Host Permission for Custom URLs**: When testing/saving a `custom` URL whose origin is not in `host_permissions`, the Options UI requests `chrome.permissions.request({ origins: [origin + '/*'] })` inside the user click handler.
   - **Key Security**: Keys stored only in `chrome.storage.local` under `secrets` (never sent to content scripts / Netflix pages, never included in error messages — scrubbed via `scrub()`).
3. **Options Dashboard Web Page (`options.html` + `options.css` + `options.js`)**:
   Full-page tab (`options_ui.open_in_tab: true`), sidebar navigation with hash routing (`#welcome`, `#general`, `#styles`, `#vocab`, `#cache`), light & dark mode (`prefers-color-scheme`), crisp MultiSub brand identity (`#e5232f` red accent bar on logo):
   - **`#welcome` (首次導覽 / Onboarding)**: Automatically opened on first install (`onInstalled` `reason === 'install'`). Lets user pick default subtitle mode, second language, optionally jump to AI Engine setup, and has a one-click 「開啟 Netflix」 CTA. Marks `onboardingCompleted: true`.
   - **`#general` (一般設定 & AI 引擎)**:
     - Default subtitle mode, second language, CEFR annotate level (synced live with `settings`).
     - AI Engine setup card: Provider selector, Base URL input (for `custom`), API Key password input with show/hide + link to get API key, Model picker (recommended presets + 「重新載入模型清單」 button + custom model text input), Consent checkbox naming the exact recipient (provider name or custom URL), 「測試並儲存」 button (shows latency in ms + sample translation!), and 「移除設定 / API Key」 button.
     - Quick status indicator (green dot when engine is ready, amber when unconfigured).
   - **`#styles` (字幕樣式)**:
     - Live fake dark player preview (`#525252` player canvas) showing both two-line English original + two-line Traditional Chinese second line (80% scale) updating in real time.
     - Controls matching `SubtitleStylesView.swift`: Text color, Font family (`預設 Netflix Sans`, `系統預設`, `襯線體`), Line height (`1.0`–`2.0`), Bold toggle, Background color, Background opacity (`0%`–`100%`), Outline toggle & color, 「還原預設」 button.
     - Saves immediately to `config.styles` and updates open Netflix tabs live via `chrome.storage.onChanged`!
   - **`#vocab` (生詞本)**:
     - Lists in-progress / queued / failed vocabulary extraction jobs at top (with progress `整理中（done/total）` and 「重試」 / 「移除」 for failed runs).
     - Groups saved episodes by `seriesTitle` (with episode subtitle & word count), supports search across episodes/words and CEFR level filter pills (`全部`, `A1`, `A2`, `B1`, `B2`, `C1`, `C2`).
     - Word card: word, lemma, POS, color-coded CEFR badge (`A1` green, `A2` teal, `B1` blue, `B2` yellow, `C1` orange, `C2` red), English definition, target-language translation, original example sentence + example translation.
     - **Pronunciation playback**: Uses `window.speechSynthesis` with US (`en-US`) / UK (`en-GB`) accent toggle for both the word and the example sentence!
     - Delete individual word, delete episode, and export episode vocabulary as CSV/Markdown.
   - **`#cache` (快取管理)**:
     - Reads directly from `chrome.storage.local` (`ms:*` & `mstitle:*`), grouped by series/episode with line count, approximate size (KB/MB), saved timestamp, delete single episode, and 「清除全部快取」 button.
4. **Toolbar Popup (`popup.html` + `popup.css` + `popup.js`)**:
   - Same clean, compact layout as original `popup.html`, adapted for Chrome:
     - All copy updated from "Safari" / "MultiSub App" to "Chrome" / "MultiSub 設定頁".
     - Clicking 「前往設定」 / 「變更」 / 「更多字幕樣式…」 / 「打開生詞本」 sends `{ type: 'open-options', hash: '...' }` to the Service Worker, which focuses an existing `options.html` tab or opens a new one at the requested hash!
     - Shows real-time engine readiness, Netflix tab subtitle status, 「整理本集單字」 trigger + live progress polling (`vocab-status`), display sliders (`fontScale`, `bottomOffset` with live preview), `mergedMode`, `dragMode`, source track selector, and 「開啟 Netflix」 link.
5. **Netflix Subtitle Capture & Overlay (`inject.js`, `content.js`, `overlay.css`, `shared.js`)**:
   - Retain all battle-tested Netflix interception (`JSON.parse`, `Response.prototype.json`), cue parsing (VTT & DFXP/TTML), cue alignment (`MS.alignCues`), cue snapping (`MS.snapSecondCues`), DOM fallback, instance handoff/deduplication, drag positioning, and CSS variable styling!
   - Adapt for Chrome MV3:
     - `chrome.storage.onChanged` listens to BOTH `settings` AND `config` (so style changes in `options.html` apply immediately on Netflix tabs without waiting for a 60s ping!).
     - Replace `ping-native` with `ping-engine` (or keep `ping-native` message type name for minimal diff, handled directly by `background.js` reading `chrome.storage.local` — keeping message names stable makes porting tests super clean!).
     - Replace Safari-specific copy in `MS.ERROR_TEXT` and `content.js` with Chrome/設定頁 copy.

---

## 2. Architecture & File Layout

Zero build step! Classic JS with UMD-style export (`if (typeof module !== 'undefined') module.exports = ...`) so every module runs natively in Chrome MV3 Service Worker (`importScripts`), browser pages (`<script>`), and Node.js (`require`) for unit tests!

```
Multisub-Chrome/
├── extension/
│   ├── manifest.json              # Chrome MV3 manifest (service_worker, options_ui, PNG icons)
│   ├── shared.js                  # Shared constants, cue math, settings helpers (globalThis.MS)
│   ├── lib/
│   │   ├── language-names.js      # Port of Shared/LanguageNames.swift (globalThis.MSLang)
│   │   ├── config.js              # Port of Shared/Config.swift + storage helpers (globalThis.MSConfig)
│   │   ├── lexicon.js             # Port of Shared/Lexicon.swift + lazy async loader for data/*.txt (globalThis.MSLexicon)
│   │   ├── prompts.js             # Port of Shared/Prompts.swift (globalThis.MSPrompts)
│   │   ├── cloud-llm.js           # Port of Shared/CloudLLM.swift using fetch() (globalThis.MSCloudLLM)
│   │   ├── translator.js          # Port of Shared/Translator.swift (translate, testEngine, extractGlossary, annotate, extractVocabulary) (globalThis.MSTranslator)
│   │   └── vocab-manager.js       # Vocabulary job queue, status persistence, retry, stale recovery (globalThis.MSVocab)
│   ├── background.js              # MV3 Service Worker (importScripts shared.js + lib/*), port runner, cache, message router, open-options
│   ├── inject.js                  # Page-world Netflix manifest & subtitle hook (world: "MAIN")
│   ├── content.js                 # Isolated-world Netflix subtitle engine & overlay renderer
│   ├── overlay.css                # Subtitle overlay styles
│   ├── popup.html / popup.css / popup.js
│   ├── options.html / options.css / options.js
│   ├── data/
│   │   ├── cefr-wordlist-en.txt
│   │   └── stopwords-en.txt
│   └── icons/
│       ├── icon-16.png
│       ├── icon-32.png
│       ├── icon-48.png
│       ├── icon-128.png
│       └── icon-256.png
├── tests/
│   ├── run.sh
│   ├── fixtures/                  # Copied Netflix watch HTML, VTT, DFXP fixtures
│   ├── unit/                      # Node built-in test runner (node --test)
│   └── e2e/                       # Real Chrome extension E2E suite (Playwright/CDP + real Anthropic API)
├── scripts/
│   └── package.sh                 # Builds clean dist/multisub-chrome-v<version>.zip for Chrome Web Store
├── docs/
│   ├── CHROME-SPEC.md
│   ├── CHROME-WEB-STORE.md        # Complete store listing copy, permission justifications, submission checklist
│   └── store-assets/              # 1280x800 screenshots & promo tiles
├── LICENSE
├── PRIVACY.md
├── THIRD-PARTY-NOTICES.md
└── README.md
```

---

## 3. Chrome MV3 Critical Engineering Requirements

1. **`manifest.json`**:
   - `"manifest_version": 3`
   - `"name": "MultiSub — Netflix 雙語字幕 & AI 學習助手"` (or `"MultiSub"` — keep `"MultiSub"` concise, max 45 chars; let's use `"MultiSub - Netflix 雙語字幕"` or `"MultiSub"`) -> Use `"MultiSub"` with clear `"description"`.
   - `"version": "1.0.0"`
   - `"permissions": ["storage", "unlimitedStorage", "alarms"]`
   - `"host_permissions"`:
     - `"*://*.netflix.com/*"`
     - `"https://api.anthropic.com/*"`
     - `"https://api.openai.com/*"`
     - `"https://openrouter.ai/*"`
     - `"https://generativelanguage.googleapis.com/*"`
   - `"optional_host_permissions": ["http://*/*", "https://*/*"]`
   - `"background": { "service_worker": "background.js" }`
   - `"options_ui": { "page": "options.html", "open_in_tab": true }`
   - `"action": { "default_popup": "popup.html", "default_title": "MultiSub", "default_icon": { "16": "icons/icon-16.png", "32": "icons/icon-32.png", "48": "icons/icon-48.png", "128": "icons/icon-128.png" } }`
   - `"icons": { "16": "icons/icon-16.png", "32": "icons/icon-32.png", "48": "icons/icon-48.png", "128": "icons/icon-128.png" }`
   - `"content_scripts"`: same two entries as original (`shared.js` + `content.js` + `overlay.css` at `document_start`; `inject.js` at `document_start` with `"world": "MAIN"`).
   - `"web_accessible_resources"`: `["inject.js"]` for `*://*.netflix.com/*` (do NOT expose `data/` or `lib/` unnecessarily; Service Worker loads `data/*.txt` via `fetch(chrome.runtime.getURL('data/...'))` directly without needing `web_accessible_resources`).
2. **Anthropic Browser Access Header**:
   - In `cloud-llm.js`, for `provider === 'anthropic'`, ALWAYS include header:
     `'anthropic-dangerous-direct-browser-access': 'true'`
     in addition to `'x-api-key'` and `'anthropic-version': '2026-10-21'`.
3. **Service Worker Lifecycle & Keepalive**:
   - `lexicon.js` loads `data/cefr-wordlist-en.txt` and `data/stopwords-en.txt` once lazily via `fetch(chrome.runtime.getURL(...))` (and in Node tests accepts an injected loader or `fs.readFileSync`).
   - All listeners (`runtime.onConnect`, `runtime.onMessage`, `runtime.onInstalled`, `storage.onChanged`, `alarms.onAlarm`) MUST be registered synchronously at top-level of `background.js`.
   - During long-running `extractVocabulary` jobs in the Service Worker, keep the worker alive using periodic `chrome.runtime.getPlatformInfo()` ticks (every 20s) while a job is active, AND persist progress to `chrome.storage.local` (`vocab_status:<movieId>`) after each segment.
4. **No `eval` / No Inline Scripts / Strict MV3 CSP**:
   - Zero inline `<script>` tags or `onclick="..."` attributes in `popup.html` or `options.html`. All event listeners bound in `popup.js` / `options.js`.
   - Escape/use `textContent` (never unsafe `innerHTML` with subtitle or AI text) everywhere in `content.js`, `popup.js`, and `options.js`!
5. **Cross-platform Fonts & UI**:
   - `DEFAULT_STYLES.fontFamily`: `'"Netflix Sans", "Helvetica Neue", "Segoe UI", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif'` (looks crisp on both macOS and Windows!).
   - System font option in Styles: `'system-ui, -apple-system, "Segoe UI", "PingFang TC", "Microsoft JhengHei", sans-serif'`.
   - Serif font option: `'Georgia, "Noto Serif TC", "PMingLiU", serif'`.

---

## 4. Verification & Acceptance Criteria

1. **Unit Tests (`tests/unit/`)**: All pass with `node --test`:
   - `language-names.test.js` (BCP-47 mapping, `zh-TW`/`zh-CN`/`yue`/`wuu`, CJK detection)
   - `config.test.js` (URL validation `baseURLProblem`, `normalizedBaseURL`, per-address custom consent, style defaults)
   - `lexicon.test.js` (stopwords, CEFR wordlist loading, lemmatization, irregulars, `candidates()` filtering)
   - `prompts.test.js` (translation batch/single, `parseNumbered`, glossary extraction/parsing, annotate prompt/parsing/validation/`termOccurs`/`extractJSONArray`, vocab JSON parsing)
   - `cloud-llm.test.js` (Anthropic & OpenAI-compatible request formatting, optional params 400 retry, 429/5xx backoff, refusal detection, `<think>` stripping, API key scrubbing, model list filtering)
   - `translator.test.js` (engine resolution, consent gating, translate fallback line-by-line on refusal, annotate retry on invalid JSON, vocab extraction & CEFR correction)
   - `shared.test.js`, `background.test.js`, `content.test.js`, `popup.test.js`, `options.test.js`
2. **Real Chrome E2E Tests (`tests/e2e/`)**:
   - Launches real Chrome with `--load-extension=/Users/ncchen/Documents/Multisub-Chrome/extension`
   - Serves the local Netflix watch fixture (`tests/fixtures/netflix-watch.html` + `en.vtt` + `zh-Hant.dfxp`) OR tests via Chrome DevTools / Playwright:
     - Verifies extension loads with zero Service Worker errors
     - Opens `options.html`, configures Anthropic API key (from `.env`), checks consent, clicks **「測試並儲存」** against the **real Anthropic API**, verifies green latency + Traditional Chinese sample translation
     - Tests Subtitle Styles live preview & persistence
     - Tests Popup UI controls & mode switching
     - Tests **Netflix bilingual mode** (official cues rendered & snapped)
     - Tests **AI Translate mode** (real Anthropic API translates cues & renders bilingual overlay + caches in `chrome.storage.local`)
     - Tests **Annotate mode** (real Anthropic API glosses difficult words inline)
     - Tests **Vocabulary extraction (`整理本集單字`)** (real Anthropic API extracts CEFR words, saves to `vocab:<movieId>`, displays in `options.html#vocab` with CEFR badges and pronunciation button)
     - Tests **Cache management** in `options.html#cache` (lists cached episode, deletes cleanly)
3. **Real `netflix.com` Smoke Verification**:
   - Load unpacked extension in Chrome and verify on a real `netflix.com` tab.
