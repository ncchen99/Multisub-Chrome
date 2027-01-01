<p align="center">
  <img src="extension/icons/icon-256.png" width="108" alt="MultiSub for Chrome">
</p>

<h1 align="center">MultiSub for Chrome</h1>

<p align="center">
  在 Google Chrome（Windows / macOS）看 Netflix 時，同時顯示兩種語言的字幕。<br>
  <strong>v1.1.2 內建免費 AI</strong> — 免註冊、免填 API Key，第一次開設定頁時看完資料使用說明按同意，打開 Netflix 即享有雙語字幕、AI 翻譯、難字標註與生詞本。
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/hcnghmmhpelilcegegddhklajlgdmcfm"><img src="https://developer.chrome.com/static/docs/webstore/branding/image/iNEddTyWiMfLSwFD6qGq.png" height="58" alt="Available in the Chrome Web Store"></a>
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/multisub/hcnghmmhpelilcegegddhklajlgdmcfm"><img src="https://img.shields.io/chrome-web-store/v/hcnghmmhpelilcegegddhklajlgdmcfm?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=4285F4" alt="Chrome Web Store 版本"></a>
  <a href="https://chromewebstore.google.com/detail/multisub/hcnghmmhpelilcegegddhklajlgdmcfm"><img src="https://img.shields.io/chrome-web-store/users/hcnghmmhpelilcegegddhklajlgdmcfm?label=users&color=4285F4" alt="Chrome Web Store 使用者數"></a>
  <img src="https://img.shields.io/badge/Version-1.1.4-d81f2a" alt="Version 1.1.4">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-555555" alt="Windows & macOS">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
</p>

<p align="center">
  <a href="PRIVACY.md">隱私權政策</a> ·
  <a href="docs/CHROME-SPEC.md">架構規格</a> ·
  <a href="THIRD-PARTY-NOTICES.md">第三方授權聲明</a> ·
  <a href="https://buymeacoffee.com/ncchen">支持作者 ☕</a>
</p>

> MultiSub for Chrome 是非官方的社群開源專案，移植自 [snch1211/multisub](https://github.com/snch1211/multisub)（原 macOS / Safari 版），與 Netflix 沒有任何關聯，也未經 Netflix 背書或贊助。

---

## 功能特色

| 模式 | 畫面上看到的 | AI 需求 |
|---|---|---|
| **Netflix 雙語字幕**（預設） | 原文字幕 + Netflix 官方第二語言字幕，時間軸自動對齊貼合 | 不用（零額度消耗） |
| **AI 翻譯雙語字幕** | 原文字幕 + AI 翻譯的第二語言字幕（支援 12 種語言），自動擷取集數專有名詞表 | 內建免費 AI 開箱即用（亦支援自備金鑰 / Ollama） |
| **生字標註** | 只留原文字幕，依你的 CEFR 程度（A2–C1）在難字／片語後面加上簡短意思 | 內建免費 AI 開箱即用（亦支援自備金鑰 / Ollama） |

### v1.1.4 修正

- 好幾句字幕同時出現時，上下順序可能顛倒，現在會照畫面上的位置由上往下排。先前存下來的顛倒譯文會自動重新翻譯。
- 兩個人搶話，或對白和畫面上的文字同時出現時，以前只會顯示最新的一句，現在會一起顯示。
- 修正短句剛好和另一句的一部分相同時會消失，以及某些格式的字幕檔讀不到的問題。
- 所在地區不支援免費 AI 時，會直接說明並引導改用自備金鑰，不再誤顯示「額度已用完」。

### v1.1.3 修正

- 內建 AI 偶爾跳出「額度用完或請求太頻繁」：原因是快取命中的集數回得很快，一分鐘內送出的請求超過伺服器的每分鐘上限。現在送出前會先排隊控速，真的被擋時照伺服器給的秒數等一下再自動重試，不再顯示錯誤。「請求太頻繁」和「額度用完」的提示也分開了。
- 「關於與支持」的 AI 費用一直是 0：同一集別人翻過時伺服器直接回傳共用快取，不花錢也不計費。現在會分開列出快取命中的次數，很小的金額也會顯示出來（例如「不到 US$0.0001」）。
- 「測試連線」和「已改用內建 AI」這類一次性的結果改成畫面下方的提示，幾秒後自動消失。
- 今日免費額度的進度條和上方選項卡同寬。顏色改成跟紅色主題搭配：還有餘裕時是灰色，用掉約三分之二變琥珀色，用完才變紅色。

### v1.1.3 更新

- **Netflix 原生風格字幕外觀**：預設改為無底色搭配 4 層柔和漸層感描邊（`outlineStyle: "soft"`），新增「Netflix 原生」作為第 1 款預設（共 5 款預設），並於「自訂細節」提供柔和／清晰硬邊切換；舊版未更動預設的使用者將自動升級。
- **生字標註準確度與 CEFR 分級強化**：排除句首人名、口語縮寫（如 `gonna`）、拉長語氣（如 `Nooooo`）與不規則過去式誤判（如 `found` → `find` A1），並過濾模型過度標註的已知單字、保留實用片語。
- **生詞本自然語音選取**：自動排除 macOS 搞笑與 Eloquence 機械語音，優先選用 Apple 優質／高品質（含中文系統標籤）、微軟自然語音或 Chrome 內建 Google 自然語音，並在非自然語音時提供下載引導。
- **免費 AI 速率節流、用量統計與介面細節**：強化 429 節流等待、自動消失 Toast、全寬免費額度進度條與紅主題協調配色。

### v1.1.2 介面更新

- 設定頁改成單層版面：字幕模式用三張附小預覽的選項卡挑選，下拉選單換成可用鍵盤操作（↑ ↓ Enter Esc）的自製元件。
- 第一次開設定頁會跳出資料使用說明。不同意也能用自備金鑰，之後想改用內建 AI，按「需要先同意使用條款」就會再看到同一份說明。
- 一切正常時不顯示狀態，只在連不上伺服器、金鑰無效、額度用完或還沒同意時提示怎麼處理。
- 今日免費額度改成進度條（已用 N%），用完變紅色。已經開始處理的那一集不會中途跳出「額度用完」。
- 外觀微調只留字幕大小和高度兩個滑桿，附即時預覽；拿掉「雙語合併顯示」和「拖曳調整位置」。原文字幕預設跟隨 Netflix。
- 圖示統一換成 [Lucide](https://lucide.dev)（ISC License），以本機 SVG sprite 打包，不載入外部資源。

### v1.1.0 全新極簡體驗

- **MultiSub 免費內建 AI**：安裝後無需設定任何 API Key 或註冊帳號，在設定頁同意資料使用說明後即提供 AI 字幕翻譯、生字標註與生詞本整理。
  - **每日免費 6 點額度**：每集影集消耗 `1` 點、電影（超過 900 句）消耗 `2` 點，等於每天免費看 **6 集影集或 3 部電影**。
  - 同一部影片在同一 UTC 日內重複觀看**不再重複扣點**；額度於每日 `UTC 00:00` 自動重置。
- **極簡現代化介面**：
  - **彈出選單（Popup）**：直覺的三模式切換、目標語言、即時免費 AI 剩餘額度顯示、一鍵「整理本集單字」，外觀微調收進摺疊抽屜。
  - **設定與生詞本（Options）**：精簡為 **3 個主分頁**（`一般設定`、`字幕外觀`、`生詞本`）與底部的 `關於與支持`；5 款一鍵字幕風格預設（預設「Netflix 原生」無底色柔和陰影）搭配即時預覽，所有進階 BYOK／Ollama 與快取管理收納於摺疊區塊中。
  - **透明費用統計**：在 `關於與支持` 分頁可查看免費 AI 已為你處理的字幕句數、影片數與累計估計 AI 費用；若覺得好用，歡迎透過 [Buy Me a Coffee](https://buymeacoffee.com/ncchen) 自由贊助分擔 API 成本。
- **生詞本**：一鍵把整集英文字幕依 CEFR（A1–C2）分級整理成生字卡片（附詞性、英文釋義、翻譯與原創例句），支援美式／英式發音朗讀，並可匯出 CSV / Anki 與 Markdown。
- **跨平台支援**：純標準 Chrome Manifest V3 擴充功能，Windows 與 macOS 的 Chrome（及 Chromium 核心瀏覽器如 Edge、Brave）皆可使用。

---

## AI 引擎選項

### 1. MultiSub 免費內建 AI（預設）
- 端點：`https://multisub-api.ncchen99.workers.dev`
- 免帳號、免金鑰，同意後即可使用，每日 6 點免費額度（6 集影集或 3 部電影）。

### 2. 進階：自備 API Key 或本機模型（BYOK / Ollama）
若超過每日免費額度，或想指定特定模型／完全離線運作，可在 **設定頁 → 一般設定 → AI 引擎 →「自備金鑰」** 切換，隨時也可一鍵切回免費內建 AI：

| 服務 | 預設推薦模型 |
|---|---|
| [Anthropic Claude](https://platform.claude.com/settings/keys) | `claude-haiku-5-5` |
| [OpenAI](https://platform.openai.com/api-keys) | `gpt-6-luna` |
| [OpenRouter](https://openrouter.ai/settings/keys) | `anthropic/claude-haiku-5.5` |
| [Google Gemini](https://aistudio.google.com/apikey) | `gemini-3.1-flash-lite` |
| **自訂 OpenAI 相容端點** | 支援本機 **Ollama**（`http://localhost:11434/v1`）、**LM Studio**（`http://localhost:1234/v1`）等，離線免費無上限 |

---

## 安裝方式

### 1. Chrome 線上應用程式商店（推薦）
MultiSub 已在 2026 年 12 月 12 日於 Chrome 線上應用程式商店公開上架，到 [MultiSub 的商店頁面](https://chromewebstore.google.com/detail/multisub/hcnghmmhpelilcegegddhklajlgdmcfm) 按「加到 Chrome」就能安裝，之後的版本會自動更新。

<p>
  <a href="https://chromewebstore.google.com/detail/hcnghmmhpelilcegegddhklajlgdmcfm"><img src="https://developer.chrome.com/static/docs/webstore/branding/image/iNEddTyWiMfLSwFD6qGq.png" height="58" alt="Available in the Chrome Web Store"></a>
</p>

商店上的版本要等 Google 審核通過才會更新，可能比這個 repo 的原始碼晚幾天。

### 2. 手動載入（開發者模式）
本專案為純 Vanilla JavaScript，**無需編譯或打包步驟**：

1. 下載本專案原始碼或 Release 的 `.zip` 並解壓縮。
2. 在 Chrome 網址列開啟 `chrome://extensions`，開啟右上角「開發人員模式」。
3. 點擊「載入未封裝項目」，選擇本專案中的 `extension/` 資料夾即可使用。

---

## 測試與打包

需要 Node.js 22+（專案無任何外部 npm 依賴）：

```bash
# 執行全部單元測試（純離線 mock，不觸發真實網路請求）
./tests/run.sh

# 執行真實 Chrome 端對端（E2E）測試（驗證免費內建 AI、極簡 UI 與 BYOK 流程）
ANTHROPIC_API_KEY="sk-ant-..." ./tests/run.sh --e2e

# 重新產生 Lucide 圖示 sprite（需要本機的 lucide-static 套件，見腳本開頭說明）
node scripts/build-icons.mjs <lucide-static/icons 資料夾>

# 打包 Chrome Web Store 上架用 zip（輸出至 dist/multisub-chrome-v1.1.4.zip）
./scripts/package.sh
```

---

## 隱私

沒有帳號、沒有廣告、沒有分析追蹤。預設的 MultiSub 免費內建 AI（`multisub-api.ncchen99.workers.dev`）僅接收翻譯／標註所需的字幕文字與用於每日額度的不可逆雜湊值，並提供 30 天匿名共享翻譯快取（不含任何個人識別資訊）。若切換至「Netflix 雙語字幕」或自備 API Key / 本機 Ollama，請求完全不會經過 MultiSub 伺服器。詳見 [PRIVACY.md](PRIVACY.md)。

---

## 授權與致謝

- 原始碼採用 [MIT License](LICENSE)。
- 介面圖示來自 [Lucide](https://lucide.dev) v0.460.0（ISC License），打包在 `extension/icons/lucide-sprite.svg`，授權全文見 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 內建 CEFR 詞表（`extension/data/cefr-wordlist-en.txt`）之授權詳見 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)（C1/C2 部分為 CC BY-SA 4.0，僅適用於該資料檔）。
- 特別感謝原作者 **[snch1211](https://github.com/snch1211)** 開發原版 [MultiSub](https://github.com/snch1211/multisub)；本專案由 **[ncchen99](https://github.com/ncchen99)** 移植為跨平台 Google Chrome 版本並維護免費 AI 服務。
