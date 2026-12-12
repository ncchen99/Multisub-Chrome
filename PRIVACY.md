# MultiSub for Chrome 隱私權政策

最後更新：2026 年 12 月 12 日

MultiSub for Chrome 是一款適用於 Google Chrome（支援 Windows 與 macOS）的瀏覽器擴充功能，用於在 Netflix 播放畫面同時顯示雙語字幕、AI 翻譯、生字標註與生詞本整理。這份文件說明 MultiSub 會處理哪些資料、資料會存放在哪裡，以及何時會連上網路。

## 一句話版本

MultiSub 沒有帳號系統、沒有追蹤或分析工具、也沒有開發者自己的伺服器。開發者不會收到你的任何資料。只有在你主動選擇「AI 引擎（自備 API Key 或自訂端點）」並同意傳送字幕後，字幕文字才會從你的瀏覽器直接送到你自己指定的 AI 服務。

## 會處理的資料與存放位置

- **Netflix 字幕文字**：擴充功能讀取你正在觀看之影片的字幕軌，用來即時顯示雙語字幕或生字標註。在「Netflix 雙語字幕」模式下，所有字幕僅在你的瀏覽器本機處理，不會送到任何外部伺服器。
- **設定、翻譯快取與生詞本**：字幕模式、語言、字幕樣式、翻譯與標註快取（含影集與集數名稱）及生詞本資料，全部儲存在你本機瀏覽器的 `chrome.storage.local` 儲存空間中。你可以隨時在 MultiSub 設定頁的「快取管理」或「生詞本」手動刪除，或直接移除擴充功能以完整清除。
- **API Key**：如果你啟用雲端 AI 或自訂 OpenAI 相容端點，API Key 僅保存在你瀏覽器本機的擴充功能隔離儲存區（`chrome.storage.local`），不會同步至雲端帳號、不會暴露給 Netflix 網頁或其他網站，也不會傳送給開發者。按「測試並儲存」後，只有測試成功才會寫入。你可以在設定頁隨時按「移除」刪除 API Key。

## 什麼時候會連上網路

| 情況 | 連線對象 | 送出的內容 |
|---|---|---|
| 「Netflix 雙語字幕」模式 | 僅連線至 Netflix（`netflix.com`）以取得該集的原文與第二語言字幕檔 | 不送出其他資料 |
| 使用雲端 AI 服務 | 你自行選擇的服務：Anthropic（`api.anthropic.com`）、OpenAI（`api.openai.com`）、OpenRouter（`openrouter.ai`）或 Google Gemini（`generativelanguage.googleapis.com`） | AI 翻譯與生字標註：該集的原文字幕（從目前播放位置開始分批送出）、對應的 Netflix 官方字幕（若有，僅作為人名與術語參考）與目標語言。整理本集單字：該集全部英文字幕與目標語言。請求皆附上你的 API Key。 |
| 使用自訂 OpenAI 相容端點（如本機 Ollama / LM Studio） | 你自行填寫的 API 網址（需經你明確授權該網域權限並同意） | 與上述雲端 AI 相同；若指向本機伺服器（如 `localhost`），資料不會離開你的電腦。 |

使用雲端 AI 時，字幕由你的瀏覽器直接送至所選服務，開發者不經手任何資料。各服務之資料處理政策請參考其官方說明：
- Anthropic：https://www.anthropic.com/legal/privacy
- OpenAI：https://openai.com/policies/privacy-policy
- OpenRouter：https://openrouter.ai/privacy
- Google：https://policies.google.com/privacy

首次使用某個雲端服務或新的自訂網址時，設定頁會明確告知字幕將送往該服務／網址，並要求你勾選同意後才會開始傳送字幕。連線測試僅傳送一句固定英文測試句，不含任何觀看紀錄或字幕內容。

## 我們不會做的事

- 不收集使用統計、當機回報或任何遙測／追蹤資料
- 不使用廣告或第三方分析 SDK
- 不出售、共享或轉交任何使用者資料
- 不下載、錄製或儲存 Netflix 影片串流

## 聯絡方式

如有任何隱私或安全問題，請至 GitHub 回報：https://github.com/ncchen99/Multisub-Chrome/issues

---

# MultiSub for Chrome Privacy Policy

Last updated: December 12, 2026

MultiSub for Chrome is a Google Chrome extension (for Windows and macOS) that displays bilingual subtitles, AI translations, inline word notes, and episode vocabulary lists on Netflix.

**In short:** MultiSub has no accounts, no analytics, and no developer-operated servers. The developers never receive your data. Subtitle text leaves your browser only if you explicitly configure your own AI provider (API key or custom OpenAI-compatible endpoint) and consent to sending subtitles there; requests then go directly from your browser to the provider you chose.

**Local data storage:** All preferences, subtitle styles, translation/annotation caches (including show/episode titles), vocabulary lists, and optional API keys are stored locally in Chrome's isolated extension storage (`chrome.storage.local`). API keys are never exposed to Netflix web pages, never synced to third-party servers, and never sent to the developers. You can delete caches, vocabulary lists, or API keys at any time inside the MultiSub Options page, or uninstall the extension to remove all stored data.

**Network connections:**
- **Netflix Bilingual Subtitles mode:** Connects only to Netflix to fetch the episode's subtitle tracks. No external requests are made.
- **Optional AI Engine (BYOK / Custom Endpoint):** When you enable AI Translation, Word Notes, or "Organize this episode's words", subtitle lines (and aligned official subtitles as terminology reference when available) are sent directly from your browser to the provider you selected (Anthropic, OpenAI, OpenRouter, Google Gemini, or your custom OpenAI-compatible URL such as a local Ollama / LM Studio server) along with your API key. Before sending any subtitle text to a provider or new custom URL, MultiSub explicitly asks for your consent. Testing an API key sends only a single fixed English sample sentence.

**We do not** collect telemetry, analytics, or crash reports; include ads or third-party tracking SDKs; sell or transfer user data; or download/store Netflix video.

**Contact:** https://github.com/ncchen99/Multisub-Chrome/issues
