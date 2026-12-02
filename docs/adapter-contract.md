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
- Prompt 遞送：`detectEngine`（`engine.mjs`）強制要求 `AGY >= 1.1.12`（低於下限或 prerelease 版本於偵測階段直接拒絕；版本字串無法解析時發出 `AGY_VERSION_UNVERIFIED_NOTICE` 並走同一路徑），舊版 positional `argv` 提示詞分支與 24,000 字元上限已隨版本下限移除。`gemini` 與 `agy` 兩者皆固定透過 `stdin` 傳遞提示詞；Windows 上 `agy` 必須解析為絕對路徑 `.exe` 並以 `shell: false` 啟動；model id 字元集白名單適用於兩個引擎。AGY 的 `--model` 使用 `agy models` 列出的精確引擎 ID，`--effort` 值域為 `low|medium|high`，兩者不可合併，且固定加上 `--disable-slash-commands`，避免 headless print mode 把提示詞開頭的使用者文字當成斜線指令或技能展開。
- 結果回收：AGY 以 `--output-format stream-json`（或相容之單行 JSON）於 stdout 回傳的終端 envelope 為權威來源（`conversation_id`／`status`／`response`），並由串流事件擷取中斷前的部分輸出與進度；`status` 非 `SUCCESS` 時其 `error` 字串送入失敗分類器，故 rate-limit 與 model-unavailable 樣式比對得以生效。若 stdout 非空卻無法解析出有效 envelope，直接判為 `invalid-json`，不回頭掃磁碟；唯有行程在印出任何輸出前遭強制終止（stdout 為空）時，才對 spawn 前後新增的單一 conversation 資料夾執行磁碟 transcript 搶救（`agy-transcript.mjs`）。代價：envelope 與 `stream-json` 只有 `thinking_tokens` 計數而無 thinking 文字，故 AGY 結果不提供 reasoning summary。
- 不改動 CC 既有函式命名（已發布 v0.6.6，Hyrum 面）；本檔為對照文件，宣告 CC 以語意等價符合契約。
