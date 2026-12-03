# agy-plugin-cc — Gemini CLI / Antigravity CLI Companion for Claude Code

`agy-plugin-cc` 是 Claude Code 協作外掛，可透過 Gemini CLI 或 Antigravity CLI（`agy`）進行跨模型任務委派與程式碼審查，並提供務實與對抗性審查、MCP 工具及背景工作。

[English →](README.md) · 常見問題：[繁體中文](docs/FAQ.zh-TW.md) / [English](docs/FAQ.md)

本外掛移植自 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Apache-2.0），在保留熟悉的斜線命令與背景工作模型之同時，將行為調適至 Gemini/AGY 能力並記錄刻意之差異。

> **獨立專案。** `agy-plugin-cc` 由社群維護，**與 Google LLC 及 Anthropic 均無隸屬、背書或贊助關係**。「Gemini」與「Antigravity」為 Google LLC 的商標，「Claude」為 Anthropic 的商標，此處僅用於指稱本外掛所驅動的工具。這些工具需由你自行安裝與認證，送交其處理的內容適用各該工具自身的條款。`agy-plugin-cc` 不含任何遠端服務或裸 API 反代邏輯，亦不讀取任何 Antigravity 認證憑證；任務與審查委派皆以子行程啟動使用者本機原版 `agy` 之官方 headless print mode（stdin 傳遞提示詞、`stream-json` 收取結果）執行。

## 相關專案

[`three-lens`](https://github.com/arcobaleno64/three-lens) 是獨立的 Antigravity CLI（`agy`）外掛，用於以證據為本的多階段安全保證與弱點驗證。它原生執行於 Antigravity CLI 內。兩個專案都不會隨另一個一併提供，也不是使用另一個的必要條件。

---

## 從這裡開始

你需要 **Claude Code**、**Node.js ≥ 18**，以及**一個**支援的引擎：Gemini CLI ≥ 0.40 或 AGY ≥ 1.1.12。只需安裝並認證你選擇的引擎，不必兩者都裝。Gemini CLI 需要 Standard／Enterprise 帳戶或 API 金鑰；個人帳戶實務上以 AGY 為預設選擇。支援版本與認證細節請見[系統需求](#系統需求)。

### 從發布通道安裝

```
/plugin marketplace add arcobaleno64/agy-plugin-cc
/plugin install gemini@agy-plugin-cc
/reload-plugins
```

AGY 請用 `/gemini:setup --engine agy` 驗證所選引擎；auto／Gemini 請用 `/gemini:setup`。明確更新與釘選發布版的方式請見[安裝](#安裝)。

### 三個常見工作流程

| 目標 | 命令 |
|---|---|
| 對目前變更進行務實審查 | `/gemini:review --wait` |
| 對設計決策進行對抗性挑戰 | `/gemini:adversarial-review --wait 重點檢查 retry 邏輯` |
| 將較長任務交由背景執行 | `/gemini:rescue --background 調查失敗的測試` |

背景工作完成後，用 `/gemini:status` 與 `/gemini:result <job-id>` 取得結果。完整介面與各引擎差異請見[命令說明](#命令說明)。

---

## 為什麼選這個外掛？

`agy-plugin-cc` 是 Claude Code-native 的 companion bridge，適合在 Google Gemini CLI transition 期間同時保留 Gemini CLI 與 Antigravity CLI (`agy`) 路徑的使用者。

專案範圍與刻意取捨請直接參閱實測的 [Gemini／Antigravity 外掛比較](docs/COMPARISON.md)。

相較於 AGY-only、多宿主外掛，本專案保留 Gemini CLI 可用時的路徑，同時提供明確的 `--engine agy` 給正在遷移到 Antigravity CLI 的使用者。

- Claude Code-native 的 `/gemini:*` slash commands。
- 對目前 diff 或 branch 執行 pragmatic code review 與 adversarial review。
- 用 background task delegation 處理較長時間的 companion-agent 工作。
- Gemini model aliases、graceful model fallback 與 transient review retry。
- 單一宣告的 AGY 版本下限（1.1.12）取代七道相容閘門：過舊的 AGY 會被具名拒絕，而不是無聲降級。
- 兩個引擎皆以 stdin 傳遞 prompt——prompt 永不進入 argv。

| 需求 | 適合使用本外掛的情境 |
|---|---|
| Gemini CLI 仍可用 | 你需要 model selection、JSON output 與 stdin prompt delivery。 |
| 正在遷移到 AGY | 使用 `--engine agy` 作為完整支援的 Antigravity CLI 後端。 |
| 需要 adversarial review | 使用 `/gemini:adversarial-review`，可加 focus text。 |
| 需要 AGY-only 多宿主支援 | 可考慮 AGY-only plugin。 |

---

## 功能特色

- **`/gemini:rescue`** — 將調查、除錯或實作任務委派給所選的 Gemini CLI 或 AGY 引擎。可在前景執行或以背景工作方式分離執行。
- **`/gemini:transfer`** — 匯出當前工作區情境（git status、diff、接續指令）為結構化 JSON 快照，並輸出單引號跳脫之 AGY / Gemini CLI 接手命令（各平台皆印 POSIX Bash 形式，Windows 另加印 PowerShell 形式）。
- **`/gemini:review`** — 對當前 diff 或分支執行標準（務實）程式碼審查，找出真實 bug、缺漏之錯誤處理與未竟之程式路徑。加 `--deep` 可進行 agentic 探查、看 diff 以外的 repo 脈絡。
- **`/gemini:adversarial-review`** — 對當前 diff 或分支執行對抗性程式碼審查，挑戰設計決策，回傳含嚴重程度評級的結構化發現。
- **`/gemini:setup`** — 檢查 Gemini CLI / AGY 的可用性與 OAuth 狀態。
- **`/gemini:status`** — 查看作用中與已完成的背景工作。
- **`/gemini:result`** / **`/gemini:cancel`** — 取得或取消背景工作。
- **引擎自動偵測** — 兩個引擎皆為第一級支援；`auto` 因 JSON／model 合約先檢查 `gemini`，再檢查 `agy`。
- **兩個引擎皆以 stdin 傳遞提示** — 提示永不進入 argv，因此不受任何平台的 argv 長度上限截斷，其中的 metacharacter 也不會被重新解讀。
- **會話生命週期掛鉤** — 自動注入 `GEMINI_COMPANION_SESSION_ID`。會話結束時會**終止本會話仍在執行的背景工作**並移除其紀錄；其他會話的工作不受影響。已完成工作的結果會隨紀錄一併刪除，仍需要的請在會話結束前用 `/gemini:result` 取回。

---

## 系統需求

| 項目 | 版本 | 安裝方式 |
|---|---|---|
| Node.js | ≥ 18 | [nodejs.org](https://nodejs.org) |
| Gemini CLI | ≥ 0.40；使用 `gemini` 引擎時必須安裝 | `npm install -g @google/gemini-cli` |
| AGY | ≥ 1.1.12（強制）；已於 1.1.24、Windows 與 Ubuntu WSL2 live 驗證。過舊的 AGY 會被拒絕，並附上偵測到的版本與修正指令——低於 1.1.12 時，`--model` 與 `--effort` 在 headless 執行中會被接受後忽略，以 `/` 開頭的提示會被當成命令執行，也沒有 JSON envelope 可讀取答案。請執行 `agy update`。 | _(安裝指令見下)_ |
| Claude Code | 任意版本 | [claude.ai/code](https://claude.ai/code) |

**安裝 AGY**（使用 `--engine agy` 時必須安裝）：`curl -fsSL https://antigravity.google/cli/install.sh | bash`

**認證**：兩個引擎各自認證。Gemini 引擎請執行一次 `gemini`；AGY 引擎請互動式執行一次 `agy`。AGY 1.1.10+ 亦支援 Application Default Credentials (ADC) 與 Gemini Enterprise / Workforce Identity Federation (WIF)；1.1.13+ 另接受在 `settings.json` 設定 `modelProvider: "gemini"` 並帶入 `GEMINI_API_KEY`——這是設定檔路徑，因此不會出現在任何 `agy --help` 輸出中。Headless setup probe 無法可靠驗證 AGY 認證，因此 `/gemini:setup --engine agy` 會將其標為 unknown，直到真實 AGY 命令成功。`--probe-agy` 可為互動式登入定案（已在 AGY 1.5.16 重新實測）。`GEMINI_API_KEY` 路徑無法以此驗證：AGY 不檢查 key 就拒絕 key 帳號的這個探測（依其 1.5.11 版本說明；已在 1.5.16 實測，亂填的 key 也得到同一句回覆），因此回報 `unknown` 並說明原因。在先前唯一實測過的 AGY 1.1.15 上，帶 key 時曾回報 `verified`。未設定 key 時回報 `unknown` 並轉述 AGY 自己的診斷訊息，而非誤判為登出。ADC 與 Enterprise/WIF 尚未測試——若在那兩條路徑上帳號可用卻被判為 `logged-out`，請視為本專案的缺陷並回報。

> **Gemini 引擎現在需要 Standard／Enterprise 帳戶或 API 金鑰。** Google 已於 2026-06-18 終止消費級 Gemini CLI 存取。個人帳戶下 gemini CLI 0.53.1 仍可安裝、`--version` 也正常，但所有請求都回 `API key not valid`（`API_KEY_INVALID`）——2026-08-04 實測。AGY 引擎不受影響，實務上就是預設引擎；若 `auto` 選到未認證的 gemini binary，請改用 `--engine agy` 或設定 `GEMINI_ENGINE=agy`。

> **重要提示（貼近現實）：**
> - **2026-06-18 consumer transition**：Google 宣布免費／個人版、Google AI Pro、Google AI Ultra 的 Gemini CLI requests 於此日期後停止服務；Standard/Enterprise access 維持。詳見 Google 的 [Gemini CLI to Antigravity CLI announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)。
> - **模型可用性會隨 CLI 版本漂移。** 2026-08-05 實測 Gemini API 模型清單，`gemini-3.5-flash` 與 `gemini-3.6-flash` 已為 GA，`gemini-3.5-pro` 仍不存在——2026-06-02 實測時兩個 3.5 id 都回 `404 ModelNotFound`。若所請求 id 不可用，外掛會優雅降級至 GA 模型。詳見 [模型別名](#模型別名) 與 [docs/MODEL_COMPARISON.md](docs/MODEL_COMPARISON.md)。

---

## 安裝

### 發布通道（marketplace 來源追蹤 `main`）

```
# 1. 加入 marketplace
/plugin marketplace add arcobaleno64/agy-plugin-cc

# 2. 安裝外掛
/plugin install gemini@agy-plugin-cc

# 3. 重新載入外掛
/reload-plugins
```

此 marketplace 的來源追蹤 repository 的 `main` 分支，但這**不表示**每次啟動 Claude Code 都一定會自動安裝並啟用新程式碼：

- Claude Code 依本外掛 manifest 中的明確版本號辨識更新。既有安裝只會在該版本號提高時更新（通常隨正式發布進行）；若 `main` 只有新 commit、manifest 版本號不變，該 commit 不會被當成外掛更新交付。
- 第三方 marketplace 預設關閉自動更新。如要啟用，請開啟 `/plugin`，選擇 **Marketplaces** → **agy-plugin-cc** → **Enable auto-update**。啟用後，Claude Code 會在啟動時檢查 marketplace，並更新 resolved version 已變更的已安裝外掛。
- 若 Claude Code 顯示外掛已更新，請先執行 `/reload-plugins`，再於目前 session 使用。因此，僅打開 Claude Code 不能保證剛發布的版本已經生效。

若不啟用自動更新，可明確執行：

```
/plugin marketplace update agy-plugin-cc
/plugin update gemini@agy-plugin-cc
/reload-plugins
```

### 釘選發布版（指定某個已發布版本）

將 marketplace 釘到某個 release 標籤——例如 `v0.24.1`：

```
/plugin marketplace add arcobaleno64/agy-plugin-cc@v0.24.1
/plugin install gemini@agy-plugin-cc
/reload-plugins
```

> Claude Code 從 git tree 安裝外掛，**並非**從 GitHub Releases 的 tarball——`@<tag>` 選的是 [Release](https://github.com/arcobaleno64/agy-plugin-cc/releases) 背後的 git 標籤。即使啟用 marketplace 自動更新，釘選的 marketplace 仍會停在該標籤。若要移至另一個 release，請先移除既有 marketplace（這也會解除安裝由它安裝的外掛），再以新標籤加入 repository、重新安裝外掛，最後執行 `/reload-plugins`。

接著對 `auto`／Gemini 執行 `/gemini:setup`，或對 AGY 執行 `/gemini:setup --engine agy`。只需安裝所選引擎的 dependency；若缺少，setup 會提供對應安裝選項。

若 Gemini 已安裝但尚未完成認證，請執行：

```
!gemini
```

---

## 快速開始

```
# 將任務委派給 Gemini（前景執行）
/gemini:rescue 調查為什麼 auth middleware 對有效 token 回傳 401

# 背景執行，稍後查看結果
/gemini:rescue --background 為 UserService 類別新增單元測試
/gemini:status

# 對當前 diff 執行對抗性審查
/gemini:adversarial-review

# 聚焦特定面向的審查
/gemini:adversarial-review 重點關注工作佇列中的競態條件
```

---

## 命令說明

### `/gemini:rescue [提示]`

將任務委派給 Gemini。若未提供提示，則從 stdin 讀取。

| 旗標 | 說明 |
|---|---|
| `--background` | 分離執行；立即回傳工作 ID |
| `--write` | 宣告本次執行預期會修改檔案。預設關閉。gemini 上它加的是 `--yolo`，那確實決定寫入工具是否存在；AGY 上它只是在 `--add-dir` 與 `--new-project` 之間擇一，兩者都會將執行定位到你的版本庫，且**都不會限制寫入能力**，故在 AGY 上這是意圖宣告而非邊界——詳見 [安全性](#安全性) |
| `--resume-last` | 繼續最近一次的 Gemini 工作階段。**在 gemini 引擎上與 `--write` 併用會被拒絕**：`gemini --resume` 只接受 `latest` 或索引數字，無法指名特定對話，接續到的可能是別的專案——而編輯會落到那裡。請改用 `--engine agy`（以 id 釘住對話），或不帶 `--write` 接續。 |
| `--fresh` | 強制開啟全新 Gemini 工作階段，忽略可接續的執行緒 |
| `--engine <gemini\|agy\|auto>` | 覆蓋引擎選擇 |
| `--model <別名\|ID>` | 指定模型。Gemini 解析其別名；AGY 接受 `agy models` 列出的精確 ID 或基礎模型名稱（AGY 1.3.4+，可搭配相容的 `--effort`）。雙引擎（`--engines gemini,agy`）審查不可使用 `--model`。 |
| `--effort <low\|medium\|high\|xhigh>` | Gemini 將 effort 映射為模型；AGY 原生傳遞 `low`、`medium`、`high` 或 `xhigh`（`xhigh` 需支援的 AGY 1.5+ 模型家族）推理強度，可單獨使用或搭配相容的 AGY `--model`。 |

### `/gemini:transfer [instructions...]`

匯出當前工作區情境（git diff、status、接續指令），並產生可直接複製執行的 CLI 接手命令（`agy`/`gemini`），移交給獨立終端機進行互動開發。包含自動化機密遮蔽（`.env*`、憑證）與 Git 衝突安全鎖定。產生的命令僅供使用者自行貼上執行，plugin 不會代為執行。

| 旗標 | 說明 |
|---|---|
| `--engine <gemini\|agy\|auto>` | 決定輸出哪一種接手命令；`auto`（預設）兩種都印 |
| `--model <ID>` | 帶入產生之終端機指令的模型指定。AGY 接受 `agy models` 列出的精確 ID 或基礎模型名稱（AGY 1.3.4+） |
| `--effort <low\|medium\|high\|xhigh>` | 帶入產生之 AGY 終端機指令的推理強度（`low`、`medium`、`high` 或 `xhigh`；`xhigh` 需支援的 AGY 1.5+ 模型家族，可與相容的 AGY `--model` 併用）。產生的 **gemini** 指令則完全不帶 effort 旗標 |

### `/gemini:review`

對當前工作樹或分支 diff 執行標準、務實之審查——真實 bug、缺漏之錯誤處理、未竟之程式路徑。不可導向、不接受焦點文字；如需挑戰特定決策請用 `/gemini:adversarial-review`。

| 旗標 | 說明 |
|---|---|
| `--wait` / `--background` | 前景或分離執行 |
| `--deep` | Agentic 審查——讓 Gemini 探查 diff 以外的 repo 脈絡（較慢、較耗 token；gemini 引擎） |
| `--base <ref>` | 與特定 git ref 比較 |
| `--scope <auto\|working-tree\|branch>` | Diff 範圍 |
| `--engine <gemini\|agy\|auto>` | 覆蓋引擎 |
| `--model <別名\|ID>` | 指定模型 |
| `--effort <level>` | Gemini 的模型選擇；AGY 的原生推理強度（`low`、`medium`、`high`，以及支援的 AGY 1.5+ 模型上可用的 `xhigh`），可單獨使用或搭配相容 `--model` |
| `--engines gemini,agy` | 同時以兩個引擎各跑一次獨立的盲審。與 `--engine` 互斥，且不可與 AGY 的模型選擇併用 |

### `/gemini:adversarial-review [焦點]`

對當前工作樹或分支 diff 執行對抗性審查。

| 旗標 | 說明 |
|---|---|
| `--deep` | Agentic 審查——讓 Gemini 探查 diff 以外的 repo 脈絡（較慢、較耗 token；gemini 引擎） |
| `--base <ref>` | 與特定 git ref 比較 |
| `--scope <auto\|working-tree\|branch>` | Diff 範圍 |
| `--engine <gemini\|agy\|auto>` | 覆蓋引擎 |
| `--model <別名\|ID>` | 指定模型 |
| `--effort <level>` | Gemini 的模型選擇；AGY 的原生推理強度（`low`、`medium`、`high`，以及支援的 AGY 1.5+ 模型上可用的 `xhigh`），可單獨使用或搭配相容 `--model` |

### `/gemini:setup`

印出 Node、Gemini CLI 與 AGY 的可用性及認證狀態。

| 旗標 | 說明 |
|---|---|
| `--engine <agy\|gemini>` | 回報該引擎的就緒狀態，而非 auto 路由的預設引擎 |
| `--probe-agy` | 以唯讀問題驗證 AGY 登入狀態。**免費**——`/quota` 由帳號作答，不會起 turn。本外掛會執行的 AGY 版本都夠新；只有在版本字串完全讀不到時 probe 才會拒絕，setup 會明說 |
| `--probe-gemini` | 發出一次真實請求以驗證已儲存的 Gemini 憑證。**不免費**——憑證已失效時不花錢（API 在生成前就拒絕），但憑證有效時會花掉一次 turn。在 `--engine agy` 下會被跳過，並在 `nextSteps` 說明 |
| `--enable-review-gate` / `--disable-review-gate` | 切換停止時的審查閘門（見 [Review Gate（可選）](#review-gate可選)） |

未加 probe 時，Gemini 的就緒狀態是從磁碟判讀的，而那只能證明過期：`oauth_creds.json` 存在且已過期會回報 `partial`；只存在於 OS keychain 的憑證則完全無法判斷（gemini CLI 0.53.1 會把該檔遷入 keychain 並刪除）。`geminiCredentialSource` 會指出實際滿足檢查的是哪一個憑證來源。

### `/gemini:status [工作-ID]`

列出作用中與近期的背景工作。傳入工作 ID 以查看單一工作。

| 旗標 | 說明 |
|---|---|
| `--wait` | 阻塞直到工作完成（需提供工作 ID）。等待 4 分鐘後放棄並回報當下狀態——工作本身仍在跑，可再次 `--wait` 或稍後用 `/gemini:result` 收取 |
| `--all` | 顯示所有工作，不限本次會話 |

### `/gemini:result [工作-ID]`

取得已完成工作的輸出內容。若工作帶有 Gemini session ID，輸出中會包含 `Resume in Gemini: gemini --resume <session-id>`——將該命令貼到終端機即可直接在 Gemini CLI 中接續工作階段。

### `/gemini:cancel [工作-ID]`

取消執行中或佇列中的背景工作。

---

## MCP 工具

本外掛同時提供一個 MCP server（`.mcp.json` → `scripts/gemini-mcp.mjs`），讓 agent 不必等人手打斜線命令就能驅動它。**這個介面並非上面命令表的鏡像**——判斷某個功能是否構得到之前，兩張表要一起看。

| 工具 | 必填 | 選填 | 保證唯讀 | 連外 |
|---|---|---|---|---|
| `gemini_rescue` | `workspace`、`prompt` | `write`、`model`、`effort`、`engine`、`timeout` | 否 | 是 |
| `gemini_review` | `workspace` | `base`、`scope`、`model`、`effort`、`engine`、`deep`、`timeout` | 否 | 是 |
| `gemini_adversarial_review` | `workspace` | `base`、`scope`、`model`、`effort`、`engine`、`deep`、`focus`、`timeout` | 否 | 是 |
| `gemini_job_status` | `workspace`、`jobId` | — | 是 | 否 |
| `gemini_job_result` | `workspace`、`jobId` | — | 是 | 否 |
| `gemini_job_cancel` | `workspace`、`jobId` | — | 否 | 否 |

`workspace` 每個工具都必填，且必須是既存目錄的絕對路徑。這裡沒有隱含的「當前目錄」：server 由 `.mcp.json` 在 session 啟動時起一次，不是每次呼叫從 shell 起。

**前三個會排入背景工作並立即回傳** `jobId`。那個回應裡沒有結果——要以 `gemini_job_status` 輪詢，再用 `gemini_job_result` 取回。**起了不收等於白花錢**，這是本外掛最貴的失敗模式。

**未要求寫入在舊版 AGY 上仍是意圖，而非跨所有支援版本的通用沙箱。** `gemini_rescue` 的 `write` 預設為 false，兩個 review 工具也沒有 write 選項。在 AGY 上，非 `--deep` diff 審查一律在空暫存 `cwd` 隔離啟動；當 `agy --help` 宣告支援 `--settings` 時（1.5.16 實測），本外掛額外傳入一次性 `--settings` 工具層拒絕規則：`review-diff` 模式封鎖 `read_file(*)`、`write_file(*)`、`command(*)`、`mcp(*)`、`read_url(*)`、`execute_url(*)`；唯讀（`read-only`）模式封鎖寫入、指令、MCP 與 URL 工具並對受掃描上限約束（最多 5,000 筆、深度 6）的工作區 `.env`/`.env.<suffix>`/`*.env`/`.npmrc`/`.netrc`/金鑰與憑證檔加上相對路徑 `read_file(...)` 拒絕規則；`--write` 模式保留 `command` 能力並僅針對檔案工具防護 `.git/` 與掃描到的機密檔。`--deep` 審查與一般工作亦會在啟動前檢查目錄／Git 根目錄與 `.agents`/`.agent`/`_agents`/`_agent` 自動載入設定，發現異常或設定時 fail-closed 拒跑（原生 CLI 提供嚴格布林 `--allow-repo-hooks`，MCP 工具則刻意不提供）。向下相容至 `1.1.12` 的舊版 AGY 省略 `--settings`，且 `--write` 工作仍具執行指令能力，因此執行前後仍會比對工作區、回報完整防護遙測（`initPermissionModeMatches`、`secretScanComplete`、`degradedReason`），且三者維持標註 `readOnlyHint: false` 與 `destructiveHint: true`。詳見 [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) §7.2。

**三個 job 工具以 job id 定址，且刻意跨 session。** 持有 id 的呼叫者已經指明了是哪個 job，那道用來讓**發現**路徑保持誠實的 session 過濾對他們毫無作用——而套上去反而直接弄壞它們，因為這個 server 從來收不到 session id（見下）。

**在此排入的工作不屬於任何 session。** `.mcp.json` 沒有任何途徑讓 server 得知 `GEMINI_COMPANION_SESSION_ID`：`SessionStart` hook 只能匯出到 `CLAUDE_ENV_FILE`，那只到得了之後的 Bash 命令，到不了與其一同啟動的 server。v0.18.0 之前這些無主工作被歸到「別的 session 的」那一側，因此在 `/gemini:status` 看不到、也無法取消。現在會顯示了——「沒人能說它屬於誰」與「它屬於別人」是兩件不同的事。

### 僅限斜線命令（明列缺口）

列出來是為了讓缺口可見，而不是等人踩到：`/gemini:setup` 與其 probe 旗標（本質上是互動式的）、`/gemini:transfer`（會寫入工作區內的快照，且需要模型自行撰寫 instructions 檔）、`--resume-last`、`--engines gemini,agy` 都不在這個介面上——請改用斜線命令或 CLI。三個會花費 turn 的 MCP 工具都接受整數 `timeout`；省略時採各引擎預設值。每次 `gemini_rescue` 都是全新的 turn。[Review Gate](#review-gate可選) 由 `/gemini:setup` 設定，該設定**以 workspace 為單位存放在磁碟上**，因此跨 session 持續有效，並且在每個版本庫都要各自啟用一次。

---

## Review Gate（可選）

可選的閘門，當有 `--write` 工作完成或帶著 partial output 返回時，在 Claude Code 停止前自動執行對抗性審查。預設停用；partial 也計入，因為檔案可能已被修改。

它的作用域有三點容易誤解：

- **每個 agent turn 結束都會跑**，不是 session 結束才跑一次——Claude Code 的 `Stop` hook 是逐 turn 觸發的。
- **它找的 `--write` 工作是整個 workspace 裡的任何一個**，不限本次 session（`stop-review-gate-hook.mjs` 讀的是整個 workspace job store）。透過 MCP 工具排入的 write 工作不帶 session id，session 結束時不會被清掉，因此會持續讓閘門保持武裝，直到 50 筆的 job store 把它擠掉。
- **啟用／停用的設定以 workspace 為單位存在磁碟上**，重啟後仍有效，且每個版本庫都要各自啟用一次。

透過 `/gemini:setup` 啟用或停用：

```
# 啟用
/gemini:setup --enable-review-gate

# 停用
/gemini:setup --disable-review-gate
```

啟用後，若審查回傳 `needs-attention`，Claude Code 將被阻止停止並顯示發現摘要。執行 `/gemini:adversarial-review --wait` 查看完整發現，決定是否接受或修正後再繼續。

---

## 模型別名

| 別名 | 對應模型 | 說明 |
|---|---|---|
| `flash` / `flash3` | `gemini-3-flash-preview` | Gemini 3 Flash（preview） |
| `pro` / `pro3` | `gemini-3.1-pro-preview` | Gemini 3.1 Pro（preview） |
| `flash25` | `gemini-2.5-flash` | 穩定 2.5 Flash（GA） |
| `pro25` | `gemini-2.5-pro` | 穩定 2.5 Pro（GA） |
| `lite` / `fast` | `gemini-2.5-flash-lite` | 高效低成本（GA） |
| `lite3` | `gemini-3.1-flash-lite` | Gemini 3.1 Flash-Lite（GA，低成本） |

### 模型別名說明

- 別名與推理強度等級集中於單一來源——`plugins/gemini/scripts/lib/model-map.mjs`——且 `npm test` 會以其驗證上表，二者不致漂移。
- **推理強度對映**（於提供 `--effort` 但未給 `--model` 時套用）：`none`/`minimal` → `gemini-2.5-flash-lite`；`low`/`medium` → `gemini-3-flash-preview`；`high`/`xhigh` → `gemini-3.1-pro-preview`。
- **CLI probe snapshot。** 上表最後於 2026-08-05 對 Gemini API 模型清單複驗，所用的六個 id 全數有效。Google 可能隨時下架 preview id。若某別名無法解析，以 `--model <精確 ID>` 覆蓋——任何非已知別名之值將原樣透傳給 CLI。
- **Gemini 3.5 可用性已變動。** 2026-06-02 實測時 `gemini-3.5-flash` 與 `gemini-3.5-pro` 皆回 `404 ModelNotFound`；至 2026-08-05，`gemini-3.5-flash` 已為 GA，`gemini-3.5-pro` 仍不存在。未知或不可用 model ID 會優雅降級至 GA fallback。
- **模型優雅降級。** 若所請求之 model id 在你的 gemini CLI 上找不到（preview/已退役 id，或 CLI 版本落差），外掛會**以 GA fallback `gemini-2.5-flash` 重試一次**並印出明確提示——讓過時 id 優雅降級，而非硬性失敗。
- **AGY 的 model 與推理強度選擇。** 以 `--model` 傳入 `agy models` 所列的精確 ID 或基礎模型名稱（AGY 1.3.4+），並／或傳入原生 `--effort <low|medium|high|xhigh>`（`xhigh` 需支援的 AGY 1.5+ 模型家族）。相容的 `(model, effort)` 組合可併用，不相容的組合會由 AGY 於執行期拒絕（回報 `model-unavailable`）。AGY 的 model ID 不是 Gemini alias、`none`/`minimal` 等級僅限 Gemini 引擎；雙引擎審查不可使用 `--model`，因為 model ID 具引擎特性。

---

## 引擎路由

在 `auto` 模式下，外掛依以下優先順序選擇可用引擎：

1. **`gemini` CLI** — 透過 stdout 輸出；支援 stdin 提示傳遞。
2. **`agy`** — 第一級支援引擎及 `auto` 的第二候選；以 stdin 接收 prompt，不帶 `--print`。低於宣告下限（1.1.12）的 AGY 在偵測階段即被拒絕。

可透過 `--engine` 旗標或 `GEMINI_ENGINE` 環境變數覆蓋。

> **唯有 gemini 具備 CLI 實際會使用的憑證時，才算可用。** 認定來源為 `GEMINI_API_KEY`／`GOOGLE_API_KEY`、`~/.gemini/oauth_creds.json`，或 Gemini CLI 0.53.1 存放於作業系統 keychain 的兩個項目（`gemini-cli-api-key/default-api-key`、`gemini-cli-oauth/main-account`）。keychain **只檢查存在與否**，絕不讀取其值；可用 `GEMINI_COMPANION_DISABLE_KEYCHAIN=1` 關閉探測，代價是 `auto` 可能略過憑證已看不見的 gemini。詳見 [`PRIVACY.md`](PRIVACY.md)。有一種情況刻意不偵測：當 keychain 不可用時，CLI 會退回一個所有 service 共用的加密檔案，其存在與否無法區分是 gemini 憑證還是其他 token，因此不做臆測——該情境請直接使用 `--engine gemini`。

> **AGY 選擇機制：** 以 `--model` 傳入 `agy models` 所列的精確 ID 或基礎模型名稱（AGY 1.3.4+），並／或使用原生 `--effort <low|medium|high|xhigh>`（`xhigh` 需支援的 AGY 1.5+ 模型家族）。相容的 `(model, effort)` 組合可併用，不相容組合由 AGY 於執行期拒絕；Gemini alias 與 `none`/`minimal` 等級在 AGY 端會被拒絕，且雙引擎審查不可使用 `--model`，因為 model ID 具引擎特性。Gemini 仍維持其獨立的 alias 與 effort-to-model 映射。

> **AGY 以原生 JSON envelope 作答。** `--output-format stream-json` 會於 stdout 即時串流輸出 `init`、工具與步驟進度以及漸進式 delta，最後再送出權威終端 envelope（中途結束時亦含 `finished_reason`，例如 `print_timeout` 或 `interrupted`），讓 `/gemini:status` 與工作記錄檔在執行中即時更新，且不需任何 brain root。AGY 審查另會傳入 `--json-schema`（`schemas/review-output.schema.json`），於未中斷的 `SUCCESS` `result` 事件直接讀取 `structured_output`（若被中斷則回退解析 `response` 或搶救的串流 delta）。一項後果：AGY 結果不再顯示推理摘要區塊——envelope 只有 `thinking_tokens` 計數、沒有 thinking 文字。Gemini 引擎不受影響，其推理摘要取自 stderr。
>
> 磁碟 transcript 仍會被讀取，但僅限一種情況，且不再是版本 fallback：AGY 在印出任何東西之前就被殺掉。那個 turn 已經跑過、已經計費，而 transcript 是它產出內容唯一倖存的副本。有印出 envelope 的執行完全不會碰它。已知 brain root 為 `~/.gemini/antigravity-cli/brain` 與 `~/.antigravity-cli/brain`；兩者皆不存在時，該搶救路徑就不會啟動，執行會如實回報它真正遇到的逾時。

---

## 安全性

- **Stdin 傳遞**：兩個引擎的每一個 prompt 都透過子程序 `stdin` 傳遞（AGY 即時回合與審查使用 `spawn`／`runCommandStreaming`；Gemini 與探測使用 `spawnSync`／`runCommand`），不進入 argv。positional 路徑與其 24,000 字元上限已隨 AGY 版本下限一併移除——需要它們的那些版本在引擎偵測階段就被拒絕。
- **Windows process 邊界**：Gemini 的 npm `.cmd` shim 以 `shell:true` 啟動，但 prompt 留在 stdin，argv 只有已驗證旗標。AGY 必須解析成絕對 `.exe`，並固定以 `shell:false` 啟動。
- **Git process 邊界**：repository-derived ref 一律以 literal argv 與 `shell:false` 傳給 Git（Windows 亦同）；Git helper 不繼承 `.cmd` wrapper fallback。此處與上游 Codex 外掛 [v1.0.6 移除 Git shell expansion](https://github.com/openai/codex-plugin-cc/releases/tag/v1.0.6) 的 hardening 方向一致。
- **DEP0190 警告屬無害**：於 Windows 上可能見到 `(node:NNN) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities, as the arguments are not escaped, only concatenated.`。此處**可安心忽略**——該 deprecation 針對的是在 `shell: true` 下把*提示內容*放入 argv，但本外掛的 gemini 引擎從不如此：提示走 stdin，僅受控旗標進入 argv（且各自驗證，如 model id 須符合 `^[A-Za-z0-9][A-Za-z0-9._-]*$`）。此警告是 Node 對該通用模式的提醒，並非本程式路徑中的實際注入點。
- **未啟用 AGY sandbox**：AGY 1.1.10 在 `--sandbox` 下加入 `.git` 規則，但該旗標不是 filesystem path boundary，本外掛刻意從不傳入。因此 review 與委派任務不會從該模式取得 `.git` 保護。
- **憑證處理**：本外掛絕不讀取 Antigravity（`agy`）認證憑證；`gemini` 引擎側僅透過 `getGeminiLoginStatus()` 讀取 `~/.gemini/oauth_creds.json` 之過期時間戳，並僅檢查兩筆固定 `gemini-cli-*` 作業系統 keychain 項目是否存在，從不讀取、記錄、複製或傳輸任何憑證機密值。
- **`.gitignore`**：transfer 快照的 `gitDiff` 欄位裝的是完整未提交 diff，因此 `/gemini:transfer` 在建立目錄時會寫入內容為 `*` 的 `.omc/.gitignore`——快照在**你的**版本庫裡就被排除，不只在本專案內。v0.19.0 之前該排除僅存在於本專案自己的 `.gitignore`，在其他版本庫只是「未追蹤」而非「已忽略」，`git add -A` 會一併提交。已存在的 `.omc/.gitignore` 不會被覆寫。工作狀態與日誌則完全不在版本庫內——詳見 [運作原理](#運作原理)。

**送出哪些資料、保留在何處、讀取了什麼**——包含唯一一條不需明確命令即會傳輸的路徑——記載於 [`PRIVACY.md`](PRIVACY.md)（英文）。

---

## 安裝與認證疑難排解

| 症狀 | 原因 | 解法 |
|---|---|---|
| `gemini: not found` | 未安裝 Gemini CLI | `npm install -g @google/gemini-cli`，或執行 `/gemini:setup` 接受安裝提示 |
| `npm: not found` | PATH 中缺 Node/npm | 自 [nodejs.org](https://nodejs.org) 安裝 Node.js ≥ 18 |
| setup 顯示 `gemini auth: No credentials …` | 未完成 OAuth | 執行一次 `!gemini` 並完成瀏覽器登入 |
| setup 顯示 `… token expired` | OAuth token 已過期 | 再次執行 `!gemini` 以更新憑證 |
| `Status: partial (AGY available …)` | Gemini CLI 不可用但 AGY 存在 | 直接使用 `--engine agy`；setup 因無法非互動驗證 AGY 的獨立 OAuth flow，會維持 auth `unknown` |
| Windows：命令可解析但執行失敗 | `.cmd` wrapper／PATH | 確認 `where gemini` 可解析；外掛以 `shell: true` 啟動裸命令名以尋得 `.cmd` shim |
| `--engine agy` 回報找不到 brain 根目錄 | AGY 尚未建立 brain 目錄，或其位於未知位置 | 先執行一次 `agy` 讓其建立 brain 目錄。已知路徑：`~/.gemini/antigravity-cli/brain`（已於 Windows、macOS AGY 1.0.7 與 Linux AGY 1.1.2 驗證）與 `~/.antigravity-cli/brain`（較舊的 Linux 1.0.2，回報）；若不同請開 issue 回報其位置 |

Gemini 引擎請執行一次 **`!gemini`**——外掛即以呼叫 `gemini` 自身完成 OAuth，**並無** `gemini login` 子命令。AGY 引擎請互動式執行一次 `agy`，或改用非互動憑證（1.1.10+ 的 ADC／WIF，或 1.1.13+ 在 `settings.json` 設 `modelProvider: "gemini"` 並帶 `GEMINI_API_KEY`）；其獨立 OAuth 狀態不由 Gemini 的 `~/.gemini/oauth_creds.json` 推定。AGY binary 存在但 auth 無法驗證時，setup 會回報 `partial`。

---

## 運作原理

```
Claude Code
  └─ /gemini:rescue "提示"
       └─ gemini-companion.mjs task
            ├─ detectEngine()        → gemini | agy
            ├─ buildCliArgs()        → 依版本組合引數
            ├─ runCommandStreaming() → spawn（即時 AGY stream-json 串流）
            │    └─ 或 runCommand()  → spawnSync（Gemini 與探測）
            │    input: prompt       ← Gemini + AGY ≥1.1.2
            └─ renderTaskResult()   → Markdown 輸出至 Claude
```

背景模式會產生一個分離的 `task-worker` 子程序並立即回傳工作 ID，可透過 `/gemini:status` 查詢；即使 Claude 會話中斷，背景結果仍然存在。

工作狀態寫入 Claude Code 為每個外掛各自配置的資料目錄——`$CLAUDE_PLUGIN_DATA/state/<workspace>-<hash>/`，內含 `state.json` 以及每個工作各一份 `.json` 與 `.log`，最多保留最近 50 筆。**第 51 個工作會刪掉最舊的那個已完成工作**，其結果隨即消失——不論你先前是否讀過，`/gemini:result` 都再也取不回來。外掛會印出警告並列出被刪除的工作，所以這件事不會無聲發生；queued 或 running 的工作永遠不會被刪。在 Claude Code 之外、該變數未設定時，改用 `<系統暫存目錄>/gemini-companion/<workspace>-<hash>/`；該處會被作業系統定期清理，故跨越清理週期仍在執行的工作可能消失。可設定 `GEMINI_COMPANION_DATA` 自行指定位置。

工作區內的 `.omc/` 是另一回事：它只存放 `/gemini:transfer` 快照，不存工作狀態。

---

## 與 codex-plugin-cc 的對應

本外掛為 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 的高保真移植版：斜線命令介面、背景工作模型與 state/result/status/cancel 流程皆鏡像上游，執行後端則為 Gemini CLI 與 AGY 引擎，而非 Codex app server。

逐命令的相容性對照表，以及執行時、審查、沙箱與接續四項差異，見 [`docs/parity.zh-TW.md`](docs/parity.zh-TW.md)。對照特定上游版本的稽核快照存於同一目錄。

---

## 技能

本外掛捆綁三個供 Claude Code 使用的技能：

| 技能 | 用途 |
|---|---|
| `gemini-cli-runtime` | 執行時合約 — 如何呼叫 `gemini-companion task` |
| `gemini-result-handling` | 結果呈現規則（嚴重程度、推理、證據邊界） |
| `gemini-prompting` | 提示組合指南（XML 標籤、輸出合約） |

---

## 已知限制

以下限制已記錄在案，但都不阻礙使用——詳見所連結之章節：

- **模型與存取可用性會漂移。** Google 已宣布 2026-06-18 consumer Gemini CLI transition；Gemini CLI 提供的 model IDs 也會隨版本變動。對不可用的 Gemini model ID，本外掛保留 GA fallback。詳見 [模型別名說明](#模型別名說明) 與 [docs/MODEL_COMPARISON.md](docs/MODEL_COMPARISON.md)。
- **`/gemini:review` 為 prompt／CLI adapter，非原生審查器。** 其將 diff 連同審查 prompt 送出並解析結構化 JSON，而非透過 app-server 審查器，故反饋深度有別於原生。詳見 [Codex app server 與 Gemini CLI adapter](#codex-app-server-與-gemini-cli-adapter)。

---

## 支援管道

- **安裝或認證失敗**——先查 [安裝與認證疑難排解](#安裝與認證疑難排解)，多數安裝與 OAuth 症狀都在該表內。
- **行為與 `codex-plugin-cc` 不同**——回報前請先看 [docs/known-diffs.md](docs/known-diffs.md)；部分差異是刻意為之且已記錄。
- **臭蟲**——開一則 [bug report](https://github.com/arcobaleno64/agy-plugin-cc/issues/new?template=bug_report.yml)。請附完整命令與 `/gemini:setup` 輸出，這兩項通常就足以定位問題。
- **尚未驗證的引擎版本或平台**——開一則 [compatibility report](https://github.com/arcobaleno64/agy-plugin-cc/issues/new?template=compatibility_report.yml)。「在 X 上可用」與「在 X 上壞掉」同樣有價值，因為文件只聲稱實際跑過的部分。
- **安全性漏洞**——請勿開 issue，改用 [私密回報](https://github.com/arcobaleno64/agy-plugin-cc/security/advisories/new)；詳見 [`SECURITY.md`](SECURITY.md)。
- **其他事項，或你無法使用 GitHub**——來信 <arcobaleno830623@gmail.com>。凡是適合公開的內容，走 GitHub 較快，因為答案會留在下一個人找得到的地方。

本專案由單一維護者經營，並非有專職人力的支援窗口；以上管道都是同一個人在收。

更深入的材料放在 [`docs/`](docs/README.zh-TW.md)，該頁把「持續更新的參考文件」與「永不重寫的有日期記錄」分開——把後者當成現況來讀，是那個目錄最容易犯的錯。

若你是要審查本外掛而非使用它：[`docs/verifying-without-credentials.md`](docs/verifying-without-credentials.md)（英文）記載完整的離線驗證路徑，不需帳號、不需 API key。若想直接看每個命令的端到端執行（以替身引擎驅動），從 `node scripts/reviewer-demo.mjs` 開始。

---

## 版本策略

本外掛停在 0.x 是刻意的，不是疏忽。它的公開介面——斜線命令、MCP 工具名稱與
schema、hook 行為、旗標——追隨兩個上游 CLI，而那兩者本身每隔幾週就會變更行為；
外掛不可能比它所驅動的東西更穩定。

在 0.x 期間：

- **MINOR**（`0.23.0` → `0.24.0`）可能包含破壞性變更。若有，該則
  CHANGELOG 的第一行會明講。
- **PATCH**（`0.23.0` → `0.23.1`）絕不包含。

1.0.0 保留給以下條件同時成立之時：該介面連續三個 MINOR 版本未出現破壞性變更，
且 AGY 整合不再需要逐版本閘門。後者已經成立——七個 `supportsAgy*` 閘門全數移除，
改為在 `detectEngine` 檢查一次的版本下限，之後不再有任何路徑依 AGY 版本分支。前者
尚未成立：移除它們的那個破壞性變更發布於 0.25.0，而 0.26.0 是朝向連續三個無破壞性變更目標邁進的第 1 個 MINOR 版本。

---

## 更新日誌

詳見 [CHANGELOG.md](plugins/gemini/CHANGELOG.md)。

---

## 授權與上游歸屬

MIT © 2026 arcobaleno64。

本專案為 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Copyright 2026 OpenAI，Apache License 2.0）之衍生作品。沿用部分仍受 Apache-2.0 規範（見 [`LICENSE-APACHE-2.0`](LICENSE-APACHE-2.0) 與 [`NOTICE`](NOTICE)）；Gemini/AGY 專屬之變更採 MIT（見 [`LICENSE`](LICENSE)）。

**衍生自上游**（沿用，Apache-2.0）：斜線命令結構、背景工作模型（enqueue／worker／status／result／cancel）、`.omc/state` 持久化與 job-control 模式、停止時 review-gate 模式、skill 合約佈局，以及 version／manifest 工具（`bump-version`）。

**本倉儲原創**（MIT）：Gemini/AGY 引擎偵測與路由、stdin 提示傳遞、`model-map` 別名／推理強度來源、AGY 引擎處理、OAuth 狀態檢查，以及 contract 驗證腳本。
