# MultiSub for Chrome 隱私權政策

最後更新：2026 年 12 月 12 日（適用於 v1.1.0 及以上版本）

MultiSub for Chrome 是一款適用於 Google Chrome（支援 Windows 與 macOS）的瀏覽器擴充功能，用於在 Netflix 播放畫面同時顯示雙語字幕、AI 翻譯、生字標註與生詞本整理。這份文件說明 MultiSub 會處理哪些資料、資料會存放在哪裡，以及何時會連上網路。

## 一句話版本

MultiSub 沒有帳號系統、不需登入、沒有廣告、也沒有第三方追蹤或分析工具。預設啟用的 **MultiSub 免費內建 AI**（`multisub-api.ncchen99.workers.dev`）只會接收翻譯／標註所需的字幕文字與不可逆雜湊值（用於每日 6 點免費額度防濫用），不保存個人識別資訊；你也可以隨時切換成「Netflix 官方雙語字幕」（不連外部 AI）或改用自己的 API Key／本機 Ollama（完全不經過 MultiSub 伺服器）。

## 會處理的資料與存放位置

- **Netflix 字幕文字**：擴充功能讀取你正在觀看之影片的字幕軌，用來即時顯示雙語字幕或生字標註。在「Netflix 雙語字幕」模式下，所有字幕僅在你的瀏覽器本機處理，不會送到任何外部 AI 伺服器。
- **設定、翻譯快取、免費 AI 用量統計與生詞本**：字幕模式、語言、字幕樣式、翻譯與標註快取（含影集與集數名稱）、免費 AI 的本機累計使用統計（已處理句數、影片數與估計費用）及生詞本資料，全部儲存在你本機瀏覽器的 `chrome.storage.local` 儲存空間中。你可以隨時在 MultiSub 設定頁的「進階：字幕快取與資料管理」或「生詞本」手動刪除，或直接移除擴充功能以完整清除。
- **免費內建 AI 的防濫用識別（非個資雜湊）**：為維持每日 6 點免費額度公平運作（每集影集 1 點、電影 2 點，每日 UTC 00:00 重置），擴充功能會以瀏覽器與硬體環境訊號計算出一段**不可逆的 SHA-256 裝置雜湊值**（`deviceHash`），連同伺服器端對連線 IP 進行單向雜湊後的結果，僅用於計算當日剩餘額度與核發短期存取權杖。伺服器不記錄原始個人資訊、不要求註冊帳號，也無法從雜湊值反推你的身分。
- **API Key（選用 BYOK 模式）**：如果你在「進階：改用自己的 API Key 或本機模型」中填入自己的金鑰，API Key 僅保存在你瀏覽器本機的擴充功能隔離儲存區（`chrome.storage.local`），不會同步至雲端帳號、不會暴露給 Netflix 網頁或其他網站，也**絕不會傳送給 MultiSub 伺服器**。按「測試並儲存」後，只有測試成功才會寫入，你也可以隨時按「移除」刪除。

## 什麼時候會連上網路

| 情況 | 連線對象 | 送出的內容與保留方式 |
|---|---|---|
| 「Netflix 雙語字幕」模式 | 僅連線至 Netflix（`netflix.com`）以取得該集的原文與第二語言字幕檔 | 不送出任何外部 AI 請求 |
| **預設：MultiSub 免費內建 AI** | MultiSub 雲端代理伺服器（`https://multisub-api.ncchen99.workers.dev`，部署於 Cloudflare Workers）及其上游 AI 模型供應商 | 僅送出該集的原文字幕（分批）、對應的 Netflix 官方字幕（若有，僅作人名／術語參考）、影片編號（`movieId`）、目標語言與不可逆裝置雜湊值。伺服器提供 **30 天匿名共享字幕翻譯快取**（以影片編號、字幕批次雜湊與目標語言為索引，不含任何使用者身分或觀看紀錄），以減少重複翻譯成本並加快載入速度。 |
| 選用：自備雲端 AI（BYOK） | 你自行選擇的服務：Anthropic（`api.anthropic.com`）、OpenAI（`api.openai.com`）、OpenRouter（`openrouter.ai`）或 Google Gemini（`generativelanguage.googleapis.com`） | 由你的瀏覽器直接送至所選服務（附上你的 API Key），完全不經過 MultiSub 伺服器。需經你明確勾選同意後才會傳送字幕。 |
| 選用：自訂 OpenAI 相容端點（如本機 Ollama / LM Studio） | 你自行填寫的 API 網址（需經你明確授權該網域權限並同意） | 與上述 BYOK 相同；若指向本機伺服器（如 `http://localhost:11434/v1`），所有字幕資料都不會離開你的電腦。 |

各第三方雲端 AI 服務之資料處理政策請參考其官方說明：
- Cloudflare：https://www.cloudflare.com/privacypolicy/
- Anthropic：https://www.anthropic.com/legal/privacy
- OpenAI：https://openai.com/policies/privacy-policy
- OpenRouter：https://openrouter.ai/privacy
- Google：https://policies.google.com/privacy

在 BYOK / 自訂端點模式下，首次使用某個服務或新網址時，設定頁會明確告知字幕將送往該服務／網址，並要求你勾選同意後才會開始傳送字幕。連線測試（包含免費 AI 與 BYOK）僅傳送一句固定測試句，不含任何觀看紀錄或字幕內容。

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

Last updated: December 12, 2026 (v1.1.0+)

MultiSub for Chrome is a Google Chrome extension (for Windows and macOS) that displays bilingual subtitles, AI translations, inline word notes, and episode vocabulary lists on Netflix.

**In short:** MultiSub has no user accounts, no login, no ads, and no analytics or tracking SDKs. By default, AI features use the built-in **MultiSub Free Hosted AI** (`https://multisub-api.ncchen99.workers.dev`), which receives only subtitle text and non-reversible hashes needed to enforce the fair daily quota (6 credits/day). You can switch to Netflix Official Bilingual Subtitles (no external AI calls), Bring Your Own API Key (BYOK), or a local Ollama / LM Studio server at any time.

**Local data storage:** All preferences, subtitle styles, translation/annotation caches (including show/episode titles), vocabulary lists, local cumulative hosted-AI usage counters, and optional BYOK API keys are stored locally in Chrome's isolated extension storage (`chrome.storage.local`). API keys are never exposed to Netflix web pages, never synced to third-party servers, and never sent to MultiSub servers. You can clear caches, vocabulary lists, or API keys anytime in the Options page, or uninstall the extension to remove all local data.

**Network connections:**
- **Netflix Bilingual Subtitles mode:** Connects only to Netflix to fetch the episode's subtitle tracks. No external AI requests are made.
- **Default — MultiSub Free Hosted AI (`multisub-api.ncchen99.workers.dev`):** Sends subtitle lines (plus aligned official Netflix subtitles as terminology reference when available), target language, and episode ID (`movieId`) to our Cloudflare Worker proxy to perform translation, word annotation, glossary extraction, or vocabulary extraction. To prevent abuse of the free daily quota (6 credits/day: 1 credit per TV episode, 2 credits per movie >900 cues; same episode on the same UTC day is only charged once), the extension computes a deterministic, non-reversible SHA-256 hardware/browser fingerprint hash (`deviceHash`), paired with a one-way hashed IP on the server. No raw PII or viewing history is stored. To keep the service fast and affordable, the Worker maintains an anonymous **30-day shared subtitle translation cache** keyed solely by episode ID, subtitle batch hash, and target language (containing zero user identity).
- **Optional — BYOK / Local Models (Ollama, LM Studio):** When you configure your own API key (Anthropic, OpenAI, OpenRouter, Google Gemini) or custom OpenAI-compatible URL inside *Options → General → Advanced (BYOK / Ollama)*, subtitle requests go directly from your browser to the endpoint you chose and never touch `multisub-api.ncchen99.workers.dev`. Explicit consent is required before sending subtitles to any BYOK provider or new custom URL. Pointing to a local server (e.g., `http://localhost:11434/v1`) keeps all subtitle text on your machine. Connection tests send only a single fixed sample sentence.

**We do not** require accounts or collect PII; collect telemetry, analytics, or crash reports; include ads or third-party tracking SDKs; sell or transfer user data; or download/store Netflix video.

**Contact:** https://github.com/ncchen99/Multisub-Chrome/issues
