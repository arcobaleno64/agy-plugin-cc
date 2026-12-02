import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildEnv,
  pathWithoutRealEngines,
  buildFailingAgyEnv,
  buildEnvUnavailable,
  installCapturingAgyExecutable,
  installFakeAgy,
  installFakeGemini,
  installFailingAgyExecutable,
  installUnavailableAgy,
  installUnavailableEngines,
  installUnavailableGemini,
  readFakeState,
  removeGeminiCredentials,
  writeExpiredGeminiCredentials,
  writeGeminiSettings
} from "./fake-gemini-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { DELEGATED_OUTPUT_MARKER } from "../plugins/gemini/scripts/lib/render.mjs";
import {
  listJobs,
  readJobFile,
  resolveJobFile,
  resolveStateFile,
  writeJobFile
} from "../plugins/gemini/scripts/lib/state.mjs";
import {
  buildReviewPrompt,
  dispatchAdversarialReview,
  dispatchBackgroundTask,
  REVIEW_SCHEMA
} from "../plugins/gemini/scripts/gemini-companion.mjs";
import { runGeminiTurn } from "../plugins/gemini/scripts/lib/gemini.mjs";
import { classifyCliFailure } from "../plugins/gemini/scripts/lib/failures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "gemini", "scripts", "gemini-companion.mjs");

// Both stand-ins report a version at or above the floor, so both runs take the
// structured path and fail on the absence of an envelope rather than on a
// version. Before the floor the POSIX shim reported 1.1.2 and this constant had
// to branch; that branch only ever ran in CI, which is why the floor broke it
// invisibly on the maintainer's platform. See installFailingAgyExecutable.
const EXPECTED_FAILING_AGY_CATEGORY = "invalid-json";
const STOP_GATE_HOOK = path.join(ROOT, "plugins", "gemini", "scripts", "stop-review-gate-hook.mjs");

function setupRepo(scenario = "task") {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeGemini(binDir, scenario);
  initGitRepo(repo);
  return { repo, binDir };
}

function commit(repo, file, contents) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, "utf8");
  run("git", ["add", file], { cwd: repo });
  run("git", ["commit", "-m", `add ${file}`], { cwd: repo });
}

// Seeds through the legacy state.json shape on purpose: listJobs migrates such
// an index into per-job files on first read, so this doubles as coverage that
// jobs recorded by an older release survive the upgrade.
function seedState(workspace, jobs, config = {}) {
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, `${JSON.stringify({ version: 1, config, jobs }, null, 2)}\n`, "utf8");
  return stateFile;
}

// The recorded jobs, newest first. The store is the jobs/ directory; state.json
// carries configuration only.
function storedJobs(workspace) {
  return listJobs(workspace);
}

// The host Claude session exports GEMINI_COMPANION_SESSION_ID, which would make
// the session filter hide seeded jobs that carry no sessionId. Strip it so the
// companion treats the seeded state as session-agnostic.
function envWithoutSession(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.GEMINI_COMPANION_SESSION_ID;
  return env;
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

test("setup reports ready when fake gemini is installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task");

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.gemini.available, true);
  assert.equal(payload.geminiAuth.loggedIn, true);
});

test("setup is not ready when gemini is installed but unauthenticated", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task");
  removeGeminiCredentials(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // Core P0-3 contract: an unauthenticated gemini is never "ready". (readyState
  // may be "partial" when a real AGY engine happens to be on PATH, so it is
  // asserted deterministically in the AGY-available test instead.)
  assert.equal(payload.ready, false);
  assert.equal(payload.gemini.available, true);
  assert.equal(payload.geminiAuth.loggedIn, false);
  assert.ok(payload.nextSteps.some((step) => /authenticate/i.test(step)));
});

test("setup is not ready when the gemini OAuth token is expired", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task");
  writeExpiredGeminiCredentials(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.geminiAuth.loggedIn, false);
  assert.match(payload.geminiAuth.detail, /expired/i);
});

test("setup reports a partial supported AGY engine when gemini is unavailable but agy is present", () => {
  const binDir = makeTempDir();
  installUnavailableGemini(binDir);
  installFakeAgy(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnvUnavailable(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.gemini.available, false);
  assert.equal(payload.agy.available, true);
  assert.equal(payload.ready, false);
  assert.equal(payload.readyState, "partial");
  assert.equal(payload.agyAvailable, true);
  assert.equal(payload.agyFallbackAvailable, true);
  assert.equal(payload.agyAuth.loggedIn, false);
  assert.equal(payload.agyAuth.state, "unknown");
  assert.equal(payload.agyAuth.verifiable, false);
  assert.match(payload.agyAuth.detail, /cannot be verified non-interactively/i);
  assert.doesNotMatch(payload.agyAuth.detail, /shared Google OAuth|Run `gemini`/i);
  assert.ok(payload.nextSteps.some((step) => /--engine agy/.test(step)));
});

test("setup reports not ready when neither gemini nor agy is available", () => {
  const binDir = makeTempDir();
  installUnavailableEngines(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnvUnavailable(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.gemini.available, false);
  assert.equal(payload.agy.available, false);
});

test("setup warns personal-plan users about the 2026-06-18 gemini CLI EOL", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task"); // valid creds + gemini home
  writeGeminiSettings(binDir, "oauth-personal");

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.geminiPlanTier.tier, "personal");
  const eol = payload.nextSteps.find((step) => /2026-06-18/.test(step));
  assert.ok(eol, "expected a 2026-06-18 EOL heads-up");
  // The date is in the past, so the warning describes a state the user is already
  // in. It read "free CLI access ends 2026-06-18" for two months afterwards,
  // telling personal-plan users a deadline was still ahead of them — matching the
  // date alone did not notice, so pin the tense.
  assert.match(eol, /ended 2026-06-18/, "the EOL is past; the warning must not promise a future deadline");
  assert.doesNotMatch(eol, /ends 2026-06-18/);
  // Same sentence carried a second stale claim: that AGY responses come from the
  // on-disk transcript. That has been the fallback for older AGY only since 1.1.8,
  // where the native JSON envelope is the source of truth.
  assert.match(eol, /native JSON envelope/, "the AGY route must not be described as transcript-only");
});

test("setup does not show the EOL warning for a non-personal (enterprise) plan", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task");
  writeGeminiSettings(binDir, "oauth-enterprise");

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.geminiPlanTier.tier, "other");
  assert.ok(!payload.nextSteps.some((step) => /2026-06-18/.test(step)), "enterprise plans must not get the EOL warning");
});

// Setup readiness must reflect the engine the user actually selected. With an
// explicit `--engine agy` the report must not inherit Gemini's ready state when
// AGY itself is unavailable; otherwise the next `--engine agy` command fails
// after setup said "ready".
test("setup --engine agy is not ready when agy is unavailable even if gemini is authenticated", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task"); // gemini installed + authenticated
  installUnavailableAgy(binDir); // shadow any real agy as unavailable

  const result = run("node", [SCRIPT, "setup", "--json", "--engine", "agy"], {
    cwd: makeTempDir(),
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.requestedEngine, "agy");
  assert.equal(payload.agy.available, false);
  assert.equal(payload.ready, false);
  assert.ok(payload.nextSteps.some((step) => /agy/i.test(step)));
});

// Even when the AGY binary IS present, `--engine agy` must not report full
// readiness: AGY's auth cannot be verified non-interactively, so the verdict is
// "partial" (binary present, auth unknown) and `ready` stays false.
test("setup --engine agy is partial, never fully ready, when agy is present but unverifiable", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task"); // gemini installed + authenticated
  installFakeAgy(binDir); // agy binary answers --version

  const result = run("node", [SCRIPT, "setup", "--json", "--engine", "agy"], {
    cwd: makeTempDir(),
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.requestedEngine, "agy");
  assert.equal(payload.agy.available, true);
  assert.equal(payload.ready, false);
  assert.equal(payload.readyState, "partial");
  assert.equal(payload.agyAvailable, true);
  assert.equal(payload.agyAuth.state, "unknown");
  assert.equal(payload.agyAuth.verifiable, false);
  assert.ok(payload.nextSteps.some((step) => /cannot be verified|authentication/i.test(step)));
});

// The human-readable (non-JSON) setup label must not claim "Gemini CLI not
// ready" for an `--engine agy` partial: there, partial means AGY auth is
// unverifiable, not that Gemini is missing.
test("non-JSON setup --engine agy does not claim Gemini is not ready when it is", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task"); // gemini installed + authenticated
  installFakeAgy(binDir); // agy binary present

  const result = run("node", [SCRIPT, "setup", "--engine", "agy"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Gemini CLI not ready/);
  assert.match(result.stdout, /AGY selected|auth not verifiable/i);
});

// The default-engine partial (Gemini genuinely unavailable, AGY present) must
// render AGY as an available supported engine.
test("non-JSON setup renders AGY as available when gemini is unavailable", () => {
  const binDir = makeTempDir();
  installUnavailableGemini(binDir);
  installFakeAgy(binDir);

  const result = run("node", [SCRIPT, "setup"], { cwd: makeTempDir(), env: buildEnvUnavailable(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /AGY available — Gemini CLI not ready/);
});

// Setup readiness must use the same engine allow-set as the runtime resolver
// (detectEngine accepts only auto/gemini/agy). An unknown engine value must
// fail the preflight instead of inheriting Gemini readiness — otherwise the
// next command resolves the same value and throws.
test("setup reports not ready for an unrecognized engine value", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task"); // gemini installed + authenticated

  const result = run("node", [SCRIPT, "setup", "--json", "--engine", "bogus"], { cwd: makeTempDir(), env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.requestedEngine, "bogus");
  assert.equal(payload.ready, false);
  assert.equal(payload.readyState, "not-ready");
  assert.ok(payload.nextSteps.some((step) => /not recognized|auto.*gemini.*agy/i.test(step)));
});

test("setup toggles the stop-time review gate and persists the choice", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "task");
  const workspace = makeTempDir();

  const enabled = run("node", [SCRIPT, "setup", "--json", "--enable-review-gate"], {
    cwd: workspace,
    env: buildEnv(binDir)
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  const enabledPayload = JSON.parse(enabled.stdout);
  assert.equal(enabledPayload.reviewGateEnabled, true);
  assert.ok(enabledPayload.actionsTaken.some((entry) => /enabled/i.test(entry)));

  const persisted = run("node", [SCRIPT, "setup", "--json"], { cwd: workspace, env: buildEnv(binDir) });
  assert.equal(JSON.parse(persisted.stdout).reviewGateEnabled, true);

  const disabled = run("node", [SCRIPT, "setup", "--json", "--disable-review-gate"], {
    cwd: workspace,
    env: buildEnv(binDir)
  });
  assert.equal(JSON.parse(disabled.stdout).reviewGateEnabled, false);
});

// ---------------------------------------------------------------------------
// review / adversarial-review
// ---------------------------------------------------------------------------

test("review renders a clean working-tree verdict from structured JSON", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Review/);
  assert.match(result.stdout, /Target: working tree/);
  assert.match(result.stdout, /Verdict: approve/);
  assert.match(result.stdout, /No material findings\./);
});

// The top-severity defect this pins: a review that saw 8% of a change reported
// `approve` and `No material findings`, which is worse than no review — a reader
// concludes the code was checked. `approve` is what carries that belief, in the
// rendered output, in `--json`, and at the stop-review gate, so a partial review
// must not be recorded as one. The schema's enum has only `approve` and
// `needs-attention`, so the conservative value stands in and the model's own
// verdict is kept alongside it rather than discarded.
test("a review whose input was truncated is not recorded as approve", () => {
  const { repo, binDir } = setupRepo("review-clean");
  fs.mkdirSync(path.join(repo, "data"), { recursive: true });
  commit(repo, "data/questions.json", "[\n]\n");
  commit(repo, "src/quiz.js", "export const score = () => 0;\n");

  const rows = Array.from(
    { length: 8000 },
    (_, index) => `  { "id": ${index}, "rationale": "${"x".repeat(80)}" }`
  );
  fs.writeFileSync(path.join(repo, "data", "questions.json"), `[\n${rows.join(",\n")}\n]\n`);
  fs.writeFileSync(path.join(repo, "src", "quiz.js"), "export const score = () => 1;\n");

  const result = run("node", [SCRIPT, "review", "--scope", "working-tree", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.truncation.truncated, true);
  assert.equal(payload.truncation.truncatedFiles.includes("data/questions.json"), true);
  assert.equal(payload.truncation.modelVerdict, "approve", "the engine's own verdict must be preserved");
  assert.equal(payload.result.verdict, "needs-attention", "a partial review was recorded as approve");

  const rendered = run("node", [SCRIPT, "review", "--scope", "working-tree"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.match(rendered.stdout, /Review input was truncated/);
  assert.match(rendered.stdout, /data\/questions\.json/);
});

test("review honors --base over the dirty-tree auto default", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  run("git", ["checkout", "-b", "feature"], { cwd: repo });
  commit(repo, "src/feature.js", "export const f = 1;\n");
  // Dirty the working tree so the auto scope would resolve to working-tree.
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--base", "main"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  // The fix must route --base through to the diff target; the original bug
  // re-resolved with empty options and reported "working tree diff" instead.
  assert.match(result.stdout, /Target: branch diff against main/);
  assert.doesNotMatch(result.stdout, /Target: working tree/);
});

test("review honors --scope working-tree even when the tree is clean", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  // Clean tree: the auto scope would resolve to a branch diff, not working-tree.

  const result = run("node", [SCRIPT, "review", "--scope", "working-tree"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Target: working tree diff/);
});

test("review surfaces 'nothing to review' on an empty working tree without invoking Gemini", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  // Clean tree + explicit working-tree scope: there is no diff to review.

  const result = run("node", [SCRIPT, "review", "--scope", "working-tree"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing to review/i);
  // The vacuous-approve bug: Gemini must NOT be asked to review an empty diff.
  assert.ok(
    !fs.existsSync(path.join(binDir, "fake-gemini-state.json")),
    "Gemini must not be invoked when there is nothing to review"
  );
});

test("empty-diff review --json marks empty:true with a null result so the gate does not block", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--scope", "working-tree", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.empty, true);
  assert.equal(payload.result, null);
  // result.verdict is undefined (not "needs-attention"), so stop-review-gate proceeds.
  assert.notEqual(payload.result?.verdict, "needs-attention");
});

test("review honors --scope branch even when the tree is dirty", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  // Dirty the tree: the auto scope would resolve to working-tree, not branch.
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--scope", "branch"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Target: branch diff against main/);
  assert.doesNotMatch(result.stdout, /Target: working tree/);
});

test("standard review ignores trailing focus text", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "please", "focus", "on", "auth"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  const state = readFakeState(binDir);
  assert.doesNotMatch(state.lastInvocation.prompt, /please focus on auth/);
});

test("adversarial review keeps focus text out of flag parsing and forwards it", () => {
  const { repo, binDir } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = items[0];\n");
  // Diverge from main so --base main resolves to a non-empty branch diff (an
  // empty diff would now short-circuit as "nothing to review" before the model).
  run("git", ["checkout", "-b", "feature"], { cwd: repo });
  commit(repo, "src/app.js", "export const value = items[0].id;\n");

  const result = run(
    "node",
    [SCRIPT, "adversarial-review", "--base", "main", "challenge", "the", "retry", "design"],
    { cwd: repo, env: buildEnv(binDir) }
  );

  assert.equal(result.status, 0, result.stderr);
  // --base must be parsed as a flag and the trailing words must become focus text.
  assert.match(result.stdout, /Target: branch diff against main/);
  const state = readFakeState(binDir);
  assert.match(state.lastInvocation.prompt, /challenge the retry design/);
});

test("review forwards the default gemini model and JSON output flags", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);

  const state = readFakeState(binDir);
  assert.ok(state.lastInvocation.args.includes("gemini-2.5-flash"));
  assert.ok(state.lastInvocation.args.includes("--output-format"));
});

test("review maps effort to a Gemini model when no model is given", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--effort", "high"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readFakeState(binDir).lastInvocation.args.includes("gemini-3.1-pro-preview"));
});

test("review degrades gracefully to the GA model when the requested model is not found", () => {
  const { repo, binDir } = setupRepo("review-model-404");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  // gemini-3.5-flash is not served by the gemini CLI (404). The review must not
  // hard-fail: it retries once on the GA fallback and says so.
  const result = run("node", [SCRIPT, "review", "--model", "gemini-3.5-flash"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Review/);
  assert.match(result.stdout, /Reviewed on the GA fallback model|Fallback-path finding/);
  // Visible, honest substitution banner (no silent swap).
  assert.match(result.stdout, /unavailable on this gemini CLI/);
  assert.match(result.stdout, /gemini-2\.5-flash/);

  const state = readFakeState(binDir);
  assert.equal(state.invocations.length, 2, "one 404 attempt + one fallback");
  assert.ok(state.invocations[0].args.includes("gemini-3.5-flash"), "first tries the requested model");
  assert.ok(state.invocations[1].args.includes("gemini-2.5-flash"), "then retries the GA fallback");
});

test("rescue task degrades gracefully to the GA model on model-not-found", () => {
  const { repo, binDir } = setupRepo("review-model-404");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--model", "gemini-3.5-flash", "do something"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /unavailable on this gemini CLI/);
  const state = readFakeState(binDir);
  assert.equal(state.invocations.length, 2);
  assert.ok(state.invocations[1].args.includes("gemini-2.5-flash"));
});

test("review --deep appends agentic exploration guidance to the prompt", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--deep"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const state = readFakeState(binDir);
  assert.match(state.lastInvocation.prompt, /DEEP REVIEW MODE/);
});

test("standard review (no --deep) keeps the fast diff-scoped prompt", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const state = readFakeState(binDir);
  assert.doesNotMatch(state.lastInvocation.prompt, /DEEP REVIEW MODE/);
});

test("adversarial review renders structured findings", () => {
  const { repo, binDir } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = items[0];\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Adversarial Review/);
  assert.match(result.stdout, /Verdict: needs-attention/);
  assert.match(result.stdout, /\[high\] Missing empty-state guard \(src\/app\.js:4-6\)/);
  assert.match(result.stdout, /Recommendation: Handle empty collections before indexing\./);
  assert.match(result.stdout, /Next steps:/);
});

test("review degrades gracefully when gemini returns invalid JSON", () => {
  const { repo, binDir } = setupRepo("review-invalid");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /did not return valid structured JSON/i);
  assert.match(result.stdout, /Parse error:/);
});

test("review retries a transient gemini failure (Invalid stream) and then succeeds", () => {
  const { repo, binDir } = setupRepo("review-transient-then-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  // The 1st gemini invocation failed transiently; runGeminiReviewResilient retried.
  const state = readFakeState(binDir);
  assert.equal(state.invocations.length, 2, "expected exactly one retry (2 gemini invocations)");
  // The retried (2nd) call produced a clean, parseable review — the transient error did not leak.
  assert.match(result.stdout, /Verdict: approve/);
  assert.match(result.stdout, /No material findings\./);
  assert.doesNotMatch(result.stdout, /Invalid stream|Parse error|did not return valid/i);
});

test("review fails fast outside a git repository", () => {
  const binDir = makeTempDir();
  installFakeGemini(binDir, "review-clean");
  const notARepo = makeTempDir();

  const result = run("node", [SCRIPT, "review"], { cwd: notARepo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must run inside a Git repository/i);
});

// ---------------------------------------------------------------------------
// task
// ---------------------------------------------------------------------------

test("task returns the final gemini message", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "do something useful"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  // The delegated-output marker precedes the model text; the text itself is
  // relayed byte-for-byte. (docs/THREAT-MODEL.md 7.3)
  assert.equal(result.stdout, `${DELEGATED_OUTPUT_MARKER}\nHandled the requested task.\nTask prompt accepted.\n`);
});

test("task records the gemini session id as the resumable thread", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const taskRun = run("node", [SCRIPT, "task", "investigate"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(taskRun.status, 0, taskRun.stderr);

  const result = run("node", [SCRIPT, "result", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).storedJob.threadId, "thr_1");
});

test("task maps a model alias to the resolved gemini model", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--model", "pro", "diagnose"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);

  const args = readFakeState(binDir).lastInvocation.args;
  assert.ok(args.includes("-m"));
  assert.ok(args.includes("gemini-3.1-pro-preview"));
});

test("task maps reasoning effort to a model when no model is given", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--effort", "high", "diagnose"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);

  assert.ok(readFakeState(binDir).lastInvocation.args.includes("gemini-3.1-pro-preview"));
});

test("task rejects an invalid effort level", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--effort", "turbo", "diagnose"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid --effort/i);
});

test("task --write enables the gemini write mode flag", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--write", "apply the fix"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);

  assert.ok(readFakeState(binDir).lastInvocation.args.includes("--yolo"));
});

test("task --resume-last continues the latest completed thread", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const first = run("node", [SCRIPT, "task", "first task"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(first.status, 0, first.stderr);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Resumed the prior run\./);
  assert.ok(readFakeState(binDir).lastInvocation.args.includes("--resume"));
});

// The resolved thread used to be checked and then dropped: the engine was told
// "continue the most recent conversation", which is whatever that engine saw
// last, not the thread this session tracked. On gemini it still is — `--resume`
// takes "latest" or an index, never an id — so the landing is compared instead
// of promised. The fake mints a fresh session id per invocation, which is
// exactly the shape of the bug: the resume went somewhere else.
test("a resume that lands on another thread says so instead of passing silently", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  run("node", [SCRIPT, "task", "first task"], { cwd: repo, env: buildEnv(binDir) });
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Resume landed on gemini conversation/);
  assert.match(resumed.stdout, /not the tracked thread/);
  // Above the reply, not buried under it: it says the whole answer may be about
  // another project.
  assert.ok(
    resumed.stdout.indexOf("Resume landed on") < resumed.stdout.indexOf("Resumed the prior run."),
    "the notice must precede the output it qualifies"
  );
});

// `--continue` resumes AGY's most recent conversation account-wide, so a bare
// `agy` run in another terminal was enough to redirect it — and the resumed
// conversation brings its own workspace, so a write turn writes into that
// project. The id was known the whole time.
test("an AGY resume names the tracked conversation instead of continuing the newest", { skip: process.platform === "win32" }, () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const capturePath = path.join(binDir, "agy-capture.json");
  installCapturingAgyExecutable(binDir, { version: "1.1.24" });
  initGitRepo(repo);
  commit(repo, "README.md", "hello\n");

  const conversationId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const env = {
    ...buildFailingAgyEnv(binDir),
    FAKE_AGY_CAPTURE: capturePath,
    FAKE_AGY_STDOUT: `${JSON.stringify({
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "AGY_RESUME_OK",
      num_turns: 1
    })}\n`
  };

  const first = run("node", [SCRIPT, "task", "first task"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(storedJobs(repo)[0].threadId, conversationId);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);

  const capture = JSON.parse(fs.readFileSync(capturePath, "utf8"));
  const at = capture.args.indexOf("--conversation");
  assert.ok(at !== -1, `the resolved thread was not named: ${capture.args.join(" ")}`);
  assert.equal(capture.args[at + 1], conversationId);
  assert.ok(!capture.args.includes("--continue"), "--continue resumes whatever ran last, anywhere");

  // Landing where it was told to land is not a warning.
  assert.doesNotMatch(resumed.stdout, /Resume landed on/);
});

test("task --resume-last fails when there is no prior thread", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No previous Gemini task thread found/i);
});

test("task surfaces a failed gemini turn as a non-zero exit", () => {
  const { repo, binDir } = setupRepo("task-fail");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "do something"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /simulated failure/i);

  const jobs = storedJobs(repo);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].failure.category, "no-output");
  assert.equal(typeof jobs[0].failure.nextStep, "string");

  const status = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: buildEnv(binDir) }).stdout);
  assert.equal(status.latestFinished.failure.category, "no-output");

  const stored = JSON.parse(run("node", [SCRIPT, "result", jobs[0].id, "--json"], { cwd: repo, env: buildEnv(binDir) }).stdout);
  assert.equal(stored.storedJob.failure.category, "no-output");
});

// The defect this pins: `parseArgs` keeps an unrecognized `--flag` as a
// positional, and `task` reads its positionals as the prompt — so `task --help`
// was sent to the model, which answered it with a plausible AGY tutorial. A
// billed turn for the most natural first thing anyone types at a new CLI, and
// the answer looks reasonable enough that the user may not notice they never
// got the plugin's usage.
test("`task --help` prints usage instead of spending a turn on it", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  for (const flag of ["--help", "-h"]) {
    const result = run("node", [SCRIPT, "task", flag], { cwd: repo, env: buildEnv(binDir) });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/);
    assert.match(result.stdout, /gemini-companion\.mjs task /);
    assert.ok(
      !fs.existsSync(path.join(binDir, "fake-gemini-state.json")),
      `${flag} reached the engine`
    );
  }
});

test("a leading unknown flag is an error, not prompt text", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--verbose"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option "--verbose"/);
  assert.ok(
    !fs.existsSync(path.join(binDir, "fake-gemini-state.json")),
    "an unknown flag was still delegated to the engine"
  );
});

// A flag with whitespace in it was split by the shell, not typed that way: a
// double-quoted value inside the slash command's own quoted argument string closes
// that quoting early. The generic advice to prefix `--` cannot help here — review
// takes no prompt text at all — so the message has to name the real cause.
test("a flag the shell split apart says to use single quotes", () => {
  const { repo, binDir } = setupRepo("review");
  commit(repo, "README.md", "hello\n");

  // process.execPath, not "node": the helper only skips the shell for an absolute
  // command, and cmd.exe would re-split "--base my" into two arguments, which is
  // the very shape this test needs to arrive intact.
  const result = run(process.execPath, [SCRIPT, "review", "--base my", "branch --wait"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option "--base my"/);
  assert.match(result.stderr, /single quotes/);
  assert.doesNotMatch(result.stderr, /put `--` before it/);
});

test("`--` still delivers a prompt that starts with a dash", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--", "--help"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState(binDir).lastInvocation.prompt.trim(), "--help");
});

// Only a leading flag is judged. A slash command arrives as one string that
// gets split on whitespace, so any `--word` a user writes mid-sentence becomes
// its own token; rejecting those would turn "explain what --foo does" into a
// hard error. The narrow rule is what keeps the fix from costing more than the
// bug it removes.
test("a flag-like word inside a prompt is still prompt text", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "explain what --nonexistent does"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState(binDir).lastInvocation.prompt.trim(), "explain what --nonexistent does");
});

test("adversarial-review --help does not become focus text", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--help"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage:/);
  assert.ok(
    !fs.existsSync(path.join(binDir, "fake-gemini-state.json")),
    "--help reached the engine as focus text"
  );
});

test("task rejects an unknown engine", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--engine", "bogus", "do something"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown engine/i);
});

// A prompt far past any platform argv limit must never reach argv, where it is
// truncated silently. It goes on stdin, and the response comes from the
// envelope. There is no longer a positional path to fall back to, which is what
// makes this the only behaviour to pin.
test("an AGY task sends a long prompt only on stdin", { skip: process.platform === "win32" }, () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const capturePath = path.join(binDir, "agy-capture.json");
  const marker = `AGY_STDIN_${"x".repeat(24_001)}`;
  installCapturingAgyExecutable(binDir, { version: "1.1.24" });
  initGitRepo(repo);
  commit(repo, "README.md", "hello\n");

  const envelope = { conversation_id: "conv-stdin", status: "SUCCESS", response: "AGY_ENVELOPE_OK", num_turns: 1 };
  const result = run("node", [SCRIPT, "task", "--engine", "agy", marker], {
    cwd: repo,
    env: {
      ...buildFailingAgyEnv(binDir),
      FAKE_AGY_CAPTURE: capturePath,
      FAKE_AGY_RESPONSE: "AGY_TRANSCRIPT_MUST_NOT_WIN",
      FAKE_AGY_STDOUT: `${JSON.stringify(envelope)}\n`
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /AGY_ENVELOPE_OK/);
  assert.doesNotMatch(result.stdout, /AGY_TRANSCRIPT_MUST_NOT_WIN/);
  const capture = JSON.parse(fs.readFileSync(capturePath, "utf8"));
  assert.equal(capture.stdin, marker);
  assert.ok(!capture.args.includes("--print"));
  assert.ok(!capture.args.includes(marker));
  // Derived from the AGY default budget, not chosen: 600s minus the 15s flush
  // grace. It moved with the default in #153, and the literal is kept so a
  // change to either one has to be looked at rather than absorbed.
  assert.deepEqual(capture.args.slice(-2), ["--print-timeout", "585s"]);
});

// --- AGY >=1.1.8 structured output supersedes transcript recovery ---
// The capturing fixture always writes a transcript, so a result carrying the
// envelope's response and not the transcript marker proves the disk was not read.

test("an AGY task takes the response and conversation id from the stdout envelope", { skip: process.platform === "win32" }, () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const capturePath = path.join(binDir, "agy-capture.json");
  installCapturingAgyExecutable(binDir, { version: "1.1.24" });
  initGitRepo(repo);
  commit(repo, "README.md", "hello\n");

  const envelope = {
    conversation_id: "11111111-2222-3333-4444-555555555555",
    status: "SUCCESS",
    response: "AGY_ENVELOPE_RESPONSE",
    duration_seconds: 1.5,
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 12 }
  };

  const result = run("node", [SCRIPT, "task", "--engine", "agy", "do something"], {
    cwd: repo,
    env: {
      ...buildFailingAgyEnv(binDir),
      FAKE_AGY_CAPTURE: capturePath,
      FAKE_AGY_RESPONSE: "AGY_TRANSCRIPT_MUST_NOT_WIN",
      FAKE_AGY_STDOUT: `${JSON.stringify(envelope)}\n`
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /AGY_ENVELOPE_RESPONSE/);
  assert.doesNotMatch(result.stdout, /AGY_TRANSCRIPT_MUST_NOT_WIN/);

  // The foreground command prints only the final message; the conversation id
  // is persisted on the job and surfaced by /gemini:status.
  const jobs = storedJobs(repo);
  assert.equal(jobs[0].threadId, "11111111-2222-3333-4444-555555555555");

  const capture = JSON.parse(fs.readFileSync(capturePath, "utf8"));
  assert.ok(capture.args.includes("--output-format"), "a supported AGY must be asked for the envelope");
  assert.equal(capture.args[capture.args.indexOf("--output-format") + 1], "stream-json");
});

// Envelope classification itself lives in tests/agy-envelope.test.mjs, which
// injects runCommand instead of spawning and therefore runs on every platform.
// What stays here is the wiring those unit tests cannot see: real argv reaching
// a real process, and the transcript actually being read on older AGY.

test("an AGY review sends the generated review prompt on stdin", { skip: process.platform === "win32" }, () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const capturePath = path.join(binDir, "agy-capture.json");
  installCapturingAgyExecutable(binDir, { version: "1.1.24" });
  initGitRepo(repo);
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n", "utf8");

  const result = run("node", [SCRIPT, "review", "--engine", "agy", "--scope", "working-tree"], {
    cwd: repo,
    env: {
      ...buildFailingAgyEnv(binDir),
      FAKE_AGY_CAPTURE: capturePath,
      // The response arrives on stdout in an envelope. The transcript is no
      // longer a source, so a fixture that only wrote one would be pinning a
      // path the floor removed; FAKE_AGY_RESPONSE still writes that transcript,
      // and the assertion below proves the envelope is what was read.
      FAKE_AGY_RESPONSE: "AGY_REVIEW_TRANSCRIPT_MUST_NOT_WIN",
      FAKE_AGY_STDOUT: `${JSON.stringify({
        conversation_id: "conv-review-stdin",
        status: "SUCCESS",
        num_turns: 1,
        response: JSON.stringify({ verdict: "clean", summary: "AGY stdin review completed.", findings: [] })
      })}\n`
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /AGY stdin review completed/);
  assert.doesNotMatch(result.stdout, /AGY_REVIEW_TRANSCRIPT_MUST_NOT_WIN/);
  const capture = JSON.parse(fs.readFileSync(capturePath, "utf8"));
  assert.match(capture.stdin, /export const value = 2/);
  assert.ok(!capture.args.includes("--print"));
  const schemaAt = capture.args.indexOf("--json-schema");
  assert.notEqual(schemaAt, -1);
  assert.equal(capture.args[schemaAt + 1], REVIEW_SCHEMA);
});

test("task preserves AGY stderr when no transcript response is recoverable", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const expectedStderr = installFailingAgyExecutable(binDir);
  initGitRepo(repo);
  commit(repo, "README.md", "hello\n");

  const result = run("node", [SCRIPT, "task", "--engine", "agy", "do something"], {
    cwd: repo,
    env: buildFailingAgyEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, expectedStderr);

  const jobs = storedJobs(repo);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].failure.category, EXPECTED_FAILING_AGY_CATEGORY);
});

test("AGY failure classification prefers actionable stderr over transcript recovery failure", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "authentication failed or timed out",
    transcriptReason: "no new conversation dir appeared"
  });

  assert.equal(failure.category, "auth");
});

test("review preserves AGY stderr when no transcript response is recoverable", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const expectedStderr = installFailingAgyExecutable(binDir);
  initGitRepo(repo);
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n", "utf8");

  const result = run("node", [SCRIPT, "review", "--engine", "agy", "--scope", "working-tree"], {
    cwd: repo,
    env: buildFailingAgyEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, expectedStderr);

  const jobs = storedJobs(repo);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].failure.category, EXPECTED_FAILING_AGY_CATEGORY);
});

test("dispatchAdversarialReview queues prompt-identical blind jobs with a shared groupId", () => {
  const { repo } = setupRepo("review-findings");
  const dataDir = makeTempDir();
  commit(repo, "src/app.js", "export const value = items[0];\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");
  const previousData = process.env.GEMINI_COMPANION_DATA;
  process.env.GEMINI_COMPANION_DATA = dataDir;
  const spawns = [];
  const spawnFn = (...args) => {
    spawns.push(args);
    return { pid: 2000 + spawns.length, unref() {} };
  };

  try {
    const dispatched = dispatchAdversarialReview({
      cwd: repo,
      scope: "working-tree",
      engines: ["gemini", "agy"],
      focusText: "challenge the retry design"
    }, {
      spawnFn,
      detectEngineFn: (engine) => ({ engine })
    });

    assert.match(dispatched.groupId, /^review-group-/);
    assert.equal(dispatched.jobIds.length, 2);
    assert.equal(spawns.length, 2);
    const jobs = dispatched.jobIds.map((jobId) => readJobFile(resolveJobFile(repo, jobId)));
    assert.deepEqual(new Set(jobs.map((job) => job.groupId)), new Set([dispatched.groupId]));
    assert.deepEqual(new Set(jobs.map((job) => job.engine)), new Set(["gemini", "agy"]));
    const prompts = jobs.map((job) => job.request.preparedReview.prompt);
    assert.equal(new Set(prompts).size, 1);
    assert.equal(prompts[0], buildReviewPrompt(jobs[0].request).prompt);
    assert.ok(!prompts[0].includes(dispatched.groupId), "blind prompts must not expose orchestration metadata");
  } finally {
    if (previousData === undefined) delete process.env.GEMINI_COMPANION_DATA;
    else process.env.GEMINI_COMPANION_DATA = previousData;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dispatchAdversarialReview degrades to one available engine with a stderr warning", () => {
  const { repo } = setupRepo("review-findings");
  const dataDir = makeTempDir();
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");
  const previousData = process.env.GEMINI_COMPANION_DATA;
  process.env.GEMINI_COMPANION_DATA = dataDir;
  let stderr = "";

  try {
    const dispatched = dispatchAdversarialReview({
      cwd: repo,
      scope: "working-tree",
      engines: ["gemini", "agy"]
    }, {
      spawnFn: () => ({ pid: 3001, unref() {} }),
      detectEngineFn(engine) {
        if (engine === "agy") throw new Error("agy is unavailable");
        return { engine };
      },
      stderr: { write(chunk) { stderr += chunk; } }
    });

    assert.equal(dispatched.groupId, null);
    assert.deepEqual(dispatched.engines, ["gemini"]);
    assert.deepEqual(dispatched.unavailableEngines, ["agy"]);
    assert.equal(dispatched.jobIds.length, 1);
    assert.match(stderr, /degraded to gemini.*unavailable: agy/i);
    // A version-floor refusal names the fix (`agy update`). Reporting the engine
    // name alone would drop that, leaving the user with no way forward.
    assert.match(stderr, /agy is unavailable/);
    const job = readJobFile(resolveJobFile(repo, dispatched.jobIds[0]));
    assert.equal(job.engine, "gemini");
    assert.equal(job.groupId, undefined);
  } finally {
    if (previousData === undefined) delete process.env.GEMINI_COMPANION_DATA;
    else process.env.GEMINI_COMPANION_DATA = previousData;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dispatchAdversarialReview rejects a single model override for heterogeneous engines before spawning", () => {
  const { repo } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");
  let spawned = false;

  assert.throws(
    () => dispatchAdversarialReview({ cwd: repo, scope: "working-tree", engines: ["gemini", "agy"], model: "flash" }, {
      spawnFn() { spawned = true; return { pid: 1, unref() {} }; },
      detectEngineFn(engine) { return { engine, version: "1.1.5" }; }
    }),
    /--model cannot be used with --engines gemini,agy/
  );
  assert.equal(spawned, false);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("dispatchAdversarialReview validates every engine before spawning a group worker", () => {
  const { repo } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");
  let spawnCount = 0;

  assert.throws(
    () => dispatchAdversarialReview({ cwd: repo, scope: "working-tree", engines: ["gemini", "agy"], effort: "minimal" }, {
      spawnFn() { spawnCount += 1; return { pid: spawnCount, unref() {} }; },
      detectEngineFn(engine) { return { engine, version: "1.5.21" }; }
    }),
    /AGY supports --effort values/
  );
  assert.equal(spawnCount, 0);

  const dispatched = dispatchAdversarialReview({ cwd: repo, scope: "working-tree", engines: ["gemini", "agy"], effort: "xhigh" }, {
    spawnFn() { spawnCount += 1; return { pid: spawnCount, unref() {} }; },
    detectEngineFn(engine) { return { engine, version: "1.5.21" }; }
  });
  assert.equal(dispatched.jobIds.length, 2);
  assert.equal(spawnCount, 2);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("background AGY task validates model and effort before spawning", () => {
  const { repo } = setupRepo("task");
  let spawned = false;

  assert.throws(
    () => dispatchBackgroundTask({ cwd: repo, engine: "agy", model: "pro", effort: "xhigh", prompt: "diagnose" }, {
      spawnFn() { spawned = true; return { pid: 1, unref() {} }; },
      detectEngineFn() { return { engine: "agy", version: "1.5.21" }; }
    }),
    /does not accept the Gemini model alias/
  );
  assert.throws(
    () => dispatchBackgroundTask({ cwd: repo, engine: "agy", model: "gemini-4-neon", effort: "minimal", prompt: "diagnose" }, {
      spawnFn() { spawned = true; return { pid: 1, unref() {} }; },
      detectEngineFn() { return { engine: "agy", version: "1.5.21" }; }
    }),
    /AGY supports --effort values/
  );
  assert.equal(spawned, false);

  const queued = dispatchBackgroundTask({ cwd: repo, engine: "agy", model: "gemini-4-neon", effort: "xhigh", prompt: "diagnose" }, {
    spawnFn() { spawned = true; return { pid: 1, unref() {} }; },
    detectEngineFn() { return { engine: "agy", version: "1.5.21" }; }
  });
  assert.equal(spawned, true);
  assert.equal(queued.status, "queued");
  fs.rmSync(repo, { recursive: true, force: true });
});

test("runGeminiTurn forwards AGY --model + --effort xhigh and classifies incompatible pairs as model-unavailable", async (t) => {
  const { repo } = setupRepo("task");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  const recordedArgs = [];
  const successTurn = await runGeminiTurn(repo, { prompt: "Say OK", write: false, model: "gemini-4-neon", effort: "xhigh" }, {
    detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.5.21" }),
    runCommandFn: (_bin, args) => {
      recordedArgs.push(args);
      return {
        status: 0,
        stdout: [
          JSON.stringify({ event: "init", conversation_id: "conv-xhigh-1", init: { cwd: repo, permission_mode: "always-proceed" } }),
          JSON.stringify({ event: "result", result: { conversation_id: "conv-xhigh-1", status: "SUCCESS", response: "OK\n", duration_seconds: 1.2, num_turns: 1 } })
        ].join("\n"),
        stderr: ""
      };
    }
  });
  assert.equal(successTurn.status, 0);
  assert.equal(successTurn.finalMessage, "OK");
  assert.deepEqual(recordedArgs[0].slice(recordedArgs[0].indexOf("--model"), recordedArgs[0].indexOf("--model") + 2), ["--model", "gemini-4-neon"]);
  assert.deepEqual(recordedArgs[0].slice(recordedArgs[0].indexOf("--effort"), recordedArgs[0].indexOf("--effort") + 2), ["--effort", "xhigh"]);

  const badPairError = 'invalid model selection (--model "gemini-4-carbon" --effort "xhigh"): gemini-4-carbon has no "xhigh" effort (available: low, medium, high)';
  const rejectedTurn = await runGeminiTurn(repo, { prompt: "Say OK", write: false, model: "gemini-4-carbon", effort: "xhigh" }, {
    detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.5.21" }),
    runCommandFn: () => ({
      status: 1,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: "",
          status: "ERROR",
          response: "",
          error: badPairError,
          duration_seconds: 0,
          num_turns: 0,
          finished_reason: "error"
        }
      }),
      stderr: `error: ${badPairError}\n`
    })
  });
  assert.equal(rejectedTurn.status, 1);
  assert.equal(rejectedTurn.failure?.category, "model-unavailable");
  assert.equal(rejectedTurn.failure?.retryable, false);
  assert.match(rejectedTurn.failure?.detail ?? "", /available: low, medium, high/);
});

test("task --background enqueues a detached worker and reports completion", async () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waited = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(waited.status, 0, waited.stderr);
  const waitedPayload = JSON.parse(waited.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  const result = run("node", [SCRIPT, "result", launchPayload.jobId], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("review --background enqueues a detached review-worker and persists the result", async () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "src/app.js", "export const value = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const launched = run("node", [SCRIPT, "review", "--background", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^review-/);

  const waited = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(waited.status, 0, waited.stderr);
  const waitedPayload = JSON.parse(waited.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  // The persisted result is retrievable after the worker exits — the whole point
  // of having a review-worker instead of Claude-layer run_in_background.
  const result = run("node", [SCRIPT, "result", launchPayload.jobId], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini Review/);
});

test("adversarial-review --background serializes focus text through the worker", async () => {
  const { repo, binDir } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = items[0];\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const launched = run(
    "node",
    [SCRIPT, "adversarial-review", "--background", "--json", "challenge the retry design"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.match(launchPayload.jobId, /^review-/);

  const waited = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  // Focus text survives the JSON write/read cycle and reaches the model prompt.
  const state = readFakeState(binDir);
  assert.match(state.lastInvocation.prompt, /challenge the retry design/);
});

test("adversarial-review --background preserves multi-line focus text through the worker", async () => {
  const { repo, binDir } = setupRepo("review-findings");
  commit(repo, "src/app.js", "export const value = items[0];\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const focus = "challenge the retry design\nand the backoff jitter";
  // Launch node by absolute path so the test's own shell (shell:true for a bare
  // "node" on Windows) cannot split the newline before it reaches the companion;
  // we are asserting the companion's JSON round-trip, not the OS shell.
  const launched = run(
    process.execPath,
    [SCRIPT, "adversarial-review", "--background", "--json", focus],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.match(launchPayload.jobId, /^review-/);

  const waited = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  // The embedded newline must survive JSON serialization through the stored job.
  const state = readFakeState(binDir);
  assert.ok(
    state.lastInvocation.prompt.includes("challenge the retry design\nand the backoff jitter"),
    "multi-line focus text must reach the model prompt intact"
  );
});

// ---------------------------------------------------------------------------
// status / result / cancel / task-resume-candidate (seeded state)
// ---------------------------------------------------------------------------

test("status lists running and finished jobs for the current session", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-live",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:30:02.000Z"
    },
    {
      id: "review-done",
      status: "completed",
      jobClass: "review",
      kindLabel: "review",
      title: "Gemini Review",
      summary: "Review working tree",
      threadId: "thr_done",
      createdAt: "2026-03-18T15:10:00.000Z",
      startedAt: "2026-03-18T15:10:05.000Z",
      completedAt: "2026-03-18T15:11:10.000Z",
      updatedAt: "2026-03-18T15:11:10.000Z"
    }
  ]);

  const result = run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.running.map((job) => job.id), ["task-live"]);
  assert.equal(payload.latestFinished.id, "review-done");
});

test("status without a job id only shows jobs from the current Claude session", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-current",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      sessionId: "sess-current",
      summary: "Current session task",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:30:00.000Z"
    },
    {
      id: "task-other",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      sessionId: "sess-other",
      summary: "Other session task",
      createdAt: "2026-03-18T15:31:00.000Z",
      updatedAt: "2026-03-18T15:31:00.000Z"
    }
  ]);

  const result = run("node", [SCRIPT, "status", "--json"], {
    cwd: workspace,
    env: { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).running.map((job) => job.id), ["task-current"]);
});

test("status --wait requires a job id", () => {
  const workspace = makeTempDir();
  seedState(workspace, []);

  const result = run("node", [SCRIPT, "status", "--wait"], { cwd: workspace });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires a job id/i);
});

test("status --wait times out cleanly when a job stays active", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-live",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:30:00.000Z",
      startedAt: "2026-03-18T15:30:01.000Z",
      updatedAt: "2026-03-18T15:30:02.000Z"
    }
  ]);

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25", "--json"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
});

test("result returns the stored output and resume hint for the latest finished job", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-finished",
      status: "completed",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      threadId: "thr_finished",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:00:00.000Z",
      updatedAt: "2026-03-18T15:01:00.000Z"
    }
  ]);
  writeJobFile(workspace, "task-finished", {
    id: "task-finished",
    status: "completed",
    title: "Gemini Task",
    threadId: "thr_finished",
    result: { rawOutput: "Handled the requested task." }
  });

  const result = run("node", [SCRIPT, "result"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task\./);
  assert.match(result.stdout, /Gemini session ID: thr_finished/);
  assert.match(result.stdout, /Resume in Gemini: gemini --resume takes only "latest" or an index, not this id/);
  assert.doesNotMatch(result.stdout, /gemini --resume thr_finished/);
});

test("status and result aggregate adversarial-review jobs by groupId", () => {
  const workspace = makeTempDir();
  const groupId = "review-group-shared";
  const jobs = [
    { id: "review-gemini", engine: "gemini", verdict: "approve", summary: "Gemini approves." },
    { id: "review-agy", engine: "agy", verdict: "needs-attention", summary: "AGY found a blocker." }
  ];
  seedState(workspace, jobs.map((job, index) => ({
    id: job.id,
    groupId,
    engine: job.engine,
    kind: "adversarial-review",
    jobClass: "review",
    title: "Gemini Adversarial Review",
    status: "completed",
    summary: job.summary,
    createdAt: `2026-07-14T00:00:0${index}.000Z`,
    updatedAt: `2026-07-14T00:00:0${index}.000Z`
  })));
  for (const job of jobs) {
    writeJobFile(workspace, job.id, {
      id: job.id,
      groupId,
      engine: job.engine,
      status: "completed",
      result: { result: { verdict: job.verdict, summary: job.summary, findings: [], next_steps: [] } },
      rendered: `# Gemini Adversarial Review\n\nVerdict: ${job.verdict}\n\n${job.summary}\n`
    });
  }

  const status = run("node", [SCRIPT, "status", groupId, "--json"], { cwd: workspace, env: envWithoutSession() });
  assert.equal(status.status, 0, status.stderr);
  const statusPayload = JSON.parse(status.stdout);
  assert.equal(statusPayload.groupId, groupId);
  assert.equal(statusPayload.jobs.length, 2);

  const result = run("node", [SCRIPT, "result", groupId, "--json"], { cwd: workspace, env: envWithoutSession() });
  assert.equal(result.status, 0, result.stderr);
  const resultPayload = JSON.parse(result.stdout);
  assert.equal(resultPayload.groupId, groupId);
  assert.equal(resultPayload.results.length, 2);

  const rendered = run("node", [SCRIPT, "result", groupId], { cwd: workspace, env: envWithoutSession() });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /\| gemini \| review-gemini \| completed \| approve \|/i);
  assert.match(rendered.stdout, /\| agy \| review-agy \| completed \| needs-attention \|/i);
});

test("cancel stops an active job and marks it cancelled", async (t) => {
  const workspace = makeTempDir();

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();
  t.after(() => {
    try {
      process.kill(sleeper.pid);
    } catch {
      // already gone
    }
  });

  seedState(workspace, [
    {
      id: "task-live",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      summary: "Investigate flaky test",
      pid: sleeper.pid,
      createdAt: "2026-03-18T15:30:00.000Z",
      startedAt: "2026-03-18T15:30:01.000Z",
      updatedAt: "2026-03-18T15:30:02.000Z"
    }
  ]);
  writeJobFile(workspace, "task-live", {
    id: "task-live",
    status: "running",
    title: "Gemini Task",
    pid: sleeper.pid
  });

  const result = run("node", [SCRIPT, "cancel", "task-live", "--json"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "cancelled");

  const jobs = storedJobs(workspace);
  assert.equal(jobs.find((job) => job.id === "task-live").status, "cancelled");
});

test("cancel is honest when there is no live process to terminate", () => {
  const workspace = makeTempDir();
  // A detached worker is unref()-ed, so by cancel time its PID is often gone.
  // Seed a job with no pid: terminateProcessTree never attempts a kill.
  seedState(workspace, [
    {
      id: "task-stale",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      pid: null,
      createdAt: "2026-03-18T15:30:00.000Z"
    }
  ]);
  writeJobFile(workspace, "task-stale", { id: "task-stale", status: "running", pid: null });

  const result = run("node", [SCRIPT, "cancel", "task-stale", "--json"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // The job is still marked cancelled (intent recorded), but the result must not
  // claim a process was killed.
  assert.equal(payload.status, "cancelled");
  assert.equal(payload.processTerminated, false);

  const jobs = storedJobs(workspace);
  assert.equal(jobs.find((job) => job.id === "task-stale").status, "cancelled");
});

test("task-resume-candidate returns the latest completed task thread", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-recent",
      status: "completed",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      threadId: "thr_recent",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:31:00.000Z"
    }
  ]);

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.threadId, "thr_recent");
});

test("task-resume-candidate reports nothing to resume on an empty workspace", () => {
  const workspace = makeTempDir();
  seedState(workspace, []);

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).available, false);
});

test("task-resume-candidate is blocked while a task is still running", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-running",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:30:00.000Z"
    }
  ]);

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env: envWithoutSession() });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.available, false);
  assert.equal(payload.blocked, true);
});

// Contract guard: commands/rescue.md keys the resume prompt off `available`.
// The payload must expose `available` (not the legacy `found`) so the documented
// contract and the companion output cannot drift apart again.
test("task-resume-candidate exposes `available` and not the legacy `found` field", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-recent",
      status: "completed",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      threadId: "thr_recent",
      summary: "Investigate flaky test",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:31:00.000Z"
    }
  ]);

  const payload = JSON.parse(
    run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env: envWithoutSession() }).stdout
  );
  assert.equal(payload.available, true, "rescue.md reads `available`");
  assert.ok(!Object.prototype.hasOwnProperty.call(payload, "found"), "legacy `found` field must be gone");
});

// ---------------------------------------------------------------------------
// P1-1: Claude session job filtering (--all + resume-candidate scoping)
// ---------------------------------------------------------------------------

function sessionJob(id, sessionId, updatedAt) {
  return {
    id,
    status: "completed",
    jobClass: "task",
    kindLabel: "rescue",
    title: "Gemini Task",
    sessionId,
    threadId: `thr_${id}`,
    summary: `${sessionId} work`,
    createdAt: updatedAt,
    completedAt: updatedAt,
    updatedAt
  };
}

test("status scopes to the current session but --all crosses sessions", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    sessionJob("task-current", "sess-current", "2026-03-18T15:31:00.000Z"),
    sessionJob("task-other", "sess-other", "2026-03-18T15:21:00.000Z")
  ]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const scoped = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env }).stdout);
  const scopedIds = [scoped.latestFinished?.id, ...scoped.recent.map((job) => job.id)].filter(Boolean).sort();
  assert.deepEqual(scopedIds, ["task-current"]);

  const all = JSON.parse(run("node", [SCRIPT, "status", "--all", "--json"], { cwd: workspace, env }).stdout);
  const allIds = [all.latestFinished?.id, ...all.recent.map((job) => job.id)].filter(Boolean).sort();
  assert.deepEqual(allIds, ["task-current", "task-other"]);
});

test("task-resume-candidate prefers the current session over a newer other-session thread", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    // Other-session job is newer; without scoping it would win the candidate.
    sessionJob("task-other", "sess-other", "2026-03-18T15:35:00.000Z"),
    sessionJob("task-current", "sess-current", "2026-03-18T15:30:00.000Z")
  ]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const payload = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env }).stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.threadId, "thr_task-current");
});

test("task-resume-candidate hides other-session threads by default", () => {
  const workspace = makeTempDir();
  seedState(workspace, [sessionJob("task-other", "sess-other", "2026-03-18T15:35:00.000Z")]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const payload = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env }).stdout);
  assert.equal(payload.available, false);
});

// Fail closed: when no current session id is known (lifecycle hook never ran),
// session-tagged jobs from other Claude sessions must NOT leak into the default
// scope. Otherwise --resume-last could silently continue another session's
// Gemini thread, and status/result could expose unrelated job output.
test("task-resume-candidate fails closed when the session id is unset and jobs are session-tagged", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    sessionJob("task-a", "sess-a", "2026-03-18T15:30:00.000Z"),
    sessionJob("task-b", "sess-b", "2026-03-18T15:35:00.000Z")
  ]);

  const payload = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env: envWithoutSession() }).stdout);
  assert.equal(payload.available, false);
});

test("status hides other-session jobs when the session id is unset (but --all still surfaces them)", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    sessionJob("task-a", "sess-a", "2026-03-18T15:30:00.000Z"),
    sessionJob("task-b", "sess-b", "2026-03-18T15:35:00.000Z")
  ]);

  const scoped = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env: envWithoutSession() }).stdout);
  const scopedIds = [scoped.latestFinished?.id, ...scoped.recent.map((job) => job.id)].filter(Boolean);
  assert.deepEqual(scopedIds, []);

  const all = JSON.parse(run("node", [SCRIPT, "status", "--all", "--json"], { cwd: workspace, env: envWithoutSession() }).stdout);
  const allIds = [all.latestFinished?.id, ...all.recent.map((job) => job.id)].filter(Boolean).sort();
  assert.deepEqual(allIds, ["task-a", "task-b"]);
});

// An untagged job is a third case, distinct from "mine" and "another session's".
// The MCP server is launched from .mcp.json and never receives
// GEMINI_COMPANION_SESSION_ID, so every job it queues carries no sessionId — and
// being treated as another session's made those jobs invisible in every session,
// which is every session inside Claude Code. The user could not see or cancel a
// review they had just started through gemini_review.

function untaggedJob(id, updatedAt) {
  const { sessionId, ...rest } = sessionJob(id, "unused", updatedAt);
  return rest;
}

test("status shows a job that belongs to no session", () => {
  const workspace = makeTempDir();
  seedState(workspace, [untaggedJob("task-mcp", "2026-03-18T15:30:00.000Z")]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const payload = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env }).stdout);
  const ids = [payload.latestFinished?.id, ...payload.recent.map((job) => job.id)].filter(Boolean);
  assert.ok(ids.includes("task-mcp"), `an untagged job stayed hidden: ${JSON.stringify(ids)}`);
});

test("showing untagged jobs does not also show another session's", () => {
  // The leak the filter was built for, pinned against the fix for the one above.
  const workspace = makeTempDir();
  seedState(workspace, [
    untaggedJob("task-mcp", "2026-03-18T15:30:00.000Z"),
    sessionJob("task-other", "sess-other", "2026-03-18T15:35:00.000Z")
  ]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const payload = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env }).stdout);
  const ids = [payload.latestFinished?.id, ...payload.recent.map((job) => job.id)].filter(Boolean);
  assert.deepEqual(ids.sort(), ["task-mcp"]);
});

test("an untagged thread is visible but not silently resumable", () => {
  // Listing a job the user can then see and cancel is not the same as
  // continuing its conversation without being asked. Resume stays strict.
  const workspace = makeTempDir();
  seedState(workspace, [untaggedJob("task-mcp", "2026-03-18T15:30:00.000Z")]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const payload = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: workspace, env }).stdout);
  assert.equal(payload.available, false);
});

// result/cancel must honor the same default session scope as status, so an
// explicit id can never reach — or act on — another Claude session's job
// without an explicit --all.
test("result is scoped to the current session and needs --all to read another session's job", () => {
  const workspace = makeTempDir();
  seedState(workspace, [sessionJob("task-other", "sess-other", "2026-03-18T15:35:00.000Z")]);
  writeJobFile(workspace, "task-other", {
    id: "task-other",
    status: "completed",
    title: "Gemini Task",
    threadId: "thr_task-other",
    // The per-job file is the store, so the tag has to be here and not only in
    // the seeded index — without it this job is untagged rather than another
    // session's, which is a different case and no longer hidden.
    sessionId: "sess-other",
    result: { rawOutput: "Other session output." }
  });
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  const blocked = run("node", [SCRIPT, "result", "task-other"], { cwd: workspace, env });
  assert.notEqual(blocked.status, 0);
  // "No finished job found", not "No job found": the finished probe now returns
  // null so the active probe can answer, and the wording it falls through to says
  // which question was asked. Still hidden without --all, which is the point here.
  assert.match(blocked.stderr, /No finished job found for "task-other"/);

  const crossed = run("node", [SCRIPT, "result", "task-other", "--all"], { cwd: workspace, env });
  assert.equal(crossed.status, 0, crossed.stderr);
  assert.match(crossed.stdout, /Other session output\./);
});

test("cancel is scoped to the current session and will not target another session's job", () => {
  const workspace = makeTempDir();
  seedState(workspace, [
    {
      id: "task-other",
      status: "running",
      jobClass: "task",
      kindLabel: "rescue",
      title: "Gemini Task",
      sessionId: "sess-other",
      summary: "Other session task",
      createdAt: "2026-03-18T15:30:00.000Z",
      updatedAt: "2026-03-18T15:30:00.000Z"
    }
  ]);
  const env = { ...process.env, GEMINI_COMPANION_SESSION_ID: "sess-current" };

  // By id: the job belongs to another session, so it is not a candidate.
  const byId = run("node", [SCRIPT, "cancel", "task-other"], { cwd: workspace, env });
  assert.notEqual(byId.status, 0);
  // "No active job found": the finished-job branch added for a cancellable id
  // searches the SAME session-scoped list, so another session's job is still
  // invisible here — the message must not name it or reveal its status.
  assert.match(byId.stderr, /No active job found for "task-other"/);
  assert.doesNotMatch(byId.stderr, /running|Other session task/);

  // No id: the only active job belongs to another session, so there is nothing
  // in scope to cancel (it must NOT silently grab the other session's job).
  const noId = run("node", [SCRIPT, "cancel"], { cwd: workspace, env });
  assert.notEqual(noId.status, 0);
  assert.match(noId.stderr, /No active Gemini jobs to cancel/i);
});

// ---------------------------------------------------------------------------
// P1-4: stdin prompt safety (gemini engine never puts the prompt in argv)
// ---------------------------------------------------------------------------

test("gemini engine delivers a metacharacter-laden prompt via stdin, never argv", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  // Deliver the prompt over stdin so the OUTER test shell cannot reinterpret the
  // metacharacters; this exercises the same companion -> gemini stdin path used
  // in production (readStdinIfPiped -> runGeminiTurn input).
  const nastyPrompt = `fix 'a' "b" \`c\` x;y|z&w $(id) %PATH% && rm -rf / \n line2`;
  const result = run("node", [SCRIPT, "task"], { cwd: repo, env: buildEnv(binDir), input: nastyPrompt });

  assert.equal(result.status, 0, result.stderr);
  const { lastInvocation } = readFakeState(binDir);
  // The full prompt arrives verbatim on stdin...
  assert.equal(lastInvocation.prompt, nastyPrompt);
  // ...and never leaks into argv.
  assert.ok(!lastInvocation.args.includes(nastyPrompt));
  for (const fragment of ["rm -rf /", "$(id)", "|z&w", "`c`", "%PATH%"]) {
    assert.ok(
      !lastInvocation.args.some((arg) => String(arg).includes(fragment)),
      `argv must not contain prompt fragment: ${fragment}`
    );
  }
});

// Unlike the prompt, --model rides in argv, and the gemini `.cmd` shim runs
// under shell:true on Windows. A metacharacter-laden model id must be rejected
// before any spawn so it can never be reinterpreted by cmd.exe.
test("gemini engine rejects a shell-metacharacter --model and never reaches argv", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  // Spawn node by absolute path so the OUTER test shell (shell:true on Windows
  // for a bare "node") cannot itself split the payload before it reaches the
  // companion; we are asserting the companion's own argv hygiene.
  const payload = "flash & echo PWNED > %TEMP%\\gemini-pwned.txt & rem";
  const result = run(process.execPath, [SCRIPT, "task", "--model", payload, "diagnose"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid model id/i);

  // The fake gemini may answer a --version probe, but the injection payload must
  // never appear in any argv handed to the CLI.
  const statePath = path.join(binDir, "fake-gemini-state.json");
  if (fs.existsSync(statePath)) {
    const args = readFakeState(binDir).lastInvocation?.args ?? [];
    assert.ok(!args.some((arg) => String(arg).includes("PWNED")), "payload must never reach gemini argv");
  }
});

// A flag-like model id (leading hyphen) must also be rejected: passed as the
// value of `-m`, a string like `--yolo` could otherwise be re-parsed by the
// gemini binary as a separate flag (e.g. enabling write mode).
test("gemini engine rejects a flag-like --model that could inject a CLI flag", () => {
  const { repo, binDir } = setupRepo("task");
  commit(repo, "README.md", "hello\n");

  const result = run(process.execPath, [SCRIPT, "task", "--model", "--yolo", "diagnose"], { cwd: repo, env: buildEnv(binDir) });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid model id/i);
});

// ---------------------------------------------------------------------------
// P1-3: reasoning noise on stderr must not pollute the stdout JSON parse
// ---------------------------------------------------------------------------

test("review parses cleanly even when gemini writes reasoning noise to stderr", () => {
  const { repo, binDir } = setupRepo("review-noisy");
  commit(repo, "src/app.js", "export const value = items[0];\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(result.status, 0, result.stderr);
  // The structured verdict/finding parsed despite the stderr reasoning lines...
  assert.match(result.stdout, /Verdict: needs-attention/);
  assert.match(result.stdout, /Missing empty-state guard/);
  // ...and the reasoning is surfaced separately, not mixed into the JSON.
  assert.match(result.stdout, /Reasoning:/);
  // ...genuine reasoning survives the noise filter...
  assert.match(result.stdout, /Considering empty-state/);
  // ...including a real reasoning line that merely contains a bracketed [DEPnn]
  // token (the narrowed noise regex must not strip it)...
  assert.match(result.stdout, /Cross-checking \[DEP12\] handling/);
  // ...but the terminal-capability (true-color) warning and the genuine Node
  // deprecation preamble are filtered out of it.
  assert.doesNotMatch(result.stdout, /True color/i);
  assert.doesNotMatch(result.stdout, /DEP0190/);
});

// ---------------------------------------------------------------------------
// stop-review-gate hook
// ---------------------------------------------------------------------------

function runStopGate(cwd, env) {
  return run("node", [STOP_GATE_HOOK], { cwd, env, input: JSON.stringify({ cwd }) });
}

test("stop-gate stays silent and exits 0 when the gate is disabled", () => {
  const workspace = makeTempDir();
  seedState(workspace, [], { stopReviewGateEnabled: false });

  const result = runStopGate(workspace, envWithoutSession());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});

test("stop-gate proceeds without a warning when enabled but no write task completed", () => {
  const workspace = makeTempDir();
  seedState(
    workspace,
    [{ id: "review-1", status: "completed", jobClass: "review", kindLabel: "review", title: "Gemini Review" }],
    { stopReviewGateEnabled: true }
  );

  const result = runStopGate(workspace, envWithoutSession());
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(
    !("decision" in decision),
    'letting the stop through omits `decision`; the Stop schema rejects anything but "approve"/"block"'
  );
  assert.ok(!decision.systemMessage, "no skip warning when there is nothing to review");
});

test("stop-gate says so when it cannot read the job store", () => {
  // `listJobs` returns [] for a store it could not read, which is the same
  // answer it gives for a store with nothing in it — and an empty list is
  // exactly why this hook lets Stop through. A permissions problem or a
  // clobbered directory therefore disarmed the gate in silence. Failing open is
  // still right; being quiet about it is not.
  //
  // The store is made unreadable portably by putting a FILE where the jobs
  // directory belongs: readdir answers ENOTDIR on every platform, where a chmod
  // would do nothing on Windows.
  const workspace = makeTempDir();
  const stateFile = seedState(workspace, [], { stopReviewGateEnabled: true });
  fs.writeFileSync(path.join(path.dirname(stateFile), "jobs"), "not a directory", "utf8");

  const result = runStopGate(workspace, envWithoutSession());

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(!("decision" in decision), "fail open: an unreadable store must not trap the user at Stop");
  assert.match(
    decision.systemMessage ?? "",
    /job store could not be read/i,
    "an unreadable store is a skipped gate, and the skip has to be visible"
  );
  assert.match(result.stderr, /job store could not be read/i);
});

test("stop-gate is quiet in a workspace that has never run a job", () => {
  // The store's directory is created on first write, so its absence is the
  // ordinary state of a fresh workspace — not a store that could not be read.
  // Without that carve-out the unreadable-store warning above fires on every
  // Stop for anyone who has not used the plugin yet, which is the failure mode
  // of adding it. Nothing else in this file covers it: the neighbouring
  // no-warning test seeds a job, and seeding creates the directory.
  const workspace = makeTempDir();
  const stateFile = seedState(workspace, [], { stopReviewGateEnabled: true });
  assert.ok(
    !fs.existsSync(path.join(path.dirname(stateFile), "jobs")),
    "the premise: seeding no jobs must leave no jobs directory"
  );

  const result = runStopGate(workspace, envWithoutSession());

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(!("decision" in decision));
  assert.ok(!decision.systemMessage, "an unused workspace is not a broken one");
  assert.equal(result.stderr.trim(), "");
});

test("stop-gate fails OPEN with a visible warning when the review cannot run", () => {
  // A completed --write task arms the gate, but the review is forced to fail:
  // unavailable engines + a non-git workspace guarantee the companion errors,
  // so the hook must proceed (never trap the user) AND surface why.
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installUnavailableEngines(binDir);
  seedState(
    workspace,
    [{ id: "task-1", status: "completed", jobClass: "task", write: true, kindLabel: "rescue", title: "Gemini Task" }],
    { stopReviewGateEnabled: true }
  );

  const result = runStopGate(workspace, buildEnvUnavailable(binDir));
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(
    !("decision" in decision),
    "fail-open: never block on review failure, and never emit a decision the schema rejects"
  );
  assert.match(decision.systemMessage ?? "", /skipped/i);
  // The same warning is written to stderr as a belt-and-suspenders fallback.
  assert.match(result.stderr, /review gate skipped/i);
});

test("stop-gate consumes the mark when nothing is in scope, and says so if the base is unknown", () => {
  // Edits committed between the write task finishing and Stop firing leave a clean
  // tree, so `--scope working-tree` returns `{ empty: true, result: null }` with
  // exit 0. Leaving the mark unspent re-armed the gate on every later Stop, each
  // time failing open again. An empty answer is final: spend the mark. A job that
  // recorded no `baseHeadCommit` cannot be reviewed any other way, so the silence
  // is replaced by a visible warning rather than a pass.
  const { repo, binDir } = setupRepo("adversarial");
  commit(repo, "src/app.js", "export const value = 1;\n");
  seedState(
    repo,
    [{ id: "task-empty", status: "completed", jobClass: "task", write: true, kindLabel: "rescue", title: "Gemini Task" }],
    { stopReviewGateEnabled: true }
  );

  const result = runStopGate(repo, buildEnv(binDir));

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(!("decision" in decision), "fail open: a vacuous review must not trap the user at Stop");
  assert.match(decision.systemMessage ?? "", /not reviewed/i, "an unreviewable committed edit must be named, not passed in silence");

  const job = storedJobs(repo).find((entry) => entry.id === "task-empty");
  assert.ok(job, "the seeded write task is still in the store");
  assert.ok(job.gateReviewedAt, "an empty review is final: the mark must be spent so Stop stops re-arming");
});

test("stop-gate reviews edits the write task already committed, via its recorded base", () => {
  const { repo, binDir } = setupRepo("review-clean");
  commit(repo, "README.md", "seed\n");
  const base = run("git", ["rev-parse", "HEAD"], { cwd: repo }).stdout.trim();
  commit(repo, "src/app.js", "export const value = 1;\n");
  seedState(
    repo,
    [{ id: "task-committed", status: "completed", jobClass: "task", write: true, kindLabel: "rescue", title: "Gemini Task", baseHeadCommit: base }],
    { stopReviewGateEnabled: true }
  );

  const result = runStopGate(repo, buildEnv(binDir));

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.doesNotMatch(decision.systemMessage ?? "", /skipped|not reviewed/i, "the committed edit was in scope and must be reviewed");
  const job = storedJobs(repo).find((entry) => entry.id === "task-committed");
  assert.ok(job.gateReviewedAt, "a verdict was returned, so the mark is spent");
});

test("stop-gate does not consume the mark when the engine answered in prose", () => {
  // The other way to exit 0 with no verdict: the turn succeeds and the model
  // writes prose instead of the structured review. `result` is null while the
  // exit status stays 0, so the payload is truthy and carries nothing to act on.
  // Unlike the empty-scope case there IS an unreviewed change in the tree here,
  // which is exactly why the mark must survive.
  const { repo, binDir } = setupRepo("review-prose");
  commit(repo, "src/app.js", "export const value = items[0];" + String.fromCharCode(10));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;" + String.fromCharCode(10));
  seedState(
    repo,
    [{ id: "task-prose", status: "completed", jobClass: "task", write: true, kindLabel: "rescue", title: "Gemini Task" }],
    { stopReviewGateEnabled: true }
  );

  const result = runStopGate(repo, buildEnv(binDir));

  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.ok(!("decision" in decision), "fail open: an unparseable review must not trap the user at Stop");
  assert.match(decision.systemMessage ?? "", /skipped/i, "no verdict came back, so say the gate did not run");

  const job = storedJobs(repo).find((entry) => entry.id === "task-prose");
  assert.equal(
    job?.gateReviewedAt,
    undefined,
    "the change in the tree was never actually reviewed, so it must still arm the gate"
  );
});

test("the fixture PATH drops directories holding a real gemini or agy", () => {
  // A stand-in that merely goes first on PATH is only as isolated as the
  // resolution below it. Dropping the real installation's directory is what makes
  // "not available" mean not available, rather than "not available unless
  // something further down the PATH answers".
  const sep = process.platform === "win32" ? ";" : ":";
  const ext = process.platform === "win32" ? ".cmd" : "";

  const binDir = makeTempDir();
  const realish = makeTempDir();
  const innocent = makeTempDir();
  fs.writeFileSync(path.join(realish, `agy${ext}`), "");
  fs.writeFileSync(path.join(innocent, `ripgrep${ext}`), "");

  const built = pathWithoutRealEngines(binDir, [realish, innocent].join(sep)).split(sep);

  assert.equal(built[0], binDir, "the stand-in still goes first");
  assert.ok(!built.includes(realish), "a directory holding a real agy is dropped");
  assert.ok(built.includes(innocent), "everything else is kept, so node and git stay reachable");
});

test("the fixture env drops an inherited API key, which would outrank the stand-in credential", () => {
  // Same class of leak as the PATH one above, one layer further in: the key wins
  // over every stored credential, so a fixture that inherits one reports ready no
  // matter what the stand-in was told to be. It stayed hidden because CI exports
  // no key -- only a developer machine with one ever saw the red.
  const previous = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY
  };
  process.env.GEMINI_API_KEY = "AIza-inherited-from-the-shell";
  process.env.GOOGLE_API_KEY = "AIza-inherited-from-the-shell";

  try {
    const binDir = makeTempDir();
    const builders = [
      ["buildEnv", buildEnv(binDir)],
      ["buildEnvUnavailable", buildEnvUnavailable(binDir)],
      ["buildFailingAgyEnv", buildFailingAgyEnv(binDir)]
    ];
    for (const [name, env] of builders) {
      assert.equal(env.GEMINI_API_KEY, undefined, `${name} must not hand the child an inherited GEMINI_API_KEY`);
      assert.equal(env.GOOGLE_API_KEY, undefined, `${name} must not hand the child an inherited GOOGLE_API_KEY`);
      // Every builder must close PATH rather than merely go first on it: the
      // `--engine agy` tests run a stand-in that a real installation further
      // down the PATH can be resolved past, which spends a real turn.
      assert.equal(env.PATH, pathWithoutRealEngines(binDir), `${name} must drop directories holding a real engine`);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
