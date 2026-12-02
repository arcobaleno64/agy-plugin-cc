import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { agyMeetsFloor, AGY_VERSION_UNVERIFIED_NOTICE, buildCliArgs, detectEngine, ENGINE_ENV, formatAgyTimeout, mapEffortToModel, normalizeAgyEffort, normalizeAgyRequestedModel, normalizeRequestedModel } from "./engine.mjs";

export const DEFAULT_REVIEW_SCHEMA = fileURLToPath(
  new URL("../../schemas/review-output.schema.json", import.meta.url)
);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The floor fails open on a version it cannot read, which is only defensible if
// the user is told the check did not happen. Said once per run through the
// progress channel alone: createTrackedProgress already mirrors progress to
// stderr for a foreground run and into the job log for a background one, so the
// direct stderr write this used to add was a duplicate in the first case,
// unrequested noise under --json, and discarded by the detached worker in the
// third.
function noticeUnverifiedAgy(engineInfo, onProgress) {
  if (!engineInfo?.versionUnverified) return;
  onProgress?.({ message: AGY_VERSION_UNVERIFIED_NOTICE, phase: "starting", engine: engineInfo.engine });
}
import { classifyCliFailure } from "./failures.mjs";
import { binaryAvailable, runCommand, runCommandStreaming } from "./process.mjs";
import { resolveAgyBrainRoot, listConvDirs, recoverAgyResponse } from "./agy-transcript.mjs";
import { createAgyStreamReader, readAgyStream } from "./agy-stream.mjs";
import {
  buildAgySettingsPayload,
  collectWorkspaceSecretDenyRules,
  inspectWorkspaceCustomizations,
  withAgyTempContext
} from "./agy-settings.mjs";
import { describeReadOnlyWrites, detectWrites, snapshotWorkspace } from "./readonly-guard.mjs";

const DEFAULT_SPAWN_TIMEOUT_MS = 600_000; // 10 minutes (gemini)
// AGY is given the same budget as gemini. It used to be capped at 2 minutes so
// the plugin would fail fast rather than hang on AGY 1.0.3, whose `agy --print`
// returned nothing over a pipe in non-interactive use — a version the declared
// floor (1.1.12) now refuses at engine detection, so that hang cannot reach the
// runtime any more. The cap outlived it, and was measured to be the binding
// constraint rather than a safety net: an agentic read-only pass over three
// files of this repo timed out three times at 120s and finished in 223s at
// `--timeout 600` (2026-09-07, AGY 1.1.27, issue #153). A silent hang is also
// visible now, because 1.1.8+ streams its envelope as it goes. This also feeds
// AGY's own `--print-timeout` via buildCliArgs.
const AGY_SPAWN_TIMEOUT_MS = 600_000; // 10 minutes
// How much earlier AGY's own --print-timeout lands, so it self-terminates and
// flushes its final transcript row before spawnSync SIGKILLs it.
const AGY_FLUSH_GRACE_MS = 15_000;
const MAX_BUFFER = 50 * 1024 * 1024; // 50 MB

// `--timeout <seconds>`. AGY's 2-minute default is this plugin's, not AGY's
// (AGY itself defaults --print-timeout to 5m): it was chosen to fail fast when
// `agy --print` returned nothing over a pipe, and it doubles as a hard ceiling
// on output size, since a turn producing more than it can emit in two minutes is
// killed with nothing to show. A user batching work has no way to raise it and
// no signal that size is what they are hitting.
//
// Bounded rather than free: below 30s no engine finishes, and the upper bound
// keeps a wedged background job inside the 6-hour stale-job reconcile.
export const MIN_TURN_TIMEOUT_SECONDS = 30;
export const MAX_TURN_TIMEOUT_SECONDS = 3600;

/**
 * The one place the accepted range is enforced, so a caller reaching the runtime
 * through MCP is held to the same rule as one typing the flag. `label` exists
 * only so the message names what the caller actually wrote -- `--timeout` on the
 * command line, `timeout` in a tool call -- since an error naming a spelling the
 * caller never used is an error they cannot act on.
 */
export function normalizeTurnTimeoutSeconds(value, label = "--timeout") {
  if (value == null) return null;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_TURN_TIMEOUT_SECONDS || seconds > MAX_TURN_TIMEOUT_SECONDS) {
    throw new Error(
      `Invalid ${label} "${value}". Give whole seconds between ${MIN_TURN_TIMEOUT_SECONDS} and ${MAX_TURN_TIMEOUT_SECONDS}.`
    );
  }
  return seconds;
}

export function resolveSpawnTimeoutMs(engine, requestedSeconds = null) {
  if (requestedSeconds != null) {
    return Number(requestedSeconds) * 1000;
  }
  return engine === "agy" ? AGY_SPAWN_TIMEOUT_MS : DEFAULT_SPAWN_TIMEOUT_MS;
}

// The grace window has to scale with the timeout, not sit at a fixed 15s: at the
// documented minimum (`--timeout 30`) a flat subtraction floored at 30s left
// --print-timeout equal to the spawn timeout, so AGY's self-terminate landed on
// the same tick as spawnSync's SIGKILL and it was killed with empty stdout —
// exactly the failure the minute-rounding in formatAgyTimeout used to cause.
// Capping the grace at a quarter of the budget keeps the full 15s for every
// timeout above a minute while still leaving a real window below it.
export function resolveAgyPrintTimeoutMs(spawnTimeoutMs) {
  const grace = Math.min(AGY_FLUSH_GRACE_MS, Math.floor(spawnTimeoutMs / 4));
  return Math.max(1_000, spawnTimeoutMs - grace);
}

// Stable GA model served by every gemini CLI we target (verified on 0.44.1). Used
// as the graceful-degradation target when a requested model id is not found.
const GA_FALLBACK_MODEL = "gemini-2.5-flash";

// Detect a "model not found" failure from the gemini CLI so the plugin can fall
// back instead of hard-failing. The CLI surfaces this as `ModelNotFoundError` /
// `code: 404` on stderr and, with --output-format json, an envelope carrying
// `{ error: { message: "Requested entity was not found." } }` instead of
// `response`. Preview/retired ids and CLI-version skew are the common triggers.
// Scoped narrowly to
// model-not-found so auth/quota errors are NOT silently retried.
function isModelNotFoundError(rawStdout, rawStderr, parsedEnvelope = null) {
  const text = `${rawStdout ?? ""}\n${rawStderr ?? ""}`;
  if (/ModelNotFoundError|Requested entity was not found/i.test(text)) {
    return true;
  }
  const errMessage = parsedEnvelope?.error?.message;
  return typeof errMessage === "string" && /not found|not_found/i.test(errMessage);
}

function stripAnsi(str) {
  return String(str ?? "").replace(/\x1B\[[0-9;]*[mGKHF]/g, "");
}


// CLI noise that must never surface as model "reasoning": Node deprecation
// warnings, terminal-capability notices, and ripgrep fallbacks. Filtered BEFORE
// the last-N slice so genuine reasoning is not evicted by trailing noise.
const REASONING_NOISE = [
  /^\(node:\d+\)/,
  /DeprecationWarning/i,
  // Narrowed to Node's canonical `(node:NNN) [DEPxxx]` preamble so a genuine
  // reasoning line that merely contains a bracketed `[DEP12]`-style token is not
  // stripped as noise (lines are trimmed before this test, so ^ is safe).
  /^\(node:\d+\)\s+\[DEP\d+\]/,
  /--trace-deprecation/,
  /256-color support not detected/i,
  /Using a terminal with at least 256-color/i,
  /true color/i,
  /Ripgrep is not available/i,
  /Falling back to GrepTool/i,
  // AGY 1.1.28+ headless status lines (measured on 1.2.2, 2026-09-14). They
  // report how the run ended, which `failure` already carries and `stderr` keeps
  // verbatim; under "Reasoning:" they read as the model's thinking.
  /^\[agy\] print timeout after \S+ with turn in progress/i,
  /^terminating \d+ background task\(s\) on exit$/i
];

function isReasoningNoise(line) {
  return REASONING_NOISE.some((re) => re.test(line));
}

function extractReasoningSummary(stderr) {
  const lines = stripAnsi(String(stderr ?? ""))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !isReasoningNoise(l));
  if (!lines.length) return null;
  return lines.slice(-5).join("\n");
}

function stripControlChars(str) {
  // Strip C0 control chars (keep tab/newline/CR). Some gemini CLI builds emit
  // control tokens / thought markers around the JSON that break JSON.parse.
  return String(str ?? "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

function extractBalancedJsonObjects(text) {
  const objects = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

export function tryParseJsonFromText(text) {
  const cleaned = stripControlChars(text);
  // 1. Direct parse of the whole payload.
  try { return JSON.parse(cleaned.trim()); } catch {}
  // 2. Some CLI versions prepend a non-JSON preamble (e.g. `update_topic{...}`)
  //    before the real object. Scan for balanced top-level {...} blocks and
  //    return the LAST one that parses.
  const candidates = extractBalancedJsonObjects(cleaned);
  for (let i = candidates.length - 1; i >= 0; i--) {
    try { return JSON.parse(candidates[i]); } catch {}
  }
  return null;
}

// AGY >=1.1.8 emits one JSON envelope on stdout:
//   {conversation_id, status: "SUCCESS"|"ERROR", response, error?, duration_seconds,
//    num_turns, usage{...}}
// Unparseable output on this path is a malformed run, not a reason to fall back
// to the transcript — the version already promised an envelope.
//
// That reasoning holds for output that arrived and made no sense. It does not
// cover output that never arrived: when the hard spawn timeout SIGKILLs agy,
// stdout is *empty*, and "the version promised an envelope" says nothing about a
// process that was killed before it could print one. The turn ran and was
// billed, and its response is on disk in the transcript. So an empty stdout —
// and only an empty one — now falls back to the recovery the pre-1.1.8 path
// already performs. See resolveAgyStructuredResult.
function readAgyEnvelope(rawStdout) {
  return readAgyEnvelopeObject(tryParseJsonFromText(rawStdout));
}

// The same validation, applied to an already-parsed object. stream-json delivers
// the envelope as the payload of its final event rather than as the whole of
// stdout, and it has to clear exactly the same bar before being trusted.
function readAgyEnvelopeObject(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  // A terminal status plus a payload slot is what identifies the envelope.
  // Do not require a specific status value: only SUCCESS and ERROR have been
  // observed, and whether that vocabulary is closed is an open question with
  // upstream (antigravity-cli#778 — #546 asked for the envelope itself and was
  // closed once it shipped; the undocumented error contract was split out).
  // Treat anything other than SUCCESS as failure.
  if (typeof parsed.status !== "string" || !parsed.status) return null;
  if (!("response" in parsed) && !("error" in parsed) && !isPlainObject(parsed.structured_output)) return null;
  // conversation_id is "" on the observed ERROR envelope and may be absent
  // altogether; it identifies the conversation, not the envelope.
  if (parsed.conversation_id != null && typeof parsed.conversation_id !== "string") return null;
  return parsed;
}

// Shared by the task and review paths: turns the envelope into the neutral pieces
// both need. The caller decides what to do with `text`.
// A timed-out run used to report only that it timed out. Under stream-json the
// events say how far it got, and whether any of the answer survived — both of
// which change what the user does next, so they belong in the summary they
// actually read rather than in a field nothing renders.
function annotateFailureWithProgress(failure, structured) {
  if (!failure || typeof failure.summary !== "string") return failure;
  const notes = [];
  if (structured.progressLabel) notes.push(`reached ${structured.progressLabel}`);
  if (structured.salvagedText) {
    notes.push(structured.salvagedBlockComplete
      ? "the recovered response block is complete"
      : "partial output preserved");
  }
  // Only when the stream is what was read: on the plain-json path an absent
  // response says nothing about recovery, because there is no stream to recover
  // from. Guarded on `text` rather than on `salvagedText` so an envelope that
  // did carry a response is never described as having recovered nothing.
  else if (structured.streamed && !structured.text) notes.push("no response text was recovered");
  const cost = describeAgyUsage(structured.usage);
  if (cost) notes.push(cost);
  const annotated = notes.length === 0
    ? failure
    : { ...failure, summary: `${failure.summary} (${notes.join("; ")})` };

  // The default next step for a timeout is "raise --timeout, reduce prompt size".
  // For a run whose response block finished before the kill, that advice buys a
  // second copy of an answer already sitting in front of the user at full price
  // (field note gi-2026-08-17-c4a1: seven findings, both closing sections,
  // nothing cut off, filed as failed with a retry suggestion).
  if (!structured.salvagedBlockComplete) return annotated;
  return {
    ...annotated,
    nextStep: "Read the recovered response below before retrying: its response block finished, so it may already answer the request, and a retry is billed again from the start."
  };
}

// AGY reports the turn's token usage in its envelope even when it has no
// response to show for it — the run was billed either way. A report that says
// only "it timed out" leaves the user to guess whether retrying is cheap; the
// one that cost 194,226 tokens and the one that cost 2,000 call for different
// decisions. Shape measured on AGY 1.1.13:
//   {input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}
// Only the total is reported: the breakdown is not what the next decision turns
// on, and every field is optional as far as this code is concerned.
function describeAgyUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const total = Number(usage.total_tokens);
  if (!Number.isFinite(total) || total <= 0) return null;
  // Fixed locale: this string is asserted in tests and read in logs, so it must
  // not change with the machine's locale.
  return `${total.toLocaleString("en-US")} tokens spent`;
}

function describeDeniedTools(deniedTools, { write = false } = {}) {
  if (!deniedTools || !deniedTools.total) return null;
  const uniqueTools = [...new Set((deniedTools.items ?? []).map((item) => item.tool).filter(Boolean))];
  const names = uniqueTools.length > 0 ? uniqueTools.join(", ") : "unknown";
  const countLabel = `${deniedTools.total} ${deniedTools.total === 1 ? "tool call" : "tool calls"}`;
  const truncatedNote = deniedTools.countExact === false
    ? " (list truncated; approximate count)"
    : deniedTools.truncated
      ? " (list truncated)"
      : "";
  if (!write) {
    return `AGY blocked ${countLabel}${truncatedNote} under the read-only/safety policy (${names}). Inspect the prompt or diff for unexpected write/command attempts or prompt injection.`;
  }
  return `AGY blocked ${countLabel}${truncatedNote} under the active safety rules (${names}).`;
}

function isAbsoluteWorkspacePath(dir) {
  if (typeof dir !== "string" || !dir) return false;
  if (process.platform === "win32") {
    return /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(dir);
  }
  return path.isAbsolute(dir);
}

function normalizeWorkspacePathForCompare(dir) {
  if (!isAbsoluteWorkspacePath(dir)) return null;
  let resolved;
  try {
    resolved = fs.realpathSync.native(dir);
  } catch {
    resolved = path.resolve(dir);
  }
  if (process.platform === "win32") {
    const normalized = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
    return (normalized || "/").toLowerCase();
  }
  if (resolved === "/") return "/";
  return resolved.replace(/\/+$/, "") || "/";
}

function isWorkspaceCwdMismatch(cwd, initCwd) {
  if (!initCwd) return false;
  const expected = normalizeWorkspacePathForCompare(cwd);
  const observed = normalizeWorkspacePathForCompare(initCwd);
  return !expected || !observed || expected !== observed;
}

function resolveResumeWorkspaceNotice({ cwd, initCwd, resumeLast = false, write = false } = {}) {
  if (!resumeLast || !initCwd) return null;
  if (!isWorkspaceCwdMismatch(cwd, initCwd)) {
    return null;
  }
  return write
    ? `Resumed AGY conversation reported working directory ${initCwd} instead of ${cwd}; write edits may have landed in that directory.`
    : `Resumed AGY conversation reported working directory ${initCwd} instead of ${cwd}.`;
}

function buildAgyProtection({
  engineInfo,
  mode,
  settingsPassed,
  isolatedCwd,
  structured,
  deniedTools = null,
  customizationResult = null,
  tempCleanupFailed = false,
  agySecretScan = null,
  extra = {}
}) {
  if (engineInfo.engine !== "agy") return null;
  const settingsCapable = Boolean(engineInfo.supportsSettings);
  const settingsSupportStatus = engineInfo.settingsSupportStatus ?? (settingsCapable ? "supported" : "unsupported");
  const expectedPermissionMode = settingsPassed && (mode === "review-diff" || mode === "read-only")
    ? "request-review"
    : null;
  const streamed = Boolean(structured?.streamed);
  const initObserved = Boolean(structured?.initObserved);
  const initPermissionMode = structured?.initPermissionMode ?? null;
  const initPermissionModeMatches = expectedPermissionMode
    ? Boolean(initObserved && initPermissionMode === expectedPermissionMode)
    : null;
  let degradedReason = null;
  if (settingsSupportStatus === "probe-failed") {
    degradedReason = "agy --help probe failed; --settings support could not be verified";
  } else if (!settingsCapable) {
    degradedReason = "agy binary does not advertise --settings";
  } else if (settingsPassed && !initObserved) {
    degradedReason = "stream-json init event not observed";
  } else if (expectedPermissionMode && initPermissionMode !== expectedPermissionMode) {
    degradedReason = `unexpected init permission_mode: ${initPermissionMode ?? "none"}`;
  }

  return {
    settingsCapable,
    settingsSupportStatus,
    settingsPassed,
    initObserved,
    expectedPermissionMode,
    initPermissionMode,
    initPermissionModeMatches,
    degradedReason,
    mode,
    isolatedCwd,
    streamObserved: streamed,
    denialTelemetryAvailable: Boolean(streamed && (structured?.stepUpdatesObserved || structured?.resultObserved)),
    deniedToolsObserved: Boolean(deniedTools?.total > 0),
    customizationCheck: customizationResult?.status ?? (isolatedCwd ? "not-applicable-isolated-cwd" : "none"),
    customizationCheckScope: customizationResult?.check?.scope ?? (isolatedCwd ? "isolated-cwd" : "none"),
    customizationRepoRootStatus: customizationResult?.check?.repoRootStatus ?? null,
    tempCleanupFailed,
    ...(agySecretScan ? {
      secretScanComplete: Boolean(
        agySecretScan.rootScanned &&
        !agySecretScan.truncated &&
        agySecretScan.readErrors === 0 &&
        agySecretScan.skippedUnsafeNames === 0 &&
        agySecretScan.skippedSymlinkDirs === 0 &&
        agySecretScan.symlinkErrors === 0
      ),
      secretScanRootScanned: Boolean(agySecretScan.rootScanned),
      secretScanTruncated: agySecretScan.truncated,
      secretScanBudgetExhausted: agySecretScan.budgetExhausted,
      secretScanDepthTruncated: agySecretScan.depthTruncated,
      secretScanSkippedNames: agySecretScan.skippedUnsafeNames,
      secretScanReadErrors: agySecretScan.readErrors,
      secretScanSkippedSymlinkDirs: agySecretScan.skippedSymlinkDirs,
      secretScanSymlinkErrors: agySecretScan.symlinkErrors,
      secretScanExcludedFixedDirs: agySecretScan.skippedFixedDirsConfig ?? [],
      secretScanSkippedFixedDirs: agySecretScan.skippedFixedDirsObserved ?? []
    } : {}),
    ...extra
  };
}

function enforceAgyWorkspaceCustomizations(cwd, { allowRepoHooks = false } = {}) {
  const check = inspectWorkspaceCustomizations(cwd);
  if (check.missingCwd) {
    return { status: "skipped-missing-cwd", check };
  }
  if (!check.checked) {
    throw new Error(
      `Refusing to start AGY in ${cwd}: could not verify whether auto-loaded workspace customization files exist (${check.error ?? "inspection failed"}). Fix directory permissions or inspect ${cwd} manually.`
    );
  }
  if (check.found.length > 0 && !allowRepoHooks) {
    throw new Error(
      `Refusing to start AGY in ${cwd}: found auto-loaded workspace customization(s): ${check.found.join(", ")}. AGY headless executes workspace hooks even outside trustedWorkspaces. Remove or inspect them, or re-run via the native CLI with --allow-repo-hooks if you trust this repository (MCP tools intentionally omit this opt-in).`
    );
  }
  return { status: check.found.length > 0 ? "allowed-with-flag" : "clean", check };
}

function resolveAgyStructuredResult({ rawStdout, rawStderr, exitCode, result, engineInfo, brainRoot = null, conversationsBefore = null }) {
  // stream-json (1.1.12+) and plain json (1.1.8+) are both possible here, and
  // which one arrived is decided by what was actually printed rather than by the
  // version, so an engine that ignores the flag still parses.
  const stream = readAgyStream(rawStdout);
  const streamed = stream.looksLikeStream();
  const envelope = streamed ? readAgyEnvelopeObject(stream.envelope()) : readAgyEnvelope(rawStdout);
  const failedExit = exitCode === 0 ? 1 : exitCode;
  const initObserved = streamed ? stream.initObserved() : false;
  const stepUpdatesObserved = streamed ? stream.stepUpdatesObserved() : false;
  const resultObserved = streamed ? stream.resultObserved() : false;
  const initPermissionMode = streamed ? stream.permissionMode() : null;
  const rawInitCwd = streamed ? stream.initCwd() : null;
  const initConversationId = streamed ? stream.initConversationId() : null;
  const initConversationConflict = streamed ? stream.initConversationConflict() : false;
  const resolveBoundInitCwd = (targetThreadId) => {
    const initConversationMismatch = Boolean(
      initConversationConflict ||
      (initConversationId && targetThreadId && initConversationId !== targetThreadId)
    );
    const boundInitCwd =
      rawInitCwd &&
      isAbsoluteWorkspacePath(rawInitCwd) &&
      !initConversationMismatch &&
      Boolean(targetThreadId ? initConversationId === targetThreadId : true)
        ? rawInitCwd
        : null;
    return { initCwd: boundInitCwd, rawInitCwd, initConversationMismatch };
  };
  const deniedTools = streamed ? stream.deniedTools() : { items: [], total: 0, truncated: false, countExact: true };

  if (!envelope) {
    // Empty stdout, not merely unparseable stdout: agy was killed before it
    // could print. The turn still ran and was still billed, and agy writes its
    // response to the transcript as it goes, so that file is the only surviving
    // copy — the pre-1.1.8 path already knows how to read it. Output that did
    // arrive and failed to parse is a malformed run and keeps failing, because
    // there the promise of an envelope really was broken.
    const killedBeforePrinting = !String(rawStdout).trim();
    const recovered = brainRoot && killedBeforePrinting ? recoverAgyResponse(brainRoot, conversationsBefore) : null;
    if (recovered?.response) {
      const recoveredThreadId = recovered.convDir ?? null;
      const boundRecovered = resolveBoundInitCwd(recoveredThreadId);
      // No "the match may not be this run's" warning any more: recovery either
      // identifies one conversation or attributes none (agy-transcript.mjs
      // TODO-2). What is left — an unfinished transcript — travels as a non-zero
      // exit and a classified failure, which reaches a background job's rendered
      // output. The warning it replaces went to a stderr that detached workers
      // discard, so it was invisible exactly where it mattered.
      return {
        streamed,
        initObserved,
        stepUpdatesObserved,
        resultObserved,
        initCwd: boundRecovered.initCwd,
        rawInitCwd: boundRecovered.rawInitCwd,
        initConversationMismatch: boundRecovered.initConversationMismatch,
        initPermissionMode,
        deniedTools,
        usage: null,
        structuredOutput: null,
        text: String(recovered.response).trim(),
        // An unfinished transcript row is the same user-visible condition the
        // stream's salvaged deltas describe — text came back, completeness was
        // never established — so it is reported under the same name rather than
        // as a second vocabulary for one situation. Never a whole block: a row
        // that was still being written is what "unfinished" means here.
        salvagedText: recovered.done ? null : String(recovered.response).trim(),
        salvagedBlockComplete: false,
        threadId: recoveredThreadId,
        // A completed transcript row means the work finished even though the
        // envelope never made it out; an incomplete one is partial output, which
        // is worth returning but not worth calling success.
        exitCode: recovered.done ? 0 : failedExit,
        failure: recovered.done
          ? (recovered.failure ?? null)
          : classifyCliFailure({
              engine: engineInfo.engine,
              status: failedExit,
              signal: result.signal,
              error: result.error,
              stdout: rawStdout,
              stderr: rawStderr,
              transcriptReason: recovered.reason
            }),
        recoveredFromTranscript: true
      };
    }

    const missingEnvelopeDeniedText =
      !result.signal && !result.error && deniedTools.total > 0
        ? deniedTools.items.map((item) => item.message).join("\n")
        : null;
    const boundNoEnvelope = resolveBoundInitCwd(stream.state.conversationId);
    return {
      streamed,
      initObserved,
      stepUpdatesObserved,
      resultObserved,
      initCwd: boundNoEnvelope.initCwd,
      rawInitCwd: boundNoEnvelope.rawInitCwd,
      initConversationMismatch: boundNoEnvelope.initConversationMismatch,
      initPermissionMode,
      deniedTools,
      usage: null,
      structuredOutput: null,
      text: null,
      // Kept even without an envelope: the stored job is matched against its
      // thread by this id (newerMismatchForThread), so dropping it would hide a
      // workspace mismatch observed before the turn was killed.
      threadId: stream.state.conversationId ?? null,
      exitCode: failedExit,
      failure: classifyCliFailure({
        engine: engineInfo.engine,
        status: failedExit,
        signal: result.signal,
        error: result.error,
        stdout: rawStdout,
        stderr: rawStderr,
        structuredError: missingEnvelopeDeniedText,
        policyDenied: Boolean(missingEnvelopeDeniedText),
        invalidJson: true,
        noOutput: !String(rawStdout).trim()
      })
    };
  }

  const rawEnvelopeText = typeof envelope.response === "string" ? envelope.response.trim() : "";

  // From AGY 1.1.28 the envelope no longer says whether the turn finished. An
  // expired --print-timeout used to produce {"status":"ERROR","response":""};
  // now it exits 0 with a SUCCESS envelope and says so only on stderr:
  //   [agy] print timeout after 12s with turn in progress; returning partial output
  // (measured on 1.2.2, 2026-09-14, twice, both before any answer text). With an
  // empty response the check below already refused success. With text in it —
  // not measured, but what "returning partial output" promises — a cut-off
  // answer would pass for a complete one. AGY's own statement that the turn was
  // still in progress outranks the status it printed. Anchored on "turn in
  // progress" so a finished turn whose background tasks outlived the timeout is
  // not caught by it.
  const finishReason =
    typeof envelope.finished_reason === "string" ? envelope.finished_reason.trim().toLowerCase() : "";
  const timedOutByEnvelope = finishReason === "print_timeout";
  const interruptedByEnvelope = finishReason === "interrupted";
  const timedOutByStderr = /print timeout after \S+ with turn in progress/i.test(String(rawStderr ?? ""));
  const cutOffMidTurn = timedOutByStderr || timedOutByEnvelope || interruptedByEnvelope;

  // An envelope with no response is what AGY's own print timeout produces.
  // Under stream-json the deltas already received are the only surviving copy of
  // whatever had been written, so they are used rather than reporting nothing.
  // They never override a real response — only fill a gap the envelope left.
  // A response from a cut-off turn is itself salvage: whatever was written, and
  // no more.
  const terminatedByProcess = Boolean(result.signal || result.error);
  // Trust structured_output only on an uninterrupted SUCCESS envelope; a cut-off
  // or failed run's surviving text is salvage, not a schema-certified result.
  const structuredOutput =
    !terminatedByProcess && !cutOffMidTurn && envelope.status === "SUCCESS" && isPlainObject(envelope.structured_output)
      ? envelope.structured_output
      : null;
  const envelopeText = rawEnvelopeText || (structuredOutput ? JSON.stringify(structuredOutput) : "");
  const salvaged = envelopeText
    ? ((cutOffMidTurn || terminatedByProcess) ? envelopeText : "")
    : stream.partialText().trim();
  const text = envelopeText || salvaged;

  // Whether the salvaged text is a finished response block or a sentence cut in
  // half. This is deliberately NOT a claim that the turn was over: the measured
  // stream in gi-2026-08-17-b2d9 has an agent_response reach DONE at step 2 and
  // then run tools through step 55, so AGY answers and keeps working. What a
  // DONE agent_response does settle is that the text in hand is whole, which is
  // the difference between an answer worth reading and a truncated fragment.
  const lastStep = stream.state.lastStep;
  const salvagedBlockComplete = Boolean(salvaged)
    && lastStep?.type === "agent_response"
    && lastStep?.state === "DONE";

  // Success requires no unexpected process termination/error alongside a
  // complete SUCCESS envelope response. Salvaged text is partial by definition.
  const succeeded = !terminatedByProcess && envelope.status === "SUCCESS" && Boolean(envelopeText) && !cutOffMidTurn;
  const fallbackDeniedText =
    !succeeded && !cutOffMidTurn && !terminatedByProcess && !envelope.error && deniedTools.total > 0
      ? deniedTools.items.map((item) => item.message).join("\n")
      : null;

  const resolvedThreadId =
    (typeof envelope.conversation_id === "string" && envelope.conversation_id ? envelope.conversation_id : null) ??
    stream.state.conversationId;
  const boundEnvelope = resolveBoundInitCwd(resolvedThreadId);

  return {
    // Which of the two output shapes actually arrived. The caller needs it to
    // decide whether rawStdout may stand in for an answer: under stream-json it
    // is a machine event log and never may.
    streamed,
    initObserved,
    stepUpdatesObserved,
    resultObserved,
    initCwd: boundEnvelope.initCwd,
    rawInitCwd: boundEnvelope.rawInitCwd,
    initConversationMismatch: boundEnvelope.initConversationMismatch,
    initPermissionMode,
    deniedTools,
    usage: envelope.usage ?? null,
    structuredOutput,
    text,
    // What the caller needs to say "this is partial, and here is how far it
    // got" instead of "it timed out". Null when nothing was salvaged.
    salvagedText: salvaged || null,
    salvagedBlockComplete,
    progressLabel: streamed && !succeeded ? stream.progressLabel() : null,
    threadId: resolvedThreadId,
    exitCode: succeeded ? 0 : failedExit,
    failure: succeeded
      ? null
      : classifyCliFailure({
          engine: engineInfo.engine,
          status: failedExit,
          signal: result.signal,
          error: result.error,
          stdout: rawStdout,
          stderr: rawStderr,
          timedOut: timedOutByStderr || timedOutByEnvelope,
          cancelled: interruptedByEnvelope,
          structuredError: [envelope.error, fallbackDeniedText].filter(Boolean).join("\n") || null,
          policyDenied: Boolean(fallbackDeniedText),
          // The same text, kept for the user rather than only for the match. It
          // is the only place a rejected `--model` names the ids AGY accepts, and
          // the only place a rate limit says when it resets.
          detail: envelope.error ?? null,
          noOutput: !text
        })
  };
}

// Did the resume land on the thread the caller resolved?
//
// On AGY the id is pinned with `--conversation`, so a mismatch would mean the id
// stopped meaning what it meant — worth saying, but not expected. On gemini it is
// the whole story: `--resume` only accepts "latest", so the turn continues
// whatever gemini saw last, which need not be the tracked thread. That cannot be
// prevented from here, so it is measured instead — the same choice readonly-guard
// makes, and for the same reason: an unverifiable promise is worse than a
// verified report.
//
// A resumed conversation carries its original workspace, so landing on the wrong
// thread means a write turn writes somewhere else. That is why `write` sharpens
// the wording rather than being left for the reader to infer.
export function resolveResumeMismatch({ resumeThreadId, threadId, engine, write = false }) {
  if (!resumeThreadId) return null;
  // No id back at all: a failed or killed turn has nothing to compare, and
  // claiming a mismatch there would be inventing one.
  if (!threadId) return null;
  if (threadId === resumeThreadId) return null;
  const where = write
    ? "This turn could write, and a resumed conversation keeps its own workspace, so any edits may have landed in that conversation's directory rather than this one"
    : "A resumed conversation keeps its own workspace, so the reply may be about a different project";
  return `Resume landed on ${engine} conversation ${threadId}, not the tracked thread ${resumeThreadId}. ${where}. Start a fresh task instead of continuing this one.`;
}

async function executeEngineCommand({
  engineInfo,
  commandArgs,
  cwd,
  input,
  maxBuffer,
  timeout,
  onProgress,
  runCommandFn,
  runCommandStreamingFn,
}) {
  const useStreaming =
    engineInfo.engine === "agy" &&
    (runCommandStreamingFn !== runCommandStreaming || runCommandFn === runCommand);

  if (useStreaming) {
    const reader = createAgyStreamReader({
      onProgress: onProgress
        ? (event) =>
            onProgress({
              ...event,
              engine: engineInfo.engine,
            })
        : null,
    });
    return runCommandStreamingFn(engineInfo.binary, commandArgs, {
      cwd,
      input,
      maxBuffer,
      timeout,
      onStdoutLine: (line) => reader.accept(stripAnsi(line)),
    });
  }

  return runCommandFn(engineInfo.binary, commandArgs, {
    cwd,
    input,
    maxBuffer,
    timeout,
  });
}

// The third parameter mirrors dispatchBackgroundTask's { spawnFn, detectEngineFn }
// seam. It exists so the engine-response logic can be exercised without a real
// binary: the Windows AGY stand-in must be an absolute .exe (CVE-2024-27980), so
// a fixture there cannot report a chosen version, and spawn-driven tests cost
// ~150s per suite against ~0.2s for direct calls.
export async function runGeminiTurn(cwd, options = {}, { runCommandFn = runCommand, runCommandStreamingFn = runCommandStreaming, detectEngineFn = detectEngine } = {}) {
  const {
    prompt,
    effort: requestedEffort,
    write = true,
    resumeLast = false,
    resumeThreadId = null,
    resumeWorkspaceVerified = false,
    allowUnverifiedResumeWorkspace = false,
    engine: requestedEngine,
    timeoutSeconds = null,
    allowRepoHooks = false,
    onProgress
  } = options;
  let { model } = options;
  let effort = requestedEffort;

  onProgress?.({ message: "Detecting engine...", phase: "starting" });

  const engineInfo = detectEngineFn(requestedEngine ?? null);
  noticeUnverifiedAgy(engineInfo, onProgress);

  let customizationResult = null;
  if (engineInfo.engine === "agy") {
    if (resumeLast && write && !resumeWorkspaceVerified && !allowUnverifiedResumeWorkspace) {
      throw new Error(
        `Refusing to resume a write-capable AGY conversation (${resumeThreadId ?? "unknown"}) without verified workspace binding to ${cwd}. Start a fresh turn with --write, or resume once without --write to verify the workspace.`
      );
    }
    customizationResult = enforceAgyWorkspaceCustomizations(cwd, { allowRepoHooks });
    if (model || effort) {
      model = normalizeAgyRequestedModel(model);
      effort = normalizeAgyEffort(effort);
    }
  } else {
    if (!model && effort) {
      model = mapEffortToModel(effort);
    }
    model = normalizeRequestedModel(model) ?? model;
  }

  // Both engines take the prompt on stdin and answer in a JSON envelope. AGY
  // has done so since 1.1.2 and 1.1.8 respectively, which the declared floor
  // (AGY_MINIMUM_VERSION) now guarantees, so neither is conditional any more.
  const agyStructured = engineInfo.engine === "agy";
  const useJson = true;
  const spawnTimeoutMs = resolveSpawnTimeoutMs(engineInfo.engine, timeoutSeconds);

  // AGY returns the response, conversation id, and terminal status in a stdout
  // envelope, so the transcript is no longer a source — but the snapshot stays,
  // and this is the reason it survived the version floor: when agy is killed
  // before it prints, the turn has still run and still been billed, and the
  // transcript on disk is the only remaining copy of what it produced. That is
  // a live path on current AGY, not a legacy one. Costs one readdir. Give agy's
  // own --print-timeout a shorter window than the hard spawn kill so it
  // self-terminates and flushes before SIGKILL.
  let agyBrainRoot = null;
  let agyBefore = null;
  let agyPrintTimeoutMs = spawnTimeoutMs;
  let agySecretScan = null;
  let agySettingsPayload = null;
  if (engineInfo.engine === "agy") {
    agyBrainRoot = resolveAgyBrainRoot();
    agyBefore = listConvDirs(agyBrainRoot);
    agyPrintTimeoutMs = resolveAgyPrintTimeoutMs(spawnTimeoutMs);
    if (engineInfo.supportsSettings === true) {
      agySecretScan = collectWorkspaceSecretDenyRules(cwd);
      agySettingsPayload = buildAgySettingsPayload({
        mode: write ? "write" : "read-only",
        workspaceDir: cwd,
        secretDenyRules: agySecretScan.rules
      });
    } else {
      const probeFailed = engineInfo.settingsSupportStatus === "probe-failed";
      const scopeDesc = write ? ".git/ and secret-file rules are inactive" : "pre-execution read-only lock is inactive (relying on post-turn diff guard)";
      onProgress?.({
        message: probeFailed
          ? `AGY --help probe failed; --settings support could not be verified, so ${scopeDesc}.`
          : `AGY binary does not advertise --settings; ${scopeDesc}.`,
        phase: "starting",
        engine: engineInfo.engine
      });
    }
  }

  onProgress?.({ message: `Starting ${engineInfo.engine} turn...`, phase: "running", engine: engineInfo.engine });

  // Snapshot before the turn, whatever mode it is in. A read-only turn needs it
  // because older AGY builds lack `--settings` (see readonly-guard.mjs); a write
  // turn needs it to report which files it actually changed.
  const workspaceBefore = snapshotWorkspace(cwd);

  let tempCleanupFailed = false;
  const result = engineInfo.engine === "agy" && agySettingsPayload
    ? await withAgyTempContext(
        {
          settingsPayload: agySettingsPayload,
          isolatedCwd: false,
          onCleanupError: () => {
            tempCleanupFailed = true;
          }
        },
        async ({ settingsFile }) => {
        const args = buildCliArgs(engineInfo.engine, {
          prompt,
          model,
          effort,
          write,
          resumeLast,
          resumeThreadId,
          timeoutMs: agyPrintTimeoutMs,
          agyVersion: engineInfo.version,
          outputJson: useJson,
          workspaceDir: cwd,
          settingsFile
        });
        return executeEngineCommand({
          engineInfo,
          commandArgs: args,
          cwd,
          input: prompt,
          maxBuffer: MAX_BUFFER,
          timeout: spawnTimeoutMs,
          onProgress,
          runCommandFn,
          runCommandStreamingFn,
        });
      })
    : await (async () => {
        const args = buildCliArgs(engineInfo.engine, {
          prompt,
          model,
          effort,
          write,
          resumeLast,
          resumeThreadId,
          timeoutMs: engineInfo.engine === "agy" ? agyPrintTimeoutMs : spawnTimeoutMs,
          agyVersion: engineInfo.version,
          outputJson: useJson,
          // Orients a read-only AGY turn on this repository. A write turn is already
          // oriented by --new-project; buildCliArgs picks between them.
          workspaceDir: cwd
        });
        return executeEngineCommand({
          engineInfo,
          commandArgs: args,
          cwd,
          input: prompt,
          maxBuffer: MAX_BUFFER,
          timeout: spawnTimeoutMs, // hard kill — grace-later than agy's --print-timeout
          onProgress,
          runCommandFn,
          runCommandStreamingFn,
        });
      })();

  let rawStdout = stripAnsi(result.stdout ?? "");
  let rawStderr = stripAnsi(result.stderr ?? "");
  let exitCode = result.status ?? (result.error ? 1 : 0);
  let modelFallbackNote = null;

  // Graceful degradation (gemini engine): a requested model id that is not found
  // (preview/retired, or absent on this CLI version) retries ONCE on the GA
  // fallback so the task still runs instead of hard-failing.
  //
  // Scoped to gemini because isModelNotFoundError matches gemini's wording, not
  // because AGY cannot hit the case: AGY 1.1.10+ does take --model (verified on
  // 1.1.12), and a bad AGY model id therefore hard-fails with no fallback. That
  // is a gap, not an impossibility — the earlier note here said AGY has no model
  // selection, which stopped being true two AGY releases before this comment was
  // read again.
  if (engineInfo.engine === "gemini" && model && model !== GA_FALLBACK_MODEL && isModelNotFoundError(rawStdout, rawStderr, tryParseJsonFromText(rawStdout))) {
    process.stderr.write(`[gemini-companion] Model '${model}' is unavailable on this gemini CLI (model-not-found); retrying task on GA fallback '${GA_FALLBACK_MODEL}'.\n`);
    const fbArgs = buildCliArgs("gemini", {
      prompt,
      model: GA_FALLBACK_MODEL,
      write,
      resumeLast,
      timeoutMs: spawnTimeoutMs,
      outputJson: useJson,
    });
    const fbResult = runCommandFn(engineInfo.binary, fbArgs, { cwd, input: prompt, maxBuffer: MAX_BUFFER, timeout: spawnTimeoutMs });
    rawStdout = stripAnsi(fbResult.stdout ?? "");
    rawStderr = stripAnsi(fbResult.stderr ?? "");
    exitCode = fbResult.status ?? (fbResult.error ? 1 : 0);
    modelFallbackNote = `Requested model '${model}' was unavailable on this gemini CLI; task ran on the GA fallback '${GA_FALLBACK_MODEL}'.`;
  }

  let finalMessage = rawStdout.trim();
  let threadId = null;
  let reasoningSummary = extractReasoningSummary(rawStderr) ?? null;
  let recoveryFailure = null;
  let structured = null;
  // "Text came back, and nothing established that it is complete." Set only by
  // the paths that know it first-hand — the stream's salvaged deltas and an
  // unfinished transcript row — rather than inferred from the failure category,
  // which would put the answer to a question neither of them was asked.
  let partial = false;

  if (agyStructured) {
    structured = resolveAgyStructuredResult({ rawStdout, rawStderr, exitCode, result, engineInfo, brainRoot: agyBrainRoot, conversationsBefore: agyBefore });
    exitCode = structured.exitCode;
    recoveryFailure = annotateFailureWithProgress(structured.failure, structured);
    threadId = structured.threadId;
    // Under stream-json, rawStdout is a JSONL event log — not an answer, and not
    // anything a caller should be handed behind DELEGATED_OUTPUT_MARKER. Leaving
    // finalMessage at its rawStdout default when the run produced no text did
    // exactly that: an 84-line event stream relayed as the delegated model's
    // reply. So a stream always speaks through structured.text, empty included.
    //
    // The plain-json path keeps the fallback. There rawStdout is a malformed or
    // unparseable envelope, which is a diagnostic worth showing, and suppressing
    // it would remove information rather than noise.
    if (structured.streamed) finalMessage = structured.text ?? "";
    else if (structured.text) finalMessage = structured.text;
    partial = Boolean(structured.salvagedText);
  } else if (useJson) {
    // For gemini engine with JSON output, extract response text and session_id
    const outer = tryParseJsonFromText(rawStdout);
    if (outer) {
      threadId = typeof outer.session_id === "string" ? outer.session_id : null;
      const responseText = (typeof outer.response === "string" ? outer.response : outer?.response?.text) ?? rawStdout;
      finalMessage = responseText.trim();
    }
  }

  if (!finalMessage && exitCode === 0) {
    exitCode = 1;
  }

  // `touchedFiles` used to be a regex for filename-shaped tokens in the model's
  // reply, which is not the same question. It reported files that were merely
  // mentioned — including paths that did not exist in the workspace — and
  // missed files that were changed without being named. Both directions were
  // wrong, and nothing rendered or tested it, so it stayed wrong. It is now the
  // set of paths that actually changed in the working tree during this turn.
  const workspaceChanges = detectWrites(workspaceBefore, cwd);
  const touchedFiles = workspaceChanges.written;
  const failure = recoveryFailure ?? (exitCode !== 0 || !finalMessage
    ? classifyCliFailure({
        engine: engineInfo.engine,
        status: exitCode,
        signal: result.signal,
        error: result.error,
        stdout: finalMessage || rawStdout,
        stderr: rawStderr,
        noOutput: !finalMessage
      })
    : null);

  // Only report when there is something to report: a clean read-only turn says
  // nothing, so the warning keeps its meaning when it does appear.
  const readOnlyNotice = write ? null : describeReadOnlyWrites(workspaceChanges, { policyLocked: Boolean(agySettingsPayload) });
  if (readOnlyNotice) {
    process.stderr.write(`[gemini-companion] ${readOnlyNotice}
`);
  }

  const resumeNotice = resolveResumeMismatch({ resumeThreadId, threadId, engine: engineInfo.engine, write });
  if (resumeNotice) {
    process.stderr.write(`[gemini-companion] ${resumeNotice}
`);
  }

  const rawOrBoundInitCwd = structured?.rawInitCwd ?? structured?.initCwd ?? null;
  const resumeWorkspaceNotice = resolveResumeWorkspaceNotice({
    cwd,
    initCwd: rawOrBoundInitCwd,
    resumeLast,
    write
  });
  if (resumeWorkspaceNotice) {
    process.stderr.write(`[gemini-companion] ${resumeWorkspaceNotice}
`);
  }

  const workspaceMismatch = Boolean(
    resumeWorkspaceNotice ||
    structured?.initConversationMismatch ||
    isWorkspaceCwdMismatch(cwd, rawOrBoundInitCwd)
  );

  const deniedTools = structured?.deniedTools?.total ? structured.deniedTools : null;
  const deniedToolsNotice = describeDeniedTools(deniedTools, { write });
  if (deniedToolsNotice) {
    process.stderr.write(`[gemini-companion] ${deniedToolsNotice}
`);
  }
  const agyProtection = buildAgyProtection({
    engineInfo,
    mode: engineInfo.supportsSettings ? (write ? "write" : "read-only") : "none",
    settingsPassed: Boolean(agySettingsPayload),
    isolatedCwd: false,
    structured,
    deniedTools,
    customizationResult,
    tempCleanupFailed,
    agySecretScan,
    extra: {
      resumedWorkspaceUnverified: Boolean(resumeLast && !resumeWorkspaceVerified),
      resumedWorkspaceCoverage: !resumeLast
        ? "not-resumed"
        : (resumeWorkspaceVerified ? "verified-from-job-store" : "post-turn-init-cwd-only"),
      initCwd: structured?.initCwd ?? null,
      initConversationMismatch: Boolean(structured?.initConversationMismatch),
      workspaceMismatch
    }
  });

  onProgress?.({ message: exitCode === 0 ? "Turn completed." : "Turn failed.", phase: exitCode === 0 ? "done" : "failed" });

  return {
    status: exitCode,
    // Precedence against a zero exit is not decided here. runTrackedJob applies
    // it in one place, and duplicating the rule as an unreachable guard here
    // would mean two statements of one invariant, only one of which is tested.
    partial,
    finalMessage,
    threadId,
    reasoningSummary,
    touchedFiles,
    engine: engineInfo.engine,
    stderr: rawStderr,
    modelFallback: modelFallbackNote,
    ...(agyProtection ? { agyProtection } : {}),
    ...(deniedTools ? { deniedTools } : {}),
    ...(deniedToolsNotice ? { deniedToolsNotice } : {}),
    ...(readOnlyNotice ? { readOnlyNotice, readOnlyWrites: workspaceChanges.written } : {}),
    ...(resumeNotice ? { resumeNotice, resumeExpectedThreadId: resumeThreadId } : {}),
    ...(resumeWorkspaceNotice ? { resumeWorkspaceNotice } : {}),
    ...(failure ? { failure } : {})
  };
}

// Same injection seam as runGeminiTurn; see the note there.
export async function runGeminiReview(cwd, options = {}, { runCommandFn = runCommand, runCommandStreamingFn = runCommandStreaming, detectEngineFn = detectEngine } = {}) {
  const { prompt, model: requestedModel, effort: requestedEffort, engine: requestedEngine, isAdversarial = true, deep = false, jsonSchemaFile = DEFAULT_REVIEW_SCHEMA, timeoutSeconds = null, allowRepoHooks = false, onProgress } = options;

  // Mode-aware label: the standard /review and adversarial /adversarial-review
  // share this runner, so the progress line must reflect the actual mode.
  onProgress?.({ message: `Starting ${isAdversarial ? "adversarial review" : "review"}...`, phase: "reviewing" });

  // Same engine selection as a task: whatever the user asked for, else `auto`.
  //
  // This used to pass "gemini" as the default, which made an unspecified engine
  // look like an explicit request — and an explicit request deliberately skips
  // the credential check, because a user naming an engine should get that engine
  // or a clear error. So a gemini CLI that was installed but unauthenticated was
  // selected here and failed every review, while a working AGY sat beside it.
  // Only a *missing* gemini binary reached the fallback.
  //
  // The reason for the preference is also gone: it was "prefer gemini for JSON
  // output", true when only gemini could emit structured output. AGY has carried
  // the same JSON envelope since 1.1.8 (plugin v0.11.0).
  const engineInfo = detectEngineFn(requestedEngine ?? null);
  // Reported as its own event rather than folded into the line above, which is
  // printed before detection runs: a review job queued under `auto` otherwise had
  // no way to say which engine it picked until it finished.
  onProgress?.({ message: `Using ${engineInfo.engine}.`, phase: "reviewing", engine: engineInfo.engine });
  noticeUnverifiedAgy(engineInfo, onProgress);
  const agyStructured = engineInfo.engine === "agy";
  const useJson = true;

  let model;
  let effort = null;
  let customizationResult = null;
  if (engineInfo.engine === "agy") {
    customizationResult = deep
      ? enforceAgyWorkspaceCustomizations(cwd, { allowRepoHooks })
      : null;
    if (requestedModel || requestedEffort) {
      model = normalizeAgyRequestedModel(requestedModel);
      effort = normalizeAgyEffort(requestedEffort);
    }
  } else {
    if (!requestedModel && requestedEffort) {
      model = mapEffortToModel(requestedEffort);
    }
    model = normalizeRequestedModel(model ?? requestedModel) ?? "gemini-2.5-flash";
  }

  const spawnTimeoutMs = resolveSpawnTimeoutMs(engineInfo.engine, timeoutSeconds);

  // AGY returns the review in a stdout envelope. The transcript snapshot stays
  // for one case only: a run killed before it printed, whose already-billed
  // output survives nowhere else (see resolveAgyStructuredResult). Give agy's
  // --print-timeout a grace window shorter than the hard spawn kill so it
  // flushes before SIGKILL.
  let agyBrainRoot = null;
  let agyBefore = null;
  let agyPrintTimeoutMs = spawnTimeoutMs;
  let agySecretScan = null;
  let agySettingsPayload = null;
  if (engineInfo.engine === "agy") {
    agyBrainRoot = resolveAgyBrainRoot();
    agyBefore = listConvDirs(agyBrainRoot);
    agyPrintTimeoutMs = resolveAgyPrintTimeoutMs(spawnTimeoutMs);
    if (engineInfo.supportsSettings === true) {
      if (deep) {
        agySecretScan = collectWorkspaceSecretDenyRules(cwd);
        agySettingsPayload = buildAgySettingsPayload({
          mode: "read-only",
          workspaceDir: cwd,
          secretDenyRules: agySecretScan.rules
        });
      } else {
        agySettingsPayload = buildAgySettingsPayload({ mode: "review-diff" });
      }
    } else {
      const probeFailed = engineInfo.settingsSupportStatus === "probe-failed";
      onProgress?.({
        message: probeFailed
          ? "AGY --help probe failed; --settings support could not be verified, so pre-execution read-only lock is inactive (relying on post-turn diff guard)."
          : "AGY binary does not advertise --settings; pre-execution read-only lock is inactive (relying on post-turn diff guard).",
        phase: "reviewing",
        engine: engineInfo.engine
      });
    }
  }

  // A review is read-only by construction — no --yolo, no --write — and
  // non-deep AGY reviews additionally isolate `cwd` in an empty temporary
  // directory so repository `.agents/hooks.json` files are never discovered.
  // Snapshot the real repository `cwd` either way as a post-turn backstop.
  const workspaceBefore = snapshotWorkspace(cwd);

  let tempCleanupFailed = false;
  let actualIsolatedCwd = false;
  const useTempContext = engineInfo.engine === "agy" && (agySettingsPayload != null || !deep);
  const result = useTempContext
    ? await withAgyTempContext(
        {
          settingsPayload: agySettingsPayload,
          isolatedCwd: !deep,
          onCleanupError: () => {
            tempCleanupFailed = true;
          }
        },
        async ({ settingsFile, isolatedCwdPath }) => {
          const spawnCwd = !deep ? isolatedCwdPath : cwd;
          actualIsolatedCwd = Boolean(isolatedCwdPath && spawnCwd === isolatedCwdPath);
          const args = buildCliArgs(engineInfo.engine, {
            prompt,
            model,
            effort,
            write: false,
            outputJson: useJson,
            timeoutMs: agyPrintTimeoutMs,
            agyVersion: engineInfo.version,
            workspaceDir: deep ? cwd : null,
            settingsFile,
            jsonSchemaFile
          });
          return executeEngineCommand({
            engineInfo,
            commandArgs: args,
            cwd: spawnCwd,
            input: prompt,
            maxBuffer: MAX_BUFFER,
            timeout: spawnTimeoutMs,
            onProgress,
            runCommandFn,
            runCommandStreamingFn,
          });
        }
      )
    : await (async () => {
        const args = buildCliArgs(engineInfo.engine, {
          prompt,
          model,
          effort,
          // Read-only: no --yolo, and deliberately no --approval-mode plan either.
          // buildCliArgs explains why plan mode is the weaker read-only shape.
          write: false,
          outputJson: useJson,
          timeoutMs: engineInfo.engine === "agy" ? agyPrintTimeoutMs : spawnTimeoutMs,
          ...(engineInfo.engine === "agy" ? { agyVersion: engineInfo.version, workspaceDir: deep ? cwd : null, jsonSchemaFile } : {})
        });
        return executeEngineCommand({
          engineInfo,
          commandArgs: args,
          cwd,
          input: prompt,
          maxBuffer: MAX_BUFFER,
          timeout: spawnTimeoutMs, // hard kill — grace-later than agy's --print-timeout
          onProgress,
          runCommandFn,
          runCommandStreamingFn,
        });
      })();

  let rawStdout = stripAnsi(result.stdout ?? "");
  let rawStderr = stripAnsi(result.stderr ?? "");
  let exitCode = result.status ?? (result.error ? 1 : 0);
  let modelFallbackNote = null;

  // Graceful degradation (gemini engine): if the requested model id is not found
  // (preview/retired, or absent on this CLI version), retry ONCE on the GA
  // fallback so the user still gets a review instead of a hard failure — and
  // surface the substitution loudly.
  if (engineInfo.engine === "gemini" && model && model !== GA_FALLBACK_MODEL && isModelNotFoundError(rawStdout, rawStderr, tryParseJsonFromText(rawStdout))) {
    process.stderr.write(`[gemini-companion] Model '${model}' is unavailable on this gemini CLI (model-not-found); retrying review on GA fallback '${GA_FALLBACK_MODEL}'.\n`);
    const fbArgs = buildCliArgs("gemini", {
      prompt,
      model: GA_FALLBACK_MODEL,
      write: false,
      outputJson: useJson,
      timeoutMs: spawnTimeoutMs,
    });
    const fbResult = runCommandFn(engineInfo.binary, fbArgs, { cwd, input: prompt, maxBuffer: MAX_BUFFER, timeout: spawnTimeoutMs });
    rawStdout = stripAnsi(fbResult.stdout ?? "");
    rawStderr = stripAnsi(fbResult.stderr ?? "");
    exitCode = fbResult.status ?? (fbResult.error ? 1 : 0);
    modelFallbackNote = `Requested model '${model}' was unavailable on this gemini CLI; review ran on the GA fallback '${GA_FALLBACK_MODEL}'.`;
  }

  let reasoningSummary = extractReasoningSummary(rawStderr) ?? null;

  let reviewJson = null;
  let reviewText = rawStdout.trim();
  let recoveryFailure = null;
  let structured = null;
  // Same meaning as on the task path: text came back, completeness unestablished.
  let partial = false;

  if (agyStructured) {
    structured = resolveAgyStructuredResult({ rawStdout, rawStderr, exitCode, result, engineInfo, brainRoot: agyBrainRoot, conversationsBefore: agyBefore });
    exitCode = structured.exitCode;
    recoveryFailure = annotateFailureWithProgress(structured.failure, structured);
    // Same rule as the task path: a stream's rawStdout is an event log, so it
    // never stands in for review output. Parsing it for findings would be worse
    // still — the events are valid JSON, so a JSON-shaped non-review could reach
    // the findings renderer.
    if (structured.structuredOutput) {
      reviewJson = structured.structuredOutput;
      reviewText = structured.text || JSON.stringify(structured.structuredOutput);
    } else if (structured.streamed) {
      reviewText = structured.text ?? "";
      reviewJson = reviewText ? tryParseJsonFromText(reviewText) : null;
    } else if (structured.text) {
      reviewText = structured.text;
      reviewJson = tryParseJsonFromText(reviewText);
    }
    partial = Boolean(structured.salvagedText);
  } else if (useJson) {
    // Gemini --output-format json wraps the response in an outer JSON envelope.
    // The text payload lives at different paths depending on CLI version:
    //   { response: "text..." }          — string (common with stdin delivery)
    //   { response: { text: "..." } }    — nested object (older format)
    //   { candidates[0].content... }     — raw API shape
    const outerParsed = tryParseJsonFromText(rawStdout);
    if (outerParsed) {
      const innerText =
        outerParsed?.response?.text ??
        (typeof outerParsed?.response === "string" ? outerParsed.response : null) ??
        outerParsed?.candidates?.[0]?.content?.parts?.[0]?.text ??
        outerParsed?.text ??
        rawStdout;
      reviewText = typeof innerText === "string" ? innerText.trim() : rawStdout;
      reviewJson = tryParseJsonFromText(reviewText);
    } else {
      reviewJson = tryParseJsonFromText(rawStdout);
    }
  } else {
    reviewJson = tryParseJsonFromText(rawStdout);
  }

  if (!reviewText && exitCode === 0) {
    exitCode = 1;
  }

  const failure = recoveryFailure ?? (exitCode !== 0 || !reviewText || !reviewJson
    ? classifyCliFailure({
        engine: engineInfo.engine,
        status: exitCode,
        signal: result.signal,
        error: result.error,
        stdout: reviewText || rawStdout,
        stderr: rawStderr,
        noOutput: !reviewText,
        invalidJson: Boolean(reviewText && !reviewJson)
      })
    : null);

  const workspaceChanges = detectWrites(workspaceBefore, cwd);
  const readOnlyNotice = describeReadOnlyWrites(workspaceChanges, { policyLocked: Boolean(agySettingsPayload) });
  const deniedTools = structured?.deniedTools?.total ? structured.deniedTools : null;
  const deniedToolsNotice = describeDeniedTools(deniedTools, { write: false });
  if (deniedToolsNotice) {
    process.stderr.write(`[gemini-companion] ${deniedToolsNotice}
`);
  }
  const agyProtection = buildAgyProtection({
    engineInfo,
    mode: engineInfo.supportsSettings ? (deep ? "read-only" : "review-diff") : "none",
    settingsPassed: Boolean(agySettingsPayload),
    isolatedCwd: actualIsolatedCwd,
    structured,
    deniedTools,
    customizationResult,
    tempCleanupFailed,
    agySecretScan
  });

  onProgress?.({ message: exitCode === 0 ? "Review completed." : "Review failed.", phase: exitCode === 0 ? "done" : "failed" });

  return {
    status: exitCode,
    partial,
    reviewText,
    reviewJson,
    reasoningSummary,
    engine: engineInfo.engine,
    stderr: rawStderr,
    modelFallback: modelFallbackNote,
    ...(agyProtection ? { agyProtection } : {}),
    ...(deniedTools ? { deniedTools } : {}),
    ...(deniedToolsNotice ? { deniedToolsNotice } : {}),
    ...(readOnlyNotice ? { readOnlyNotice, readOnlyWrites: workspaceChanges.written } : {}),
    ...(failure ? { failure } : {})
  };
}

// Transient gemini failures that warrant a retry of a READ-ONLY review: the CLI
// occasionally returns an empty / `Invalid stream` / malformed-tool-call envelope,
// or a transport-level rate-limit / unavailability — none deterministic. This is
// DISTINCT from model-not-found (handled inline by the GA fallback above): a
// transient flake produces no usable findings at all and is worth re-running.
//
// The signal is matched by CHANNEL to avoid false positives (both ANSI-stripped):
// the malformed-output ENVELOPE phrases never occur in a real review's prose, so we
// accept them on either stream (some builds emit the envelope on stdout with exit 0,
// others on stderr). The loose TRANSPORT words CAN legitimately appear in a review's
// prose (a review may discuss a "500" or "rate limit"), so we trust those only on
// stderr — where the model's review text never lands.
const ENVELOPE_REVIEW_RE = /invalid stream|malformed tool call|empty response|no response/i;
const TRANSPORT_REVIEW_RE = /resource[_ ]?exhausted|unavailable|deadline|temporarily|try again|rate.?limit|\b(429|500|502|503|504)\b|econnreset|socket hang|stream closed/i;

// Refusals that come from the account or the input rather than the wire: no
// number of re-runs changes the answer, so a review must not spend attempts on
// them. Deliberately excludes `model-unavailable` -- see the note below.
const ACCOUNT_STATE_FAILURES = new Set(["quota", "auth", "binary-missing", "prompt-too-long"]);

export function isTransientReviewFailure({ reviewJson, reviewText, stderr } = {}) {
  if (reviewJson != null) return false;                       // got structured findings — success
  const out = (reviewText ?? "").trim();
  const err = (stderr ?? "").trim();
  // Asked BEFORE the transient heuristic, because the two overlap and only one
  // of them is right: TRANSPORT_REVIEW_RE matches `429` and `resource_exhausted`
  // on the theory that they are a passing rate limit, but the SAME words carry a
  // spend cap or an exhausted billing quota, which no number of retries fixes.
  // classifyCliFailure already separates those (`quota` is retryable:false and is
  // tested ahead of `rate-limit`), so defer to it rather than keeping a second
  // opinion here. Measured: a project over its monthly spend cap burned three full
  // review attempts over 10m46s before reporting a non-retryable failure.
  //
  // Named categories, NOT `retryable === false`: the broad test also caught
  // `model-unavailable`, which matches on `unavailable` / `404` -- the same words
  // `503: model X is temporarily unavailable, try again later` carries, and that
  // IS the transport flake this wrapper exists to absorb (issue #132). Only the
  // account-state and input-shape refusals belong here; every category outside
  // this set stays subject to the heuristics below.
  //
  // `tool-permission-denied` and brain-root `transcript-missing` are also outside
  // the set, and that is safe only because both are AGY-only and
  // runGeminiReviewResilient returns on `engine === "agy"` before this function is
  // ever reached. Neither refusal is fixed by a retry, so if AGY retry is ever
  // enabled they must be added here -- the heuristics below name nothing that
  // would catch them.
  if (err && ACCOUNT_STATE_FAILURES.has(classifyCliFailure({ stderr: err }).category)) return false;
  if (!out && !err) return true;                              // empty stdout+stderr — nothing usable
  if (ENVELOPE_REVIEW_RE.test(`${out}\n${err}`)) return true; // envelope — trusted on either channel
  if (TRANSPORT_REVIEW_RE.test(err)) return true;             // transport flake — trusted on stderr only
  return false;                                               // real non-transient output (e.g. prose review) — keep it
}

// AGY states when a rate limit clears, in its own words: `Individual quota
// reached. Please upgrade your subscription to increase your limits. Resets in
// 58s.` (measured on 1.1.24). That sentence is the whole reason an AGY retry can
// be safe -- it turns "retry and hope" into "wait exactly this long, then retry
// once". Returns null when no reset is stated, and the caller must then NOT
// retry: an immediate re-run against a limit that has not cleared burns the
// attempts in seconds and reports the same refusal, which is worse than failing
// once. Deliberately no default guess.
export const AGY_RATE_LIMIT_MAX_WAIT_MS = 90_000;

export function parseRateLimitResetMs(text) {
  const source = String(text ?? "");
  const match = /resets? in\s+(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/i.exec(source);
  if (!match) return null;
  // A compound duration is refused rather than half-read. `Resets in 1m 30s`
  // matched only the leading `1m` and returned 61s, so the retry fired 29 seconds
  // early, was refused again, and burned an attempt plus a full minute of wall
  // clock — precisely the "retry into a limit that has not cleared" failure the
  // no-guess rule above exists to prevent. Reading only the first unit is a guess
  // wearing a measurement's clothes.
  const rest = source.slice(match.index + match[0].length);
  if (/^\s*\d+\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/i.test(rest)) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const ms = /^m/i.test(match[2]) ? value * 60_000 : value * 1000;
  // A grace second: the reset is reported as a whole number and a retry that
  // lands on the same tick is refused again for no reason.
  const waitMs = ms + 1000;
  return waitMs > AGY_RATE_LIMIT_MAX_WAIT_MS ? null : waitMs;
}

// Resilient wrapper around runGeminiReview: a READ-ONLY adversarial review is
// idempotent (no side effects), so a transient empty / `Invalid stream` envelope is
// safe to re-run. The gemini CLI flakes intermittently on this in practice
// (observed needing 2-3 attempts for the SAME input); retrying here removes that
// flakiness from the caller. Composes with runGeminiReview's inline GA-fallback
// (model-not-found) retry: that fixes a deterministic wrong-model error within a
// single attempt; this re-runs the whole review only when no usable result came
// back at all.
//
// agy is still not subject to the heuristics above, and the reasons are worth
// keeping straight, because one of the two that used to hold up a blanket
// exclusion turned out not to cover the case that motivated #142:
//
//   - "its fail-fast timeout handles its distinct failure mode" — true, and it
//     covers a hang. It does not cover a clean structured ERROR envelope that
//     arrives in six seconds, which is what a rate limit is.
//   - "re-spawning it is costly" — true of a review that runs; a refusal came
//     back in 6s and 11s with every token count at zero (measured, AGY 1.1.24).
//   - (a third, agy's transcript-recovery path, stopped applying at AGY 1.1.8;
//     since the version floor it is no longer reachable as a primary path at
//     all, only as salvage for a run killed before it printed.)
//
// So the exclusion is narrowed rather than removed, and narrowed by ALLOWLIST:
// agy retries on `rate-limit` and nothing else. That matters for the warning in
// isTransientReviewFailure — `tool-permission-denied` and brain-root
// `transcript-missing` sit outside ACCOUNT_STATE_FAILURES and are caught by none
// of the heuristics, and they were safe only because agy returned before reaching
// them. An allowlist keeps them unreachable; a denylist would have exposed both.
// Widening this set means adding them to ACCOUNT_STATE_FAILURES first.
//
// And it retries only when AGY says when the limit clears, waiting that long.
// Without a stated reset there is no retry: this wrapper has no backoff, so three
// immediate attempts against a 58-second limit finish in seconds and report the
// same refusal — worse than failing once.
export async function runGeminiReviewResilient(cwd, options = {}, deps = {}) {
  // The spawn seams are forwarded rather than dropped: without this the wrapper's
  // own retry decisions -- the part with the branching -- could only be tested by
  // spawning a real engine, which is why they were not tested at all.
  const { maxAttempts = 3, sleepFn = null, rateLimitWaitBudgetMs = 0, ...reviewDeps } = deps;
  const sleep = sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // Default 0: no caller waits unless it says it can afford to. Worst case for a
  // caller that opts in is this budget in total sleep, plus the spawns.
  let waitBudgetMs = rateLimitWaitBudgetMs;
  let last = null;
  let prevText = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await runGeminiReview(cwd, options, reviewDeps);
    if (last.engine === "agy") {
      // Output first, exactly like every other branch here. Under stream-json an
      // ERROR envelope with an empty `response` still yields salvaged partial
      // text, which runGeminiReview turns into reviewText and can parse into
      // reviewJson — while `failure` stays non-null because the exit was non-zero.
      // So a run CAN come back rate-limited mid-stream with the findings already
      // in hand, and retrying would throw away a usable review to wait a minute
      // for a bare refusal. isTransientReviewFailure returns false the moment
      // reviewJson exists; this branch has to make the same check itself.
      // reviewJson ONLY. Measured: on a pure AGY failure `reviewText` holds the
      // raw envelope JSON rather than a review, so treating non-empty text as
      // "we got something" suppresses every retry — the fix disabling itself.
      // Parsed findings are the one signal that means a review actually exists,
      // which is why isTransientReviewFailure keys on the same thing.
      const produced = Boolean(last.reviewJson);
      const waitMs = !produced && last.failure?.category === "rate-limit"
        // Both channels, not `detail ?? stderr`: `??` only falls back when detail
        // is nullish, and a detail truncated at 2000 characters is non-null while
        // possibly having lost the sentence naming the reset.
        ? parseRateLimitResetMs(`${last.failure?.detail ?? ""}\n${last.stderr ?? ""}`)
        : null;
      // The wait is opt-in and budgeted across the WHOLE call, not per attempt.
      // A foreground `/gemini:review` is one Bash call under the host's default
      // 120s timeout, so sleeping there turns a clean six-second "rate limited"
      // into a killed command that reports nothing — strictly worse than the
      // failure this change set out to improve. Only a detached run, which has no
      // such ceiling, passes a budget.
      const affordable = waitMs !== null && waitMs <= waitBudgetMs;
      if (!affordable || attempt >= maxAttempts) return { ...last, attempts: attempt };
      waitBudgetMs -= waitMs;
      options.onProgress?.({
        message: `AGY rate limit; it reports clearing in ${Math.round((waitMs - 1000) / 1000)}s (attempt ${attempt}/${maxAttempts}). Waiting, then retrying...`,
        phase: "reviewing"
      });
      await sleep(waitMs);
      continue;
    }
    if (!isTransientReviewFailure(last)) return { ...last, attempts: attempt };
    // Backstop for a residual stderr-side false positive: identical non-empty review
    // text across attempts is deterministic output that merely tripped the heuristic,
    // not a flake — keep it rather than burning the remaining retries on the same result.
    const text = (last.reviewText ?? "").trim();
    if (text && text === prevText) return { ...last, attempts: attempt };
    prevText = text;
    if (attempt < maxAttempts) {
      options.onProgress?.({ message: `Transient review failure (attempt ${attempt}/${maxAttempts}); retrying...`, phase: "reviewing" });
    }
  }
  return { ...last, attempts: maxAttempts, exhaustedTransientRetries: true };
}

export function getGeminiAvailability() {
  return binaryAvailable("gemini", ["--version"]);
}

export function getAgyAvailability() {
  return binaryAvailable("agy", ["--version"]);
}

// Moved to lib/gemini-auth.mjs so engine.mjs can consult credentials without an
// import cycle. Re-exported here because these are the existing public names.
export { getGeminiLoginStatus, getGeminiPlanTier, hasGeminiCredentials } from "./gemini-auth.mjs";

export function getAgyLoginStatus() {
  const status = binaryAvailable("agy", ["--version"]);
  if (!status.available) {
    return { loggedIn: false, state: "unavailable", verifiable: false, detail: "AGY binary not found." };
  }
  // AGY 1.1.x uses its own consumerOAuth flow and may store credentials in an
  // OS credential service. Gemini's ~/.gemini/oauth_creds.json is therefore not
  // evidence of AGY authentication. Keep `loggedIn` for JSON compatibility, but
  // pair it with an explicit unknown state so callers do not interpret it as a
  // verified logout.
  //
  // The remedy is no longer only an interactive login. AGY 1.1.10 added ADC and
  // Enterprise/WIF, and 1.1.13 added GEMINI_API_KEY through `modelProvider:
  // "gemini"` in settings.json — a file and an environment variable rather than a
  // flag, which is why `agy --help` shows nothing about it. Naming only the
  // interactive path told a user who had already authenticated to go and do it
  // again.
  //
  // Measured on AGY 1.1.15, 2026-08-19, in a temporary home holding nothing but
  // `{"modelProvider":"gemini"}`, with the same home and no key as the negative
  // control: keyed, `probeAgyLogin()` returns `verified` and spends no turn;
  // unkeyed, it returns `unknown` carrying AGY's own diagnostic, not `logged-out`.
  // So the key route neither fools the probe nor is mistaken for a logout.
  //
  // That no longer holds on 1.5.16, which refuses `/quota` for a key (see
  // AGY_PROBE_KEY_REFUSAL below): the key route now comes back `unknown` from
  // the probe, said as such, and only the interactive login still verifies.
  return {
    loggedIn: false,
    state: "unknown",
    verifiable: false,
    detail: `AGY ${status.detail ?? ""} present; authentication cannot be verified non-interactively. Run \`agy\` once interactively, or use a non-interactive credential: ADC and Enterprise/WIF on 1.1.10+, or GEMINI_API_KEY with \`modelProvider: "gemini"\` in settings.json on 1.1.13+. \`--probe-agy\` settles it for an interactive login; on a GEMINI_API_KEY route AGY 1.5.11+ refuses the probe, and it says so rather than guessing.`.trim(),
  };
}

// Non-interactive AGY authentication check. `getAgyLoginStatus` can only report
// "unknown", which left `/gemini:setup` telling the user to "run an `--engine
// agy` command to confirm it is logged in" — i.e. to spend a billed turn to
// learn whether they are logged in, and to read the answer out of whether it
// failed. This asks AGY a question only an authenticated account can answer and
// costs nothing: measured on 1.1.11, `num_turns: 0` and every token count zero.
//
// Opt-in (`setup --probe-agy`) rather than part of every setup run: it spawns
// AGY and takes ~5 seconds, and `setup` is otherwise a local inspection.
export const AGY_PROBE_TIMEOUT_MS = 30_000;

// AGY's 1.5.11 release notes say `/quota` is no longer answered for a
// GEMINI_API_KEY ("in `-p` runs they exit with code 2"); the plugin has not
// measured any version between 1.1.15 (answered) and 1.5.16. Measured on 1.5.16,
// 2026-11-25, in an isolated home holding only `{"modelProvider":"gemini"}`:
// exit 2, `num_turns: 0`, and
//   /quota failed: not available with a Gemini API key; see https://aistudio.google.com/usage ...
// A made-up key gets the same sentence, so AGY refuses without checking the key
// and the refusal says nothing about whether it works — it must not be read as
// `verified`. Without this branch the sentence reached classifyCliFailure,
// whose rate-limit arm matched the `quota` in the command's own name, and setup
// reported a configured key as a rate limit. If AGY rewords it, the probe falls
// back to that classifier, which is NOT guaranteed to end `unknown`: a rewording
// that contains one of the auth arm's words (`unauth`, `authenticat`, ...) would
// come back `logged-out`. The measured wording contains none of them.
const AGY_PROBE_KEY_REFUSAL = /not available with a Gemini API key/i;

export function probeAgyLogin({ runCommandFn = runCommand, detectEngineFn = detectEngine } = {}) {
  // detectEngine resolves the binary the way every other AGY call does — on
  // Windows an absolute .exe spawned with shell:false (CVE-2024-27980), which
  // also keeps a shell from rewriting the probe's leading `/` into a path.
  let engineInfo;
  try {
    engineInfo = detectEngineFn("agy");
  } catch {
    return { loggedIn: false, state: "unavailable", verifiable: false, detail: "AGY binary not found." };
  }

  const version = engineInfo.version;
  // Running on an unreadable version is a risk the user accepted; SPENDING on
  // one is not the same decision. Below 1.1.11 `/quota` is sent to the model as
  // prompt text, so a probe there costs a real turn to learn nothing, and an
  // unreadable version cannot rule that out. Decline rather than bill.
  if (engineInfo.versionUnverified || agyMeetsFloor(version) !== "ok") {
    return {
      loggedIn: false,
      state: "unknown",
      verifiable: false,
      detail: `Cannot probe AGY without risking a billed turn: ${AGY_VERSION_UNVERIFIED_NOTICE} Read-only slash commands are answered without starting a turn only on a supported AGY, so this check is skipped rather than charged. Run \`agy\` interactively once, or \`agy update\`.`
    };
  }

  // Same grace window as a real turn: an equal --print-timeout would have AGY
  // self-terminate on the tick runCommand kills it, so a slow-but-authenticated
  // account would come back "unknown" instead of verified.
  const printTimeout = formatAgyTimeout(resolveAgyPrintTimeoutMs(AGY_PROBE_TIMEOUT_MS));
  const result = runCommandFn(engineInfo.binary, ["--print-timeout", printTimeout, "-p", "/quota", "--output-format", "json"], {
    timeout: AGY_PROBE_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER
  });
  const envelope = readAgyEnvelope(stripAnsi(result.stdout ?? ""));

  if (envelope?.status === "SUCCESS") {
    return {
      loggedIn: true,
      state: "verified",
      verifiable: true,
      detail: `AGY ${version} answered \`/quota\` from the account, so it is authenticated. No turn was spent.`
    };
  }

  // A failure here is not proof of a logout: the probe can also fail on a
  // network error or a version that answers differently. Say which it was, and
  // do not upgrade "did not answer" into "not logged in".
  const reason = envelope?.error ?? String(result.stderr ?? "").trim() ?? "";
  if (AGY_PROBE_KEY_REFUSAL.test(`${envelope?.error ?? ""}\n${result.stderr ?? ""}`)) {
    return {
      loggedIn: false,
      state: "unknown",
      verifiable: false,
      detail: `AGY ${version} is using a GEMINI_API_KEY and does not answer \`/quota\` for a key (AGY 1.5.11+), so this probe cannot verify that route. AGY refuses without checking the key — a made-up key gets the same answer — so this says nothing about whether the key works; only a real AGY turn uses it. No turn was spent.${reason ? ` (${reason})` : ""}`
    };
  }
  const failure = classifyCliFailure({
    engine: "agy",
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout,
    stderr: envelope?.error ?? result.stderr
  });
  if (failure.category === "auth") {
    return {
      loggedIn: false,
      state: "logged-out",
      verifiable: true,
      detail: `AGY ${version} rejected the \`/quota\` probe as unauthenticated. Run \`agy\` interactively once to sign in, or use a non-interactive credential (ADC/WIF on 1.1.10+, GEMINI_API_KEY with \`modelProvider: "gemini"\` on 1.1.13+). A working key has not been measured reaching this point (AGY 1.1.15 answered the probe for one; 1.5.16 refuses it with its own sentence, reported separately), so this is read as a rejection rather than an unrecognised credential; ADC and WIF remain untested here.${reason ? ` (${reason})` : ""}`
    };
  }
  return {
    loggedIn: false,
    state: "unknown",
    verifiable: false,
    detail: `AGY ${version} did not answer the \`/quota\` probe (${failure.category}), so its authentication state is still unknown.${reason ? ` (${reason})` : ""}`
  };
}

// Deliberately NOT the twin of probeAgyLogin, despite the matching name and
// return shape: AGY's `/quota` is answered by the account without starting a
// turn, so probing it is free. Gemini CLI has no such question — the only way to
// learn whether a stored credential still works is to make a request. On a
// rejected credential that costs nothing (the API answers 400 before generating
// anything), but on a working one it spends a real turn. Every place that offers
// this flag has to say so, or a user who learned `--probe-agy` will assume it is
// free here too.
//
// It exists because the file check cannot see the case that matters most: once
// gemini 0.53.1 migrates OAuth into the keychain and deletes oauth_creds.json,
// an invalid keychain credential is indistinguishable from a good one on disk.
// A one-word prompt answers in seconds, so this ceiling is not about the model —
// it is about not being the reason the answer is inconclusive. At 30s a healthy
// but slow credential (cold start, slow network) was SIGTERM-killed mid-request,
// which bills the turn and *still* reports `unknown`: the user pays and learns
// nothing. A real turn gets DEFAULT_SPAWN_TIMEOUT_MS (600s); the probe does not
// need that much, but it needs enough that a timeout means something is wrong.
export const GEMINI_PROBE_TIMEOUT_MS = 120_000;
const GEMINI_PROBE_PROMPT = "ok";

// `cwd` is positional to match the seam it is installed into
// (`geminiLoginStatusFn(cwd)`, shared with getGeminiLoginStatus). It used to be
// swallowed by the options destructuring, which silently ran the probe in the
// process cwd — so a workspace `.gemini/settings.json` (auth type, model) did
// not apply and the probe could disagree with the very turn it predicts.
export function probeGeminiLogin(cwd = undefined, { runCommandFn = runCommand, detectEngineFn = detectEngine } = {}) {
  let engineInfo;
  try {
    engineInfo = detectEngineFn("gemini");
  } catch {
    return { loggedIn: false, state: "unavailable", verifiable: false, detail: "Gemini CLI binary not found." };
  }

  const version = engineInfo.version ?? "(unknown version)";
  // Shortest possible request, over the same stdin transport a real turn uses,
  // so what the probe proves is what a real turn would do.
  const args = buildCliArgs("gemini", { prompt: GEMINI_PROBE_PROMPT, outputJson: true });
  const result = runCommandFn(engineInfo.binary, args, {
    input: GEMINI_PROBE_PROMPT,
    cwd,
    timeout: GEMINI_PROBE_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER
  });

  if ((result.status ?? (result.error ? 1 : 0)) === 0) {
    return {
      loggedIn: true,
      state: "verified",
      verifiable: true,
      detail: `Gemini CLI ${version} completed a request, so its credential works. This spent a turn.`
    };
  }

  // The probe asks for `--output-format json`, and in that mode gemini can carry
  // the error in a stdout envelope (`{ error: { message } }`) instead of on
  // stderr — see isModelNotFoundError above. classifyCliFailure only folds stdout
  // into its comparison text when `structured: true`, so without this the probe
  // would answer `unknown` for exactly the rejected credential it exists to
  // detect. Measured on 0.54.4 the auth error arrives on stderr, so this is the
  // envelope path held open, not the path in use.
  const envelope = tryParseJsonFromText(stripAnsi(result.stdout ?? ""));
  const rawEnvelopeError = typeof envelope?.error === "string" ? envelope.error : envelope?.error?.message;
  const envelopeError = String(rawEnvelopeError ?? "").trim();
  const reason = envelopeError || String(result.stderr ?? "").trim();
  const failure = classifyCliFailure({
    engine: "gemini",
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout,
    stderr: result.stderr,
    structuredError: envelopeError
  });
  if (failure.category === "auth") {
    return {
      loggedIn: false,
      state: "logged-out",
      verifiable: true,
      detail: `Gemini CLI ${version} rejected the probe as unauthenticated, so its stored credential does not work. Run \`gemini\` once interactively to sign in, or set GEMINI_API_KEY. No turn was spent — the request was refused before any generation.`
    };
  }
  // As with AGY: a probe that failed for another reason is not proof of a logout.
  // Unlike the auth branch, this one cannot promise the request was free — a
  // timeout in particular means it was in flight when we killed it. Say so: the
  // rest of this flag's contract is that its cost is never a surprise.
  return {
    loggedIn: false,
    state: "unknown",
    verifiable: false,
    detail: `Gemini CLI ${version} did not complete the probe (${failure.category}), so its authentication state is still unknown. The request may have reached the API, so it may have spent a turn.${reason ? ` (${shortenProbeReason(reason)})` : ""}`
  };
}

function shortenProbeReason(reason) {
  const collapsed = reason.replace(/\s+/g, " ").trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 197)}...` : collapsed;
}

export function getSessionRuntimeStatus(options = {}) {
  // Unlike the Codex app-server (a shared persistent runtime), the Gemini plugin
  // invokes the CLI directly per command, so the runtime label describes which
  // engine the next command would use rather than a shared session endpoint.
  //
  // It has to *ask* rather than guess. Choosing on binary presence alone reported
  // "gemini CLI (per-command)" under `GEMINI_ENGINE=agy` with an expired gemini
  // credential — naming the one engine that could not have run. detectEngine is
  // the resolver the next command itself uses, so the answer comes from there.
  //
  // The two `--version` probes above are fed back into it, so asking adds no
  // engine probe. It is not free: detectEngine still resolves the AGY executable
  // path, which is one `where`/`which` lookup. Feeding that in too would mean
  // handing a fabricated absolute path to the check whose whole job is to prove
  // the spawn target is a real executable, so it pays the lookup instead.
  const {
    requestedEngine = null,
    env = process.env,
    geminiAvailabilityFn = getGeminiAvailability,
    agyAvailabilityFn = getAgyAvailability,
    detectEngineFn = detectEngine
  } = options;
  const gemini = geminiAvailabilityFn();
  const agy = agyAvailabilityFn();
  const available = gemini.available || agy.available;

  let selected = null;
  try {
    // "auto" rather than null: detectEngine falls back to `process.env` for a
    // null request, which would ignore an injected env that deliberately has no
    // GEMINI_ENGINE and report the ambient machine's routing instead.
    selected = detectEngineFn(requestedEngine || env[ENGINE_ENV] || "auto", {
      binaryAvailableImpl: (binary) => (/agy/i.test(String(binary)) ? agy : gemini)
    }).engine;
  } catch {
    // Every failure here is already reported in full by the setup readiness
    // fields (missing binary, unusable credential, unknown engine name). The
    // label only has to stop claiming an engine that would not run.
    selected = null;
  }

  const label =
    selected === "gemini"
      ? "gemini CLI (per-command)"
      : selected === "agy"
        ? "agy (per-command)"
        : available
          ? "installed, but no engine is ready"
          : "no engine available";
  return { mode: "direct", gemini, agy, available, selected, label };
}
