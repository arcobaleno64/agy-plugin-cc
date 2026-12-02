# Adapter Contract

```text
ENGINE_NAME: string
DELIVERS_PROMPT_VIA: "stdin" | "argv"   // argv 者必須文件化輸入驗證前提
detect() → { engine, binary /*resolved path 優先*/, version }   // 不可用時 throw
buildArgs({ prompt?, jobId? }) → string[]
buildSpawnOptions({ cwd, timeoutMs? }) → { cwd, env, timeoutMs?, shell }
parseOutput(rawText, exitCode) → { ok, error?, raw, ... }
cancel(pid) → { signaled, confirmedTerminated?, reason? }
```

## agy-plugin-cc 對應表

- `binaryAvailable`／`resolveBinaryPath`（`process.mjs`）對應契約 `detect()` 的組成件。
- `terminateProcessTree` 對應契約 `cancel(pid)`：語意等價為樹殺與結果物件。
- Prompt 遞送：`detectEngine`（`engine.mjs`）強制要求 `AGY >= 1.1.12`（低於下限或 prerelease 版本於偵測階段直接拒絕；版本字串無法解析時發出 `AGY_VERSION_UNVERIFIED_NOTICE` 並走同一路徑），舊版 positional `argv` 提示詞分支與 24,000 字元上限已隨版本下限移除。`gemini` 與 `agy` 兩者皆固定透過 `stdin` 傳遞提示詞；Windows 上 `agy` 必須解析為絕對路徑 `.exe` 並以 `shell: false` 啟動；model id 字元集白名單適用於兩個引擎。AGY 的 `--model` 使用 `agy models` 列出的精確引擎 ID 或基礎模型名稱（AGY `1.3.4+`），`--effort` 值域為 `low|medium|high|xhigh`（`xhigh` 需支援的 AGY `1.5+` 模型家族），兩者可於相容組合下併用（不相容組合由 AGY 原生以 0-turn `invalid model selection` 拒絕並分類為 `model-unavailable`），且固定加上 `--disable-slash-commands`，避免 headless print mode 把提示詞開頭的使用者文字當成斜線指令或技能展開。AGY 審查回合（`runGeminiReview`）另固定傳入 `--json-schema` 指向 `plugins/gemini/schemas/review-output.schema.json`（`task`/`rescue` 回合不傳）。
- 結果回收與即時串流進度：AGY 回合與審查由 `runCommandStreaming`（`process.mjs`，基於非同步 `spawn` 逐行讀取 stdout）驅動 `createAgyStreamReader({ onProgress })`（`agy-stream.mjs`），在執行中即時將 `init`（`threadId`）、去雜訊後的工具／步驟階段（`investigating`／`editing`／`verifying`／`running`，檔案工具僅保留 basename 且不記錄搜尋查詢、shell 指令參數或原始檔案內容）、首次有效 `text_delta`（`finalizing`）與 `result` 回報至工作狀態檔與工作記錄檔；`runCommand`（`spawnSync`）保留給 Gemini 與單次探測。AGY 以 `--output-format stream-json`（或相容之單行 JSON）於 stdout 回傳的終端 envelope 為權威來源（`conversation_id`／`status`／`finished_reason`／`response`／`structured_output`）；當未中斷之 `SUCCESS` 審查 envelope 帶有 `structured_output` 物件時優先直接採用，若 `finished_reason` 為 `print_timeout` 或 `interrupted`（即使 `status` 為 `SUCCESS`）一律判定為中途截斷並分別分類為 `timeout`／`cancelled`（不採信 `structured_output`），其餘情境與中途截斷搶救仍回退至 `response` 或串流 delta 解析；`status` 非 `SUCCESS` 時其 `error` 字串（與 `invalid --json-schema` 啟動拒跑之 `stderr`）送入失敗分類器，故 rate-limit、model-unavailable 與不可重試之 `invalid-json` 樣式比對得以生效。若 stdout 非空卻無法解析出有效 envelope，直接判為 `invalid-json`，不回頭掃磁碟；唯有行程在印出任何輸出前遭強制終止（stdout 為空）時，才對 spawn 前後新增的單一 conversation 資料夾執行磁碟 transcript 搶救（`agy-transcript.mjs`）。代價：envelope 與 `stream-json` 只有 `thinking_tokens` 計數而無 thinking 文字，故 AGY 結果不提供 reasoning summary。
- 不改動 CC 既有函式命名（已發布 v0.6.6，Hyrum 面）；本檔為對照文件，宣告 CC 以語意等價符合契約。
