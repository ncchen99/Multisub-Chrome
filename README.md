<p align="center">
  <img src="extension/icons/icon-256.png" width="108" alt="MultiSub for Chrome">
</p>

<h1 align="center">MultiSub for Chrome</h1>

<p align="center">
  在 Google Chrome（Windows / macOS）看 Netflix 時，同時顯示兩種語言的字幕。<br>
  用 Netflix 官方字幕、自備 API Key / 本機 Ollama AI 翻譯，或在難字後面直接標上意思。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-555555" alt="Windows & macOS">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
</p>

<p align="center">
  <a href="PRIVACY.md">隱私權政策</a> ·
  <a href="docs/CHROME-SPEC.md">架構規格</a> ·
  <a href="THIRD-PARTY-NOTICES.md">第三方授權聲明</a>
</p>

> MultiSub for Chrome 是非官方的社群開源專案，移植自 [snch1211/multisub](https://github.com/snch1211/multisub)（原 macOS / Safari 版），與 Netflix 沒有任何關聯，也未經 Netflix 背書或贊助。

---

## 功能特色

| 模式 | 畫面上看到的 | 需要 AI 引擎 |
|---|---|---|
| **Netflix 雙語字幕**（預設） | 原文字幕 + Netflix 官方第二語言字幕，時間軸自動對齊貼合 | 不用 |
| **AI 翻譯雙語字幕** | 原文字幕 + AI 翻譯的第二語言字幕（支援 12 種語言），自動擷取集數專有名詞表 | 要 |
| **生字標註** | 只留原文字幕，依你的 CEFR 程度（A2–C1）在難字／片語後面加上簡短意思 | 要 |

其他內建功能（全部整合在 Chrome 擴充功能的**設定與生詞本網頁**，無需安裝任何桌面主程式）：

- **生詞本**：一鍵把整集英文字幕依 CEFR（A1–C2）分級整理成生字卡片（附詞性、英文釋義、翻譯與原創例句），支援美式／英式發音朗讀，並可匯出 CSV 與 Markdown。
- **字幕樣式即時預覽**：自訂字色、字體、行高、粗體、背景色與透明度、描邊顏色，變更立即同步到正在播放的 Netflix 分頁；也支援在影片上直接拖曳調整字幕高度。
- **本機快取管理**：翻譯與生字標註結果自動儲存在本機，重看同一集不需重複消耗 API 額度，並可在設定頁檢視與清除。
- **跨平台支援**：純標準 Chrome Manifest V3 擴充功能，Windows 與 macOS 的 Chrome（及 Chromium 核心瀏覽器如 Edge、Brave）皆可使用。

---

## AI 引擎支援（自備 API Key / 本機模型）

只需要在 MultiSub 設定頁（右鍵點圖示 → 選項，或從彈出選單點「設定頁」）填入自己的 API Key，通過連線測試後才會儲存：

| 服務 | 預設推薦模型 |
|---|---|
| [Anthropic Claude](https://platform.claude.com/settings/keys) | `claude-haiku-5-5` |
| [OpenAI](https://platform.openai.com/api-keys) | `gpt-6-luna` |
| [OpenRouter](https://openrouter.ai/settings/keys) | `anthropic/claude-haiku-5.5` |
| [Google Gemini](https://aistudio.google.com/apikey) | `gemini-3.1-flash-lite` |
| **自訂 OpenAI 相容端點** | 支援本機 **Ollama**（`http://localhost:11434/v1`）、**LM Studio**（`http://localhost:1234/v1`）等，離線免費使用 |

---

## 安裝方式

### 1. Chrome 線上應用程式商店
審核通過後會補上商店連結。

### 2. 手動載入（開發者模式）
本專案為純 Vanilla JavaScript，**無需編譯或打包步驟**：

1. 下載本專案原始碼或 Release 的 `.zip` 並解壓縮。
2. 在 Chrome 網址列開啟 `chrome://extensions`，開啟右上角「開發人員模式」。
3. 點擊「載入未封裝項目」，選擇本專案中的 `extension/` 資料夾即可使用。

---

## 測試與打包

需要 Node.js 22+（專案無任何外部 npm 依賴）：

```bash
# 執行全部單元測試
./tests/run.sh

# 執行真實 Chrome + Anthropic API 端對端（E2E）測試
ANTHROPIC_API_KEY="sk-ant-..." ./tests/run.sh --e2e

# 打包 Chrome Web Store 上架用 zip
./scripts/package.sh
```

---

## 隱私

沒有帳號、沒有分析追蹤、也沒有開發者伺服器。所有設定、API Key、翻譯快取與生詞本都只保存在你的本機瀏覽器（`chrome.storage.local`）。只有在你明確設定 AI 引擎並勾選同意後，字幕才會從瀏覽器直接送往你指定的 AI 服務。詳見 [PRIVACY.md](PRIVACY.md)。

---

## 授權與致謝

- 原始碼採用 [MIT License](LICENSE)。
- 內建 CEFR 詞表（`extension/data/cefr-wordlist-en.txt`）之授權詳見 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)（C1/C2 部分為 CC BY-SA 4.0，僅適用於該資料檔）。
- 特別感謝原作者 **[snch1211](https://github.com/snch1211)** 開發原版 [MultiSub](https://github.com/snch1211/multisub)；本專案由 **[ncchen99](https://github.com/ncchen99)** 移植為跨平台 Google Chrome 版本。
