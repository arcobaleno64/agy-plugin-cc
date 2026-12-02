import fs from "node:fs";
import os from "node:os";
import process from "node:process";
import path from "node:path";

import { createFailureError } from "./failures.mjs";
import { binaryAvailable, resolveBinaryPath } from "./process.mjs";
import { EFFORT_MODEL_MAP, MODEL_ALIASES, VALID_EFFORT_LEVELS } from "./model-map.mjs";
import { hasGeminiCredentials } from "./gemini-auth.mjs";

export const ENGINE_ENV = "GEMINI_ENGINE";
export const AGY_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh"]);

// Two different problems that used to share one message. The security refusal is
// only the right answer when agy IS installed and resolves to something that is
// not an .exe — for the far more common "not installed", it explained a threat
// model to someone who just needed an install command. On Windows the friendly
// message below was unreachable, because path resolution throws first.
const AGY_EXECUTABLE_PATH_REFUSAL =
  "AGY resolved to a path that is not an executable .exe; the plugin refuses to spawn it via the shell to avoid argv injection on Windows. Reinstall AGY so `agy` resolves to agy.exe";

// The way out depends on what else this machine has, because under `auto` there
// is no `--engine gemini` to offer: routing only reached AGY because gemini was
// not usable, so naming it as the fix sends the user to a second failure. Same
// rule as agyFloorRefusal, for the same reason.
function agyExecutablePathRefusal(geminiState = "usable") {
  if (geminiState === "unauthenticated") {
    return `${AGY_EXECUTABLE_PATH_REFUSAL}. Gemini CLI is installed but has no usable credential, so there is nothing to fall back to: run \`gemini\` to authenticate, or set GEMINI_API_KEY.`;
  }
  if (geminiState === "missing") {
    return `${AGY_EXECUTABLE_PATH_REFUSAL}. Gemini CLI is not installed either, so no engine is available.`;
  }
  return `${AGY_EXECUTABLE_PATH_REFUSAL}, or use --engine gemini.`;
}

const AGY_NOT_INSTALLED_ERROR =
  "AGY engine requested but no `agy` binary was found on PATH. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, or use --engine gemini. See `/gemini:setup`.";

// Which of the two resolution failures happened, kept on the error rather than
// re-derived by matching its text. `auto` has to tell them apart: one means AGY
// is absent, the other means it is present and this plugin will not run it.
export const AGY_NOT_EXECUTABLE = "AGY_NOT_EXECUTABLE";
export const AGY_NOT_INSTALLED = "AGY_NOT_INSTALLED";

function agyResolutionError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Model aliases and effort tiers live in model-map.mjs (single source of truth,
// verified against the README table). Re-exported here for existing importers.
export { MODEL_ALIASES, VALID_EFFORT_LEVELS };

export function mapEffortToModel(effort) {
  if (!effort) return null;
  const e = String(effort).trim().toLowerCase();
  return EFFORT_MODEL_MAP.get(e) ?? null;
}

// Model ids ride in argv. Since v0.16.2 the gemini command is normally resolved
// past its `.cmd` shim and spawned with shell:false, so argv is passed literally
// — but resolution can fail (an unrecognized shim, a non-npm install), and the
// fallback is still the shell, where a metacharacter-laden value would be
// reinterpreted by cmd.exe. The prompt is already hardened via stdin; constrain
// the model id to a safe charset so it can never smuggle a shell payload into
// argv on that path. The id must also START with an alphanumeric so a value like
// `--yolo` can never be mistaken for a CLI flag by the gemini binary's own arg
// parser. Every real Gemini model id / alias fits this pattern.
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function normalizeRequestedModel(model) {
  if (model == null) return null;
  const normalized = String(model).trim().toLowerCase();
  if (!normalized) return null;
  const resolved = MODEL_ALIASES.get(normalized) ?? String(model).trim();
  if (!SAFE_MODEL_ID.test(resolved)) {
    throw new Error(
      `Invalid model id "${String(model).trim()}". Model ids may contain only letters, digits, dot, underscore, and hyphen.`
    );
  }
  return resolved;
}

function resolveAgyExecutablePath({ resolveBinaryPathImpl = resolveBinaryPath } = {}) {
  const resolved = resolveBinaryPathImpl("agy", { requireExe: process.platform === "win32" });
  const isAbsolute = typeof resolved === "string" && path.isAbsolute(resolved);
  const isExecutable = process.platform !== "win32" || path.extname(resolved ?? "").toLowerCase() === ".exe";
  if (!isAbsolute || !isExecutable) {
    // Ask again without the .exe requirement, purely to tell the two cases
    // apart: something came back, so AGY is installed and the refusal is about
    // its shape; nothing came back, so it is simply not on PATH and the user
    // needs an install command rather than a threat model.
    const anyPath = resolveBinaryPathImpl("agy", { requireExe: false });
    throw anyPath
      ? agyResolutionError(agyExecutablePathRefusal(), AGY_NOT_EXECUTABLE)
      : agyResolutionError(AGY_NOT_INSTALLED_ERROR, AGY_NOT_INSTALLED);
  }
  return resolved;
}

export function normalizeAgyRequestedModel(model) {
  if (model == null) return null;
  const requested = String(model).trim();
  const normalized = requested.toLowerCase();
  if (!normalized) return null;
  if (MODEL_ALIASES.has(normalized)) {
    throw new Error(
      `AGY does not accept the Gemini model alias "${requested}". Run \`agy models\` and pass an exact AGY model ID, or select --engine gemini.`
    );
  }
  const resolved = requested;
  if (!SAFE_MODEL_ID.test(resolved)) {
    throw new Error(
      `Invalid model id "${requested}". Model ids may contain only letters, digits, dot, underscore, and hyphen.`
    );
  }
  return resolved;
}

export function normalizeAgyEffort(effort) {
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return null;
  if (!AGY_EFFORT_LEVELS.has(normalized)) {
    throw new Error(`AGY supports --effort values: ${[...AGY_EFFORT_LEVELS].join(", ")}. Use --engine gemini for other effort tiers.`);
  }
  return normalized;
}

// A prerelease build (1.1.10-rc.1) never counts as the released feature.
function agyVersionAtLeast(version, minMinor, minPatch) {
  const match = String(version ?? "").trim().match(/(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/);
  if (!match || match[4]) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return major > 1 || (major === 1 && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

// THE AGY FLOOR
// -------------
// This used to be seven capability gates, one per AGY release that changed what
// the plugin could ask for: stdin prompts (1.1.2), the JSON envelope (1.1.8),
// slash-command opt-out (1.1.9), model selection and --add-dir (1.1.10),
// read-only slash commands (1.1.11), stream-json (1.1.12). Each carried a
// fallback for the versions below it.
//
// They are gone, and the reason is not tidiness. Those fallbacks ran only for
// users this project cannot see, and they were the only code the maintainer
// could not exercise locally: the Windows AGY stand-in reports Node's version,
// so six of the suite's eight skipped tests were exactly the old-version paths.
// Least-run code, least-tested code, same code.
//
// One of them was worse than untested. AGY 1.1.5 through 1.1.9 accept --model
// and then ignore it in headless runs, so below that gate the plugin quietly
// ran a model the user did not choose. A declared floor turns that into a
// refusal that names the fix.
//
// 1.1.12 is the highest floor that removes anything and the lowest that removes
// everything: every gate sat at or below it, and no post-1.1.12 behaviour the
// plugin depends on is version-branched (AGY 1.1.20's exit-code change is
// absorbed by failedExit in gemini.mjs, without asking the version).
export const AGY_MINIMUM_VERSION = "1.1.12";
const AGY_MINIMUM_MINOR = 1;
const AGY_MINIMUM_PATCH = 12;

// Three states, not a boolean, because "too old" and "cannot tell" call for
// opposite answers. agyVersionAtLeast returns false for both, which is why the
// floor cannot be expressed with it alone: an unreadable version string would
// be refused exactly like a real 1.1.0.
//
// A version that cannot be parsed does NOT block the run. The alternative makes
// an upstream cosmetic change to `agy --version` an outage for every user at
// once, and the plugin has no way to tell that apart from a genuinely odd
// build. The floor is enforced against versions that are readable and too old,
// never against silence.
// The version has to be the version, not the first pair of numbers on the line.
// An unanchored match reads `antigravity (node 18.2.1)` as AGY 18.2.1 and
// certifies it, and reads `agy 2 (build 1.1)` as 1.1 and refuses a build newer
// than the floor. Anchoring costs nothing on the real output — AGY 1.1.25 prints
// a bare `1.1.25`, and the test stand-in prints `agy 1.1.24` — and turns both
// misreadings into "unreadable", which is the direction that fails open. The
// whole match is handed to agyVersionAtLeast rather than its digits, so a
// prerelease suffix still disqualifies the build.
const AGY_VERSION_AT_START = /^(?:agy|antigravity)?[ \t]*(?:version[ \t]*)?v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/i;

export function agyMeetsFloor(version) {
  const found = AGY_VERSION_AT_START.exec(String(version ?? "").trim());
  if (!found) return "unreadable";
  // A two-segment version is a version, not an unreadable string: "1.1" is
  // decidably below 1.1.12 and must be refused rather than waved through as
  // "could not tell". Padded to X.Y.0, the lowest patch it could mean and
  // therefore the safe reading.
  const candidate = found[1];
  const normalized = /^\d+\.\d+$/.test(candidate) ? candidate + ".0" : candidate;
  return agyVersionAtLeast(normalized, AGY_MINIMUM_MINOR, AGY_MINIMUM_PATCH) ? "ok" : "too-old";
}

// `--engine gemini` is only a way out when gemini can actually run. Under `auto`
// this refusal is reached precisely because gemini had no usable credential, so
// offering it there sends the user to a second failure. Reported by adversarial
// review: the refusal was hiding the other half of the problem.
export function agyFloorRefusal(version, { geminiUsable = true } = {}) {
  return (
    `AGY ${String(version ?? "").trim() || "(unknown)"} is older than this plugin supports. ` +
    `agy-plugin-cc requires AGY ${AGY_MINIMUM_VERSION} or newer: below it, --model and --effort are ` +
    "accepted and then ignored in headless runs, slash commands in a prompt are executed rather than " +
    "read, and there is no JSON envelope to take the response from. Run `agy update`" +
    (geminiUsable
      ? ", or use `--engine gemini`."
      : ". Gemini CLI is not a way out here: it has no usable credential either, which is why routing " +
        "reached AGY at all. Run `gemini` to authenticate it, or set GEMINI_API_KEY. See `/gemini:setup`.")
  );
}

export const AGY_VERSION_UNVERIFIED_NOTICE =
  `Could not read the AGY version, so it was not checked. This plugin needs AGY ${AGY_MINIMUM_VERSION} or newer; ` +
  "if something behaves oddly, run `agy update` first.";

const agySettingsSupportCache = new Map();
const MAX_AGY_SETTINGS_CACHE_ENTRIES = 32;

export function resetAgyCapabilityCacheForTesting() {
  agySettingsSupportCache.clear();
}

/**
 * Probe whether the AGY binary advertises `--settings` in `--help`.
 * Distinguishes `"supported"`, `"unsupported"` (exited 0 without `--settings`),
 * and `"probe-failed"` (failed or timed out before `--help` could complete),
 * skipping caching for `"probe-failed"` or when stat fingerprinting fails.
 */
export function probeAgySettingsSupport(binary, version, binaryAvailableFn = binaryAvailable, { useCache = true } = {}) {
  let statSuffix = null;
  try {
    const stat = fs.statSync(binary);
    statSuffix = `\0${stat.mtimeMs}\0${stat.size}`;
  } catch {
    statSuffix = null;
  }
  const canCache = Boolean(useCache && statSuffix !== null);
  const cacheKey = canCache ? `${binary}\0${version ?? ""}${statSuffix}` : null;
  if (canCache && agySettingsSupportCache.has(cacheKey)) {
    const supported = agySettingsSupportCache.get(cacheKey);
    return { supported, status: supported ? "supported" : "unsupported" };
  }
  // Evict stale entries for this binary on any new-fingerprint probe, even if it
  // later fails, so reverting to an earlier (mtimeMs, size) cannot reuse stale state.
  if (canCache) {
    const binaryPrefix = `${binary}\0`;
    for (const existingKey of agySettingsSupportCache.keys()) {
      if (existingKey.startsWith(binaryPrefix)) {
        agySettingsSupportCache.delete(existingKey);
      }
    }
  }
  const probe = binaryAvailableFn(binary, ["--help"], { timeout: 5_000, cwd: os.tmpdir() });
  if (!probe?.available) {
    return { supported: false, status: "probe-failed" };
  }
  const supported = /^\s*--settings(?=$|[\s=,<[])/m.test(String(probe.detail ?? ""));
  if (canCache) {
    agySettingsSupportCache.set(cacheKey, supported);
    if (agySettingsSupportCache.size > MAX_AGY_SETTINGS_CACHE_ENTRIES) {
      const oldestKey = agySettingsSupportCache.keys().next().value;
      agySettingsSupportCache.delete(oldestKey);
    }
  }
  return { supported, status: supported ? "supported" : "unsupported" };
}

/**
 * Boolean helper wrapper around `probeAgySettingsSupport`.
 */
export function checkAgySupportsSettings(binary, version, binaryAvailableFn = binaryAvailable, { useCache = true } = {}) {
  return probeAgySettingsSupport(binary, version, binaryAvailableFn, { useCache }).supported;
}

export function detectEngine(requestedEngine = null, options = {}) {
  const {
    hasGeminiCredentialsImpl: hasGeminiCredentialsFn = hasGeminiCredentials,
    binaryAvailableImpl: binaryAvailableFn = binaryAvailable
  } = options;
  const envEngine = process.env[ENGINE_ENV];
  const target = requestedEngine ?? envEngine ?? "auto";
  const normalized = String(target).trim().toLowerCase();

  if (normalized !== "auto" && normalized !== "gemini" && normalized !== "agy") {
    throw new Error(`Unknown engine "${target}". Valid values: auto, gemini, agy.`);
  }

  if (normalized === "agy") {
    const binary = resolveAgyExecutablePath(options);
    const status = binaryAvailableFn(binary, ["--version"]);
    // Reached when agy resolves but cannot answer --version: present on PATH,
    // not runnable. Distinct again from "not installed", which never gets here.
    if (!status.available) {
      throw new Error(
        `AGY was found at ${binary} but could not run: ${status.detail ?? "no output"}. Reinstall AGY, or use --engine gemini.`
      );
    }
    const version = status.detail ?? "unknown";
    const floor = agyMeetsFloor(version);
    if (floor === "too-old") throw new Error(agyFloorRefusal(version));
    const settingsProbe = probeAgySettingsSupport(binary, version, binaryAvailableFn, {
      useCache: binaryAvailableFn === binaryAvailable
    });
    // "unreadable" runs anyway; the caller surfaces the notice once so the user
    // knows the check did not happen rather than believing it passed.
    return {
      engine: "agy",
      binary,
      version,
      versionUnverified: floor === "unreadable",
      supportsSettings: settingsProbe.supported,
      settingsSupportStatus: settingsProbe.status
    };
  }

  if (normalized === "gemini") {
    const status = binaryAvailableFn("gemini", ["--version"]);
    if (!status.available) throw new Error("Gemini engine requested but gemini binary is not available.");
    return { engine: "gemini", binary: "gemini", version: status.detail ?? "unknown" };
  }

  // auto: prefer gemini when it is installed AND has a usable credential — the
  // same "ready" notion `/gemini:setup` reports. An installed-but-unauthenticated
  // gemini answers `--version` and then rejects every request, so selecting it on
  // binary presence alone sent users to a guaranteed auth failure while a working
  // AGY sat beside it (common since consumer access ended 2026-06-18).
  //
  // AGY is not a lower tier. Since plugin v0.11.0 it carries the same structured
  // JSON contract, so gemini's remaining edge is only its model aliases and
  // effort-to-model mapping, neither of which applies to an unqualified `auto`.
  const geminiStatus = binaryAvailableFn("gemini", ["--version"]);
  const geminiUsable = geminiStatus.available && hasGeminiCredentialsFn();
  if (geminiUsable) {
    return { engine: "gemini", binary: "gemini", version: geminiStatus.detail ?? "unknown" };
  }

  let agyBinary = null;
  // A bare `catch` here reported an AGY the plugin had *refused* as an AGY that
  // did not exist: on Windows an npm-installed `agy.cmd` resolves fine, is
  // rejected on purpose (CVE-2024-27980), and the user was then told no AGY
  // binary was found — sent to reinstall something already installed. Absence is
  // the only failure `auto` may swallow, because for that one the message below
  // is already the right answer.
  let agyRefused = false;
  try {
    agyBinary = resolveAgyExecutablePath(options);
  } catch (error) {
    agyBinary = null;
    agyRefused = error?.code === AGY_NOT_EXECUTABLE;
  }
  const agyStatus = agyBinary ? binaryAvailableFn(agyBinary, ["--version"]) : { available: false };
  if (agyStatus.available) {
    // The floor applies to the engine that will run, not to the way it was
    // chosen. Reaching here means gemini has no usable credential, so an AGY
    // below the floor is not a fallback — it is the only thing left, and running
    // it would silently ignore --model and read slash commands out of the prompt.
    const agyVersion = agyStatus.detail ?? "unknown";
    const agyFloor = agyMeetsFloor(agyVersion);
    if (agyFloor === "too-old") throw new Error(agyFloorRefusal(agyVersion, { geminiUsable: false }));
    const settingsProbe = probeAgySettingsSupport(agyBinary, agyVersion, binaryAvailableFn, {
      useCache: binaryAvailableFn === binaryAvailable
    });
    return {
      engine: "agy",
      binary: agyBinary,
      version: agyVersion,
      versionUnverified: agyFloor === "unreadable",
      supportsSettings: settingsProbe.supported,
      settingsSupportStatus: settingsProbe.status
    };
  }

  // Nothing usable. Distinguish "no engine installed" from "gemini installed but
  // unauthenticated", because the fix differs and the second case used to be
  // reported as a confusing downstream API error.
  if (agyRefused) {
    throw new Error(agyExecutablePathRefusal(geminiStatus.available ? "unauthenticated" : "missing"));
  }
  if (geminiStatus.available) {
    throw new Error(
      "Gemini CLI is installed but has no usable credential, and no AGY binary was found. Run `gemini` to authenticate, set GEMINI_API_KEY, or install AGY. See `/gemini:setup`."
    );
  }
  throw new Error("No Gemini or AGY engine found. Install either supported engine and retry.");
}

// AGY parses this with Go's duration syntax (its own default prints as `5m0s`),
// so seconds are accepted and are the only unit fine-grained enough to express
// the flush grace window. Rounding up to whole minutes silently defeated it: the
// 105,000 ms window `runGeminiTurn` computes became `2m`, exactly the 120,000 ms
// hard kill it was supposed to land 15 seconds ahead of. AGY was therefore
// SIGKILLed rather than self-terminating, which is why a timed-out structured
// run has empty stdout and no envelope to read.
//
// Verified against AGY 1.1.11 (2026-08-11): `--print-timeout 105s` is accepted.
export function formatAgyTimeout(timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return null;
  return `${Math.max(1, Math.round(timeoutMs / 1000))}s`;
}

export function buildCliArgs(engine, options = {}) {
  const { prompt = "", model, effort, write = false, resumeLast = false, resumeThreadId = null, outputJson = false, timeoutMs, agyVersion = null, workspaceDir = null, settingsFile = null, jsonSchemaFile = null } = options;

  if (engine === "agy") {
    // The prompt is always piped on stdin, so there is no positional form left to
    // build: AGY auto-enters print mode when it reads one, and adding --print
    // would consume the following flag as its own prompt argument. The positional
    // branch this used to carry — with its NUL-byte and 24,000-character argv
    // guards — existed for AGY below 1.1.2, which the declared floor rules out.
    // Every production caller already passed useStdin: true, so the guards ran
    // for nobody and only the tests could reach them.
    //
    // The prompt is untrusted text, so opt out of AGY's print-mode slash-command
    // and skill expansion.
    const args = ["--disable-slash-commands"];
    const agyModel = normalizeAgyRequestedModel(model);
    const agyEffort = normalizeAgyEffort(effort);
    // AGY 1.3.4+ accepts base model names (e.g. `gemini-4-neon`) paired with
    // `--effort`, and since 1.1.8 any incompatible `(model, effort)` pair fails
    // immediately at 0 turns with an `invalid model selection` ERROR envelope
    // that `classifyCliFailure` maps to `model-unavailable` (preserving AGY's
    // own diagnostic in `detail`). Forward both flags when given.
    if (agyModel) args.push("--model", agyModel);
    if (agyEffort) args.push("--effort", agyEffort);
    if (outputJson) {
      // stream-json is a superset of what json returns: the same terminal
      // envelope arrives as the final event, preceded by the progress that
      // makes a cut-off run legible. See supportsAgyStreamJson for the gate.
      args.push("--output-format", "stream-json");
    }
    // No --dangerously-skip-permissions. AGY's headless print mode auto-approves
    // file edits and shell commands with or without it — measured on 1.1.10,
    // 2026-08-05: identical writes with the flag, without it, and with
    // --sandbox added. The flag granted nothing here while being the single
    // clearest "circumvents the permission model" signal in the codebase.
    //
    // --sandbox is deliberately not used either: it restricts what a terminal
    // command may reach (network, .git), not where anything may write. A run
    // with --sandbox wrote outside the workspace through both the edit tool and
    // a shell command. See docs/THREAT-MODEL.md 7.2.
    //
    // --mode plan is not used either, and could not be while --disable-slash-commands
    // is: AGY turns plan mode off whenever slash-command expansion is off, and says
    // so on stderr — "warning: --mode plan has no effect while slash command
    // expansion is disabled" (measured on 1.1.13, 2026-08-17; readable only from
    // 1.1.12, which stopped swallowing startup diagnostics into the log file).
    // Dropping the opt-out to gain it would buy no boundary anyway: plan mode
    // refuses the edit tool and lets a shell command write the same file, exit 0.
    // Both branches below do the same job: tell AGY where "here" is. Without
    // either, a turn reports its cwd as ~/.gemini/antigravity-cli/scratch and
    // every relative path — read or write — lands there instead of in the
    // repository (measured 2026-07-09 and again 2026-08-05).
    //
    // Neither is a permission control, and the difference between them is not
    // read-versus-write. AGY has no read-only mode: with the workspace oriented,
    // the model can edit it, and with the workspace *un*oriented it can still
    // read and write anything by absolute path — measured 2026-08-05, where a
    // run with no workspace flag at all wrote to an absolute path outside its
    // scratch dir. What the unoriented shape actually withheld was the model's
    // knowledge of where the repository is, which stops nothing that a prompt
    // injection carrying an absolute path would do. See docs/THREAT-MODEL.md 7.2.
    if (resumeLast) {
      // A resumed conversation already carries its original workspace, which is
      // exactly why the id has to be pinned. `--continue` means "the most recent
      // conversation" in AGY's own store — not the one the caller checked. The
      // caller resolves a thread from *this* session's tracked jobs and then had
      // no way to say which one it meant, so a bare `agy` run in another terminal,
      // or a task in another project, became the thing that got continued — and
      // it brought its own workspace with it, so `--write` landed in that repo.
      //
      // `--conversation <id>` resumes an existing id (agy --help; only a *fresh*
      // uuid fails, see agy-transcript.mjs TODO-1). Without an id there is nothing
      // to pin and the unsafe shape is the only one left, so refuse instead: the
      // caller asked to continue a specific thread, not whatever ran last.
      if (!resumeThreadId) {
        throw new Error("Cannot resume an AGY conversation without its id. `--continue` resumes AGY's most recent conversation, which may belong to another session or project.");
      }
      args.push("--conversation", resumeThreadId);
    } else if (write) {
      args.push("--new-project");
    } else if (workspaceDir) {
      // Read-only turns were left unoriented until v0.16.4, which cost them the
      // ability to investigate anything: `/gemini:rescue` without --write is
      // documented for exactly that, and on AGY it was reading a scratch dir.
      args.push("--add-dir", workspaceDir);
    }
    if (settingsFile != null) {
      if (typeof settingsFile !== "string" || !settingsFile || settingsFile.includes("\u0000") || !path.isAbsolute(settingsFile)) {
        throw new Error("settingsFile must be a non-empty absolute path without NUL bytes.");
      }
      args.push("--settings", settingsFile);
    }
    if (jsonSchemaFile != null) {
      if (typeof jsonSchemaFile !== "string" || !jsonSchemaFile || jsonSchemaFile.includes("\u0000") || !path.isAbsolute(jsonSchemaFile)) {
        throw new Error("jsonSchemaFile must be a non-empty absolute path without NUL bytes.");
      }
      args.push("--json-schema", jsonSchemaFile);
    }
    const timeout = formatAgyTimeout(timeoutMs);
    if (timeout) args.push("--print-timeout", timeout);
    return args;
  }

  // gemini — the prompt is piped on stdin too, so no -p is built here either.
  const args = [];
  if (model) args.push("-m", model);
  // --yolo IS a real gate here, unlike AGY's --dangerously-skip-permissions —
  // measured on gemini CLI 0.53.1, 2026-08-05. Without it a headless run is not
  // offered write_file, edit, or run_shell_command at all, and says so; with it,
  // the same prompt edits files inside and outside the workspace and runs shell
  // commands. See docs/THREAT-MODEL.md 7.2.
  //
  // No --approval-mode plan on the read-only path. It works headless over stdin
  // (measured; the earlier "requires TTY" note was wrong), but it is a *weaker*
  // read-only shape than passing nothing: plan mode re-declares write_file and
  // edit to the model with an amended description and redirects their target
  // into the plans directory, and it injects a planning-workflow system prompt
  // that tells a non-interactive run to write a design document. Passing no
  // approval flag leaves the write tools undeclared, which is the stronger
  // guarantee and the one this plugin wants.
  if (write) {
    args.push("--yolo");
  }
  // gemini's `--resume` takes "latest" or an index number, never a session id
  // (`gemini --help`, re-checked on 0.56.0), so the AGY pinning above has no
  // equivalent here and this really does resume whatever gemini saw last.
  // `--session-id` starts a new session rather than reopening one, so it is not a
  // substitute, and an index is a position rather than an identity: it shifts as
  // sessions are created, so `--list-sessions` could name today's index for a
  // thread and not tomorrow's. Nothing available pins a conversation.
  //
  // What that costs depends entirely on whether the turn can write. Read-only, a
  // resume that lands on the wrong conversation costs an answer about the wrong
  // project — the caller compares the returned session id against the thread it
  // resolved and says so afterwards (resolveResumeMismatch in gemini.mjs), and a
  // wrong answer the user is told about is recoverable. Write-capable, the same
  // miss is not: a resumed conversation carries its own workspace, so the edits
  // land in whatever directory that conversation belongs to, and being told after
  // the fact does not bring them back. `--yolo` is already on the argv above.
  //
  // So the unpinnable shape is refused exactly where being wrong writes. This is
  // the same refusal AGY makes forty lines up, narrowed: AGY declines any
  // unpinned resume because it can always pin one, and gemini can never pin one,
  // so declining every resume here would remove the feature instead of securing
  // it.
  if (resumeLast) {
    if (write) {
      throw new Error(
        "Refusing to resume a write-capable gemini turn: `--resume` accepts only \"latest\" or an index number, neither of which identifies a conversation, so this would continue whatever gemini ran last — possibly another project's, which carries its own workspace and would receive the edits. Start a fresh task with `--fresh`, resume without `--write`, or use `--engine agy`, which pins the conversation by id."
      );
    }
    args.push("--resume", "latest");
  }
  if (outputJson) args.push("--output-format", "json");
  return args;
}
