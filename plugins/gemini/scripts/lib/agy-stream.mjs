// Reader for AGY's `--output-format stream-json` event stream.
//
// WHY THIS EXISTS
// ---------------
// Under `--output-format json` a run that is cut off has nothing to show for
// itself: the envelope only arrives at the end, and when AGY's own print timeout
// fires it emits `{"status":"ERROR","response":""}`. The on-disk transcript does
// not cover that case either — measured on a run that spent 193,772 tokens
// before timing out, the transcript's response was likewise empty, because the
// turn never reached the point of writing an answer.
//
// stream-json emits progress as it happens, so a cut-off run can at least say
// how far it got, and a run cut off *while answering* keeps the part it wrote.
//
// `runCommandStreaming` consumes stdout line by line for live AGY turns and
// reviews so `/gemini:status` and job logs receive real-time `init`, tool,
// response, and `result` progress updates without waiting for process exit.
// Synchronous `runCommand` (`spawnSync`) remains in place for non-streaming
// commands and mocked command tests.
//
// THE SHAPE, AS MEASURED (AGY 1.1.12 – 1.5.21)
// --------------------------------------------
// One JSON object per line, keyed by `event` — not `type`:
//
//   {"event":"init","conversation_id":"…","init":{cwd,tools,permission_mode,model}}
//   {"event":"step_update","step_update":{conversation_id,step_index,state,step_type,tool_name,tool_info,…}}
//   {"event":"result","result":{conversation_id,status,finished_reason,response,structured_output,duration_seconds,num_turns,usage}}
//
// `step_type` has been seen as user_input, unknown, agent_response and
// checkpoint; `state` as ACTIVE and DONE. `text_delta` appears only on
// agent_response steps and is incremental — concatenating every delta reproduces
// `result.response` exactly. A read-only slash command such as /quota emits
// `command_result` instead of any step, and no turn is billed.
//
// Nothing here requires that list to be complete. An unrecognised event, an
// unparseable line, or a missing field is counted and skipped: this reader's job
// is to salvage what it can, so it must never be the thing that fails.

import path from "node:path";
import { AGY_POLICY_DENIED_RE } from "./failures.mjs";

const AGENT_RESPONSE_STEP = "agent_response";
const MAX_DENIED_TOOLS = 20;
const MAX_DENIED_TOOL_NAME_CHARS = 80;
const MAX_DENIED_TRACKED_KEYS = 500;
const MAX_DENIED_MESSAGE_CHARS = 240;
const MAX_PROGRESS_COMMAND_CHARS = 72;
const MAX_PROGRESS_TRACKED_KEYS = 500;

function shortenText(text, maxChars = MAX_PROGRESS_COMMAND_CHARS) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function safeBasename(rawPath) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  return base || null;
}

function looksLikeVerificationCommand(cmd) {
  return /\b(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|verify|lint|typecheck|check|build))\b|\b(?:node\s+--test|pytest|vitest|jest|mocha|cargo\s+test|go\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|tsc)\b/i.test(
    cmd
  );
}

function describeToolProgress(step) {
  const rawName =
    (typeof step.tool_name === "string" && step.tool_name.trim()) ||
    (typeof step.tool_info?.name === "string" && step.tool_info.name.trim()) ||
    "";
  const params =
    step.tool_info?.parameters &&
    typeof step.tool_info.parameters === "object" &&
    !Array.isArray(step.tool_info.parameters)
      ? step.tool_info.parameters
      : null;

  const targetFile =
    safeBasename(params?.TargetFile) ||
    safeBasename(params?.Path) ||
    safeBasename(params?.path) ||
    safeBasename(params?.file_path) ||
    safeBasename(params?.filePath);

  if (rawName === "read_file" || rawName === "view_file") {
    return {
      phase: "investigating",
      label: targetFile ? `Reading ${targetFile}` : "Reading file",
    };
  }
  if (rawName === "grep_search") {
    return { phase: "investigating", label: "Searching workspace" };
  }
  if (rawName === "find_by_name") {
    return { phase: "investigating", label: "Listing matching files" };
  }
  if (rawName === "list_dir") {
    return { phase: "investigating", label: "Listing directory" };
  }
  if (rawName === "search_web") {
    return { phase: "investigating", label: "Searching web" };
  }
  if (rawName === "read_url_content") {
    return { phase: "investigating", label: "Reading web reference" };
  }
  if (
    rawName === "edit_file" ||
    rawName === "write_file" ||
    rawName === "replace_file_content" ||
    rawName === "multi_replace_file_content" ||
    rawName === "write_to_file"
  ) {
    return {
      phase: "editing",
      label: targetFile ? `Editing ${targetFile}` : "Editing file",
    };
  }
  if (rawName === "run_command") {
    const rawCmd =
      (typeof params?.CommandLine === "string" && params.CommandLine) ||
      (typeof params?.commandLine === "string" && params.commandLine) ||
      (typeof params?.command === "string" && params.command) ||
      "";
    const summary = shortenText(rawCmd, MAX_PROGRESS_COMMAND_CHARS);
    if (!summary) {
      return { phase: "running", label: "Running command" };
    }
    return {
      phase: looksLikeVerificationCommand(summary) ? "verifying" : "running",
      label: `Running ${summary}`,
    };
  }
  if (rawName) {
    return {
      phase: "running",
      label: `Running tool ${shortenText(rawName, 40)}`,
    };
  }
  return { phase: "running", label: "Running tool" };
}

export function createAgyStreamReader({ onProgress = null } = {}) {
  const reportProgress = typeof onProgress === "function" ? onProgress : null;
  let emittedInit = false;
  let emittedResponseStart = false;
  let emittedResultProgress = false;
  let currentPhase = null;
  let lastNamelessToolLabel = null;
  const emittedToolStepKeys = new Set();
  const emittedToolErrorKeys = new Set();

  function emitProgress(payload) {
    if (!reportProgress) {
      return;
    }
    try {
      reportProgress(payload);
    } catch {
      // Progress sink failures must not break stream parsing.
    }
  }

  function trackBoundedKey(set, key) {
    if (set.has(key)) {
      return false;
    }
    if (set.size >= MAX_PROGRESS_TRACKED_KEYS) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
    set.add(key);
    return true;
  }
  const state = {
    conversationId: null,
    initConversationId: null,
    initConversationConflict: false,
    initEventCount: 0,
    initObserved: false,
    stepUpdatesObserved: false,
    resultObserved: false,
    initCwd: null,
    permissionMode: null,
    text: "",
    envelope: null,
    steps: [],
    lastStep: null,
    deniedTools: [],
    deniedToolsTotal: 0,
    deniedToolsCountExact: true,
    events: 0,
    eventfulLines: 0,
    unparsedLines: 0,
    unknownEvents: new Map()
  };
  const seenDeniedKeys = new Set();

  function noteConversationId(candidate) {
    if (typeof candidate === "string" && candidate && !state.conversationId) {
      state.conversationId = candidate;
    }
  }

  function accept(line) {
    const text = String(line ?? "").trim();
    if (!text) return;

    let event;
    try {
      event = JSON.parse(text);
    } catch {
      state.unparsedLines += 1;
      return;
    }
    if (!event || typeof event !== "object") {
      state.unparsedLines += 1;
      return;
    }

    state.events += 1;
    const name = typeof event.event === "string" ? event.event : null;
    // A plain `--output-format json` envelope is one valid JSON line too, and
    // it must not be mistaken for a one-event stream. Only a line carrying an
    // `event` key counts towards "this is a stream".
    if (name) state.eventfulLines += 1;
    noteConversationId(event.conversation_id);

    if (name === "init") {
      state.initObserved = true;
      state.initEventCount += 1;
      const outerConvId =
        typeof event.conversation_id === "string" && event.conversation_id ? event.conversation_id : null;
      const innerConvId =
        typeof event.init?.conversation_id === "string" && event.init.conversation_id ? event.init.conversation_id : null;
      const eventCwd = typeof event.init?.cwd === "string" && event.init.cwd ? event.init.cwd : null;

      if (typeof event.init?.permission_mode === "string" && event.init.permission_mode) {
        state.permissionMode = event.init.permission_mode;
      }

      if (outerConvId && innerConvId && outerConvId !== innerConvId) {
        state.initConversationConflict = true;
        state.initCwd = null;
        state.initConversationId = null;
        return;
      }

      const eventConvId = outerConvId ?? innerConvId;
      if (state.initEventCount > 1) {
        if (
          state.initConversationConflict ||
          state.initConversationId !== eventConvId ||
          state.initCwd !== eventCwd
        ) {
          state.initConversationConflict = true;
          state.initCwd = null;
          state.initConversationId = null;
        }
        return;
      }

      state.initCwd = eventCwd;
      state.initConversationId = eventConvId;
      if (!emittedInit) {
        emittedInit = true;
        currentPhase = "investigating";
        const model = typeof event.init?.model === "string" ? event.init.model.trim() : "";
        emitProgress({
          phase: "investigating",
          message: model ? `AGY session initialized (${model}).` : "AGY session initialized.",
          ...(state.conversationId ? { threadId: state.conversationId } : {}),
        });
      }
      return;
    }

    if (name === "step_update") {
      const step = event.step_update;
      const validIndex =
        step?.step_index === undefined || (Number.isInteger(step.step_index) && step.step_index >= 0);
      if (
        !step ||
        typeof step !== "object" ||
        Array.isArray(step) ||
        typeof step.step_type !== "string" ||
        !step.step_type.trim() ||
        typeof step.state !== "string" ||
        !step.state.trim() ||
        !validIndex
      ) {
        return;
      }
      state.stepUpdatesObserved = true;
      noteConversationId(step.conversation_id);

      const record = {
        index: typeof step.step_index === "number" ? step.step_index : null,
        type: typeof step.step_type === "string" ? step.step_type : "unknown",
        state: typeof step.state === "string" ? step.state : null
      };
      state.steps.push(record);
      state.lastStep = record;

      const stepKey = record.index !== null ? `step:${record.index}` : null;

      if (record.type === "tool" && (record.state === "ERROR" || Boolean(step.tool_info?.error))) {
        const rawToolName =
          (typeof step.tool_name === "string" && step.tool_name) ||
          (typeof step.tool_info?.name === "string" && step.tool_info.name) ||
          "unknown";
        const toolName = rawToolName.slice(0, MAX_DENIED_TOOL_NAME_CHARS);
        const err = step.tool_info?.error;
        const errMessage = typeof err === "string" ? err : err?.message;
        const isPolicyDenied = typeof errMessage === "string" && AGY_POLICY_DENIED_RE.test(errMessage);
        if (isPolicyDenied) {
          const conv = (typeof step.conversation_id === "string" && step.conversation_id) || state.conversationId || "";
          const indexKey = record.index !== null ? record.index : `ev-${state.events}`;
          const dedupeKey = `${conv}:${indexKey}:${toolName}`;
          if (!seenDeniedKeys.has(dedupeKey)) {
            if (seenDeniedKeys.size < MAX_DENIED_TRACKED_KEYS) {
              seenDeniedKeys.add(dedupeKey);
            } else {
              state.deniedToolsCountExact = false;
            }
            state.deniedToolsTotal += 1;
            if (state.deniedTools.length < MAX_DENIED_TOOLS) {
              state.deniedTools.push({
                index: record.index,
                tool: toolName,
                message: errMessage.replace(/[\r\n]+/g, " ").trim().slice(0, MAX_DENIED_MESSAGE_CHARS)
              });
            }
          }
        }
        const errNoticeKey = stepKey ?? `err:${toolName}`;
        if (trackBoundedKey(emittedToolErrorKeys, errNoticeKey)) {
          emitProgress({
            phase: currentPhase ?? "running",
            message: isPolicyDenied
              ? `AGY tool denied by policy (${toolName}).`
              : `AGY tool failed (${toolName}).`,
          });
        }
      } else if (record.type === "tool") {
        const info = describeToolProgress(step);
        const shouldEmit = stepKey
          ? trackBoundedKey(emittedToolStepKeys, stepKey)
          : !(record.state === "DONE" && lastNamelessToolLabel === info.label);
        if (shouldEmit) {
          lastNamelessToolLabel = info.label;
          currentPhase = info.phase;
          emitProgress({
            phase: info.phase,
            message: `${info.label}.`,
          });
        }
      }

      // Only an agent_response delta is answer text. A delta on any other step
      // type would be something else entirely, and appending it would corrupt
      // the very output this exists to preserve.
      if (record.type === AGENT_RESPONSE_STEP && typeof step.text_delta === "string") {
        if (step.text_delta.length > 0 && !emittedResponseStart) {
          emittedResponseStart = true;
          currentPhase = "finalizing";
          emitProgress({
            phase: "finalizing",
            message: "Generating AGY response...",
          });
        }
        state.text += step.text_delta;
      }
      return;
    }

    if (name === "result") {
      const result = event.result;
      if (
        result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        typeof result.status === "string" &&
        result.status.trim().length > 0 &&
        (result.conversation_id == null || typeof result.conversation_id === "string")
      ) {
        const hasStructuredOutput =
          result.structured_output != null &&
          typeof result.structured_output === "object" &&
          !Array.isArray(result.structured_output);
        const hasResultText =
          typeof result.response === "string" ||
          typeof result.error === "string" ||
          hasStructuredOutput;
        if (!hasResultText && !result.conversation_id?.trim()) return;

        if (hasResultText || !state.resultObserved) state.envelope = result;
        state.resultObserved ||= hasResultText;
        noteConversationId(result.conversation_id);
        if (!emittedResultProgress) {
          emittedResultProgress = true;
          currentPhase = "finalizing";
          const finishReason =
            typeof result.finished_reason === "string" ? result.finished_reason.trim() : "";
          emitProgress({
            phase: "finalizing",
            message: finishReason
              ? `AGY result received (${result.status}, finished_reason=${finishReason}).`
              : `AGY result received (${result.status}).`,
            ...(state.conversationId ? { threadId: state.conversationId } : {}),
          });
        }
      }
      return;
    }

    if (name === "command_result") {
      // A read-only slash command answered without starting a turn.
      return;
    }

    if (name) state.unknownEvents.set(name, (state.unknownEvents.get(name) ?? 0) + 1);
  }

  return {
    accept,
    get state() {
      return state;
    },
    /**
     * Whether this output is a stream at all. A `--output-format json` envelope
     * parses as one JSON line, so the caller needs to tell the two apart before
     * trusting anything else here.
     */
    looksLikeStream() {
      return state.eventfulLines > 0;
    },
    /** What was written before the stream ended, if anything. */
    partialText() {
      return state.text;
    },
    /** The terminal envelope, when one arrived. */
    envelope() {
      return state.envelope;
    },
    /** Whether an `init` event arrived in the stream. */
    initObserved() {
      return state.initObserved;
    },
    /** Whether any `step_update` event arrived in the stream. */
    stepUpdatesObserved() {
      return state.stepUpdatesObserved;
    },
    /** Whether a result with a string response or error arrived. */
    resultObserved() {
      return state.resultObserved;
    },
    /** Effective cwd reported in the `init` event, if any. */
    initCwd() {
      return state.initCwd;
    },
    /** Conversation ID reported alongside the `init` event, if any. */
    initConversationId() {
      return state.initConversationId;
    },
    /** Whether `init` events carried conflicting conversation/workspace bindings. */
    initConversationConflict() {
      return state.initConversationConflict;
    },
    /** Effective permission_mode reported in the `init` event, if any. */
    permissionMode() {
      return state.permissionMode;
    },
    /** Deduplicated tool denials observed in stream `step_update` errors. */
    deniedTools() {
      return {
        items: state.deniedTools.map((item) => ({ ...item })),
        total: state.deniedToolsTotal,
        truncated: state.deniedToolsTotal > state.deniedTools.length,
        countExact: state.deniedToolsCountExact
      };
    },
    /**
     * A one-line description of how far the run got, for a report that would
     * otherwise say only that it timed out.
     */
    progressLabel() {
      if (!state.lastStep) return state.events > 0 ? "started, no step reported" : "no output received";
      const { index, type, state: stepState } = state.lastStep;
      const position = index === null ? "" : `step ${index} `;
      return `${position}${type}${stepState ? ` (${stepState})` : ""}`;
    }
  };
}

/**
 * Read a whole stream-json payload at once — for stdout captured without a live
 * line handler, and for tests.
 */
export function readAgyStream(rawStdout) {
  const reader = createAgyStreamReader();
  for (const line of String(rawStdout ?? "").split(/\r?\n/)) reader.accept(line);
  return reader;
}
