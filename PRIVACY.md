# MultiSub for Chrome 隱私權政策

最後更新：2026 年 12 月 12 日（適用於 v1.1.1 及以上版本）

MultiSub for Chrome 是一款適用於 Google Chrome（支援 Windows 與 macOS）的瀏覽器擴充功能，用於在 Netflix 播放畫面同時顯示雙語字幕、AI 翻譯、生字標註與生詞本整理。這份文件說明 MultiSub 會處理哪些資料、資料會存放在哪裡，以及何時會連上網路。

## 一句話版本

MultiSub 沒有帳號系統、不需登入、沒有廣告、也沒有第三方追蹤或分析工具。預設的 AI 引擎是 **MultiSub 免費內建 AI**（`multisub-api.ncchen99.workers.dev`），但**第一次使用前會先在設定頁說明資料如何處理，經你按下「同意並啟用免費 AI」後才會傳送任何資料**。它只接收翻譯／標註所需的字幕文字與一組假名化裝置代碼（用於每日 6 點免費額度與防濫用）；你也可以隨時切換成「Netflix 官方雙語字幕」（不連外部 AI）或改用自己的 API Key／本機 Ollama（完全不經過 MultiSub 伺服器）。

## 會處理的資料與存放位置

- **Netflix 字幕文字**：擴充功能讀取你正在觀看之影片的字幕軌，用來即時顯示雙語字幕或生字標註。在「Netflix 雙語字幕」模式下，所有字幕僅在你的瀏覽器本機處理，不會送到任何外部 AI 伺服器。
- **設定、翻譯快取、免費 AI 用量統計與生詞本**：字幕模式、語言、字幕樣式、翻譯與標註快取（含影集與集數名稱）、免費 AI 的本機累計使用統計（已處理句數、影片數與估計費用）及生詞本資料，全部儲存在你本機瀏覽器的 `chrome.storage.local` 儲存空間中。你可以隨時在 MultiSub 設定頁的「進階：字幕快取與資料管理」或「生詞本」手動刪除，或直接移除擴充功能以完整清除。
- **免費內建 AI 的防濫用識別（假名化資料）**：為維持每日 6 點免費額度公平運作（每集影集 1 點、電影 2 點，每日 UTC 00:00 重置），擴充功能會以瀏覽器與裝置環境訊號計算出一段 SHA-256 裝置雜湊值（`deviceHash`）。它不含你的姓名或帳號，但在同一個瀏覽器上是穩定的，屬於**假名化的裝置識別碼**，不是完全匿名。伺服器另外以加鹽 SHA-256 雜湊處理你的連線 IP（IPv6 取 /48 網段），用來計算每個網路的額度、每日請求與用量上限，以及限制裝置註冊次數；原始 IP 不會寫入資料庫。上述以裝置雜湊與 IP 雜湊為鍵的用量計數只保留當天，隔天自動刪除。裝置雜湊另會簽進一個 30 天有效的存取權杖，存放在本機。託管平台 Cloudflare 會依其政策保留一般的連線紀錄（含 IP）。
- **API Key（選用 BYOK 模式）**：如果你在「進階：改用自己的 API Key 或本機模型」中填入自己的金鑰，API Key 僅保存在你瀏覽器本機的擴充功能隔離儲存區（`chrome.storage.local`），不會同步至雲端帳號、不會暴露給 Netflix 網頁或其他網站，也**絕不會傳送給 MultiSub 伺服器**。按「測試並儲存」後，只有測試成功才會寫入，你也可以隨時按「移除」刪除。

## 什麼時候會連上網路

| 情況 | 連線對象 | 送出的內容與保留方式 |
|---|---|---|
| 「Netflix 雙語字幕」模式 | 僅連線至 Netflix（`netflix.com`）以取得該集的原文與第二語言字幕檔 | 不送出任何外部 AI 請求 |
| **預設：MultiSub 免費內建 AI** | MultiSub 雲端代理伺服器（`https://multisub-api.ncchen99.workers.dev`，部署於 Cloudflare Workers）及其上游 AI 模型供應商 | **經你同意後**才會送出：該集的原文字幕（分批）、對應的 Netflix 官方字幕（若有，僅作人名／術語參考）、影片編號（`movieId`，用於計算額度）、字幕總句數、目標語言與假名化裝置雜湊值。翻譯與標註結果會存入 **30 天共享快取**，鍵值是請求內容（字幕批次與語言設定）的 SHA-256 雜湊，不含裝置代碼、IP 或觀看紀錄；只有送出完全相同字幕批次的人才會讀到同一筆結果。失敗或不完整的結果不會寫入快取。 |
| 選用：自備雲端 AI（BYOK） | 你自行選擇的服務：Anthropic（`api.anthropic.com`）、OpenAI（`api.openai.com`）、OpenRouter（`openrouter.ai`）或 Google Gemini（`generativelanguage.googleapis.com`） | 由你的瀏覽器直接送至所選服務（附上你的 API Key），完全不經過 MultiSub 伺服器。需經你明確勾選同意後才會傳送字幕。 |
| 選用：自訂 OpenAI 相容端點（如本機 Ollama / LM Studio） | 你自行填寫的 API 網址（需經你明確授權該網域權限並同意） | 與上述 BYOK 相同；若指向本機伺服器（如 `http://localhost:11434/v1`），所有字幕資料都不會離開你的電腦。 |

各第三方雲端 AI 服務之資料處理政策請參考其官方說明：
- Cloudflare：https://www.cloudflare.com/privacypolicy/
- Anthropic：https://www.anthropic.com/legal/privacy
- OpenAI：https://openai.com/policies/privacy-policy
- OpenRouter：https://openrouter.ai/privacy
- Google：https://policies.google.com/privacy

免費內建 AI 與 BYOK / 自訂端點都要先經你同意：免費 AI 在第一次使用前要按「同意並啟用免費 AI」；BYOK 在首次使用某個服務或新網址時，會明確告知字幕將送往哪裡並要求勾選同意。自訂端點若使用 `http://`，只允許本機位址（`localhost`、`127.0.0.1`、`[::1]`），遠端伺服器必須使用 `https://`，避免 API Key 與字幕以明文傳送。連線測試（包含免費 AI 與 BYOK）僅傳送一句固定測試句，不含任何觀看紀錄或字幕內容。

## 我們不會做的事

- 不要求註冊帳號或收集姓名、電子郵件等個人識別資訊（PII）
- 不收集使用者行為分析、觀看歷史檔案、當機回報或任何追蹤遙測資料
- 不使用廣告或第三方分析 SDK
- 不出售、共享或轉交任何使用者資料
- 不下載、錄製或儲存 Netflix 影片串流

## 聯絡方式

如有任何隱私或安全問題，請至 GitHub 回報：https://github.com/ncchen99/Multisub-Chrome/issues

---

# MultiSub for Chrome Privacy Policy

Last updated: December 12, 2026 (v1.1.1+)

MultiSub for Chrome is a Google Chrome extension (for Windows and macOS) that displays bilingual subtitles, AI translations, inline word notes, and episode vocabulary lists on Netflix.

**In short:** MultiSub has no user accounts, no login, no ads, and no analytics or tracking SDKs. The default AI engine is the built-in **MultiSub Free Hosted AI** (`https://multisub-api.ncchen99.workers.dev`), but **nothing is sent to it until you agree** on the Options page (「同意並啟用免費 AI」) after reading how data is handled. It receives only subtitle text and a pseudonymous device identifier used for the fair daily quota (6 credits/day). You can switch to Netflix Official Bilingual Subtitles (no external AI calls), Bring Your Own API Key (BYOK), or a local Ollama / LM Studio server at any time.

**Local data storage:** All preferences, subtitle styles, translation/annotation caches (including show/episode titles), vocabulary lists, local cumulative hosted-AI usage counters, and optional BYOK API keys are stored locally in Chrome's isolated extension storage (`chrome.storage.local`). API keys are never exposed to Netflix web pages, never synced to third-party servers, and never sent to MultiSub servers. You can clear caches, vocabulary lists, or API keys anytime in the Options page, or uninstall the extension to remove all local data.

**Network connections:**
- **Netflix Bilingual Subtitles mode:** Connects only to Netflix to fetch the episode's subtitle tracks. No external AI requests are made.
- **Default — MultiSub Free Hosted AI (`multisub-api.ncchen99.workers.dev`):** Sends subtitle lines (plus aligned official Netflix subtitles as terminology reference when available), target language, and episode ID (`movieId`) to our Cloudflare Worker proxy to perform translation, word annotation, glossary extraction, or vocabulary extraction. To enforce the free daily quota (6 credits/day: 1 credit per TV episode, 2 per movie >900 cues; the same title on the same UTC day is charged once, up to a usage allowance tied to its length) and prevent abuse, the extension derives a SHA-256 hash from browser/device signals (`deviceHash`). It contains no name or account but is stable for that browser, so it is a **pseudonymous device identifier**, not anonymous. The server also hashes your IP with a secret salt (IPv6 truncated to /48) for per-network quotas, daily request/usage caps and registration rate limits; raw IPs are not written to storage, and these per-device / per-IP usage counters are kept for the current day only. Cloudflare, the hosting platform, keeps ordinary request logs (including IP) under its own policy. Results are stored in a **30-day shared cache** keyed by the SHA-256 of the request content (subtitle batch and language settings) with no device ID, IP or viewing history; failed or incomplete results are not cached.
- **Optional — BYOK / Local Models (Ollama, LM Studio):** When you configure your own API key (Anthropic, OpenAI, OpenRouter, Google Gemini) or custom OpenAI-compatible URL inside *Options → General → Advanced (BYOK / Ollama)*, subtitle requests go directly from your browser to the endpoint you chose and never touch `multisub-api.ncchen99.workers.dev`. Explicit consent is required before sending subtitles to any BYOK provider or new custom URL. Custom URLs must use `https://`; plain `http://` is allowed only for the local machine (`localhost`, `127.0.0.1`, `[::1]`). Pointing to a local server (e.g., `http://localhost:11434/v1`) keeps all subtitle text on your machine. Connection tests send only a single fixed sample sentence.

**We do not** require accounts or collect PII; collect telemetry, analytics, or crash reports; include ads or third-party tracking SDKs; sell or transfer user data; or download/store Netflix video.

**Contact:** https://github.com/ncchen99/Multisub-Chrome/issues
