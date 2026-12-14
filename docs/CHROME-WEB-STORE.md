# MultiSub for Chrome — Chrome Web Store 上架資料表

> **上架狀態**：2026 年 12 月 12 日以 1.1.0 版公開上架。商店頁面：<https://chromewebstore.google.com/detail/multisub/hcnghmmhpelilcegegddhklajlgdmcfm>（擴充功能 ID `hcnghmmhpelilcegegddhklajlgdmcfm`）。之後上傳新版本時，沿用同一個項目更新即可。

## 商店資訊 (Store Listing)

- **名稱 (Manifest Name)**：`MultiSub`
- **簡短摘要 (Manifest Description)**：`Netflix 雙語字幕：疊上 Netflix 官方字幕、用 AI 翻譯，或在難字旁標上意思。`
- **類別 (Category)**：`教育`（Education）或 `無障礙工具`（Accessibility）— 建議選擇 **教育 (Education)** 或 **工作效率 (Productivity)**（依商店選單為準）
- **語言**：`中文（台灣）`
- **首頁網址**：`https://github.com/ncchen99/Multisub-Chrome`
- **支援網址**：`https://github.com/ncchen99/Multisub-Chrome/issues`
- **隱私權政策網址**：`https://github.com/ncchen99/Multisub-Chrome/blob/main/PRIVACY.md`

### 商店詳細說明（中文）

```
MultiSub 讓你在 Google Chrome（支援 Windows 與 macOS）觀看 Netflix 時，輕鬆享受流暢的雙語字幕與沈浸式語言學習體驗。安裝即可使用，不需要額外安裝任何桌面程式。

三種字幕模式隨心切換：
• Netflix 雙語字幕（預設・免設定）：同時顯示原文字幕與 Netflix 官方第二語言字幕，並自動對齊貼合相近的時間軸，避免上下兩行閃爍錯位。
• AI 翻譯雙語字幕：當影片沒有你想看的官方字幕時，透過自備 API Key 或本機模型即時分批翻譯成 12 種語言，並參考官方字幕建立集數專有名詞表，確保角色人名與術語一致。
• 生字標註模式：只顯示原文字幕，依據你選擇的 CEFR 英語程度（A2–C1）自動篩選難字、片語與慣用語，在單字旁邊直接標上簡短貼切的中文意思，不干擾追劇節奏。

內建完整的網頁設定與生詞本管理：
• 生詞本與語音朗讀：看英文影集時，點一下「整理本集單字」，背景自動將全集重點單字依 CEFR（A1–C2）分級整理，提供詞性、英文解釋、翻譯與完整例句，並支援美式／英式發音播放與 CSV / Markdown 匯出。
• 五款精選字幕外觀預設與即時預覽：預設即為「Netflix 原生」無底色柔和漸層描邊風格，亦可一鍵切換「經典雙語」、「極簡純白」、「電影院」、「學習專注」，並展開細節微調字體、行高、顏色、背景不透明度與描邊樣式（柔和／清晰硬邊）。
• 自備 API Key 與本機模型支援：支援 Anthropic Claude、OpenAI、OpenRouter、Google Gemini，以及任何 OpenAI 相容端點（例如本機 Ollama 或 LM Studio）。設定前會先進行單句連線測試，通過後才會儲存。
• 本機快取管理：翻譯與標註結果自動緩存於本機瀏覽器，重看免等待且不重複耗費額度。

隱私保護承諾：
• 無需註冊帳號、無廣告、無任何分析或追蹤程式碼。
• 所有設定、快取、生詞本與 API Key 皆僅儲存於本機瀏覽器儲存區，開發者不經手也不收集任何資料。
• 僅在您主動設定 AI 引擎並明確同意後，字幕文字才會從瀏覽器直接送往您選擇的 AI 服務。
• 本專案為開源社群工具，與 Netflix, Inc. 無任何官方關聯。
```

---

## 隱私權與權限審查理由 (Privacy Tab)

### 單一用途說明 (Single Purpose)
```
Provide bilingual subtitles, optional user-configured AI subtitle translation, inline CEFR vocabulary glosses, and episode vocabulary lists for Netflix videos watched in Google Chrome.
```

### 權限理由 (Permission Justifications)
- **`storage`**:
  `Stores user preferences (subtitle mode, target language, CEFR level, subtitle styles), episode translation/annotation caches, extracted vocabulary lists, and user-provided AI API keys strictly locally in chrome.storage.local.`
- **`unlimitedStorage`**:
  `Allows storing translation caches and episode vocabulary lists for multiple episodes without hitting the default 10 MB chrome.storage.local quota.`
- **`alarms`**:
  `Periodically checks for stalled background vocabulary extraction jobs and recovers interrupted tasks cleanly in the Manifest V3 service worker.`
- **網站存取權限 (`host_permissions` & `optional_host_permissions`)**:
  `"*://*.netflix.com/*" is required to capture subtitle tracks and render the bilingual subtitle overlay on Netflix video watch pages. The four named AI provider origins (api.anthropic.com, api.openai.com, openrouter.ai, generativelanguage.googleapis.com) allow direct BYOK API requests from the background service worker only after the user enters their own API key and gives explicit consent. Optional host permissions (http://*/*, https://*/*) are requested at runtime only when a user configures a custom OpenAI-compatible endpoint such as a local Ollama or LM Studio server.`
- **遠端程式碼 (Remote Code)**：`否，我不會使用遠端託管的程式碼`（所有 JavaScript 與詞表檔案均完整打包在擴充功能套件內）。
- **資料使用情形 (Data Usage)**：開發者不收集任何使用者資料（全部九項皆不勾選，三項合規聲明勾選；並提供 `PRIVACY.md` 網址透明說明使用者自選 BYOK AI 時由瀏覽器直連第三方 AI 服務之行為）。
