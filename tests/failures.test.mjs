import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyCliFailure } from "../plugins/gemini/scripts/lib/failures.mjs";
import { agyFloorRefusal } from "../plugins/gemini/scripts/lib/engine.mjs";

test("classifyCliFailure identifies auth failures", () => {
  const failure = classifyCliFailure({ stderr: "OAuth token expired. Run gemini to authenticate." });
  assert.equal(failure.category, "auth");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /authenticate/i);
});

// The two wordings below are one sentence apart and neither is derivable from
// the other, so both are pinned. Getting the split wrong is silent in each
// direction: call the per-minute limit durable and a recoverable review dies at
// attempt 1; call the spend cap transient and it burns three attempts reaching
// the same refusal.
test("classifyCliFailure identifies a durable spend cap as quota", () => {
  const failure = classifyCliFailure({
    stderr: "Your project has exceeded its monthly spending cap. Please go to AI Studio to manage your project spend cap."
  });
  assert.equal(failure.category, "quota");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /quota|billing|later/i);
});

test("classifyCliFailure treats the free-tier per-minute limit as a retryable rate limit", () => {
  // Google's verbatim wording. It says both `quota` and `billing`, which is why
  // neither word can be a durable-quota marker — see failures.mjs.
  const failure = classifyCliFailure({
    stderr: "429 RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details"
  });
  assert.equal(failure.category, "rate-limit");
  assert.equal(failure.retryable, true);
});

// Google names the period in the quota metric / limit id, and it puts that period
// AFTER the noun. An earlier draft matched `(daily|per.?day) (quota|limit)`, the
// wrong word order, so it never fired and every per-day refusal was retried three
// times at minutes per attempt. These two pin the word order in both directions.
test("classifyCliFailure treats a per-day quota id as durable quota", () => {
  const failure = classifyCliFailure({
    stderr:
      "429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'generate_content_free_tier_requests', " +
      "quota_id: GenerateRequestsPerDayPerProjectPerModel-FreeTier"
  });
  assert.equal(failure.category, "quota");
  assert.equal(failure.retryable, false);
});

test("classifyCliFailure treats a per-minute limit id as a retryable rate limit", () => {
  const failure = classifyCliFailure({
    stderr:
      "429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Generate Content API requests per minute' " +
      "and limit 'GenerateContent request limit per minute per project per region'"
  });
  assert.equal(failure.category, "rate-limit");
  assert.equal(failure.retryable, true);
});

// AGY words both horizons as one sentence and states the period only in its
// reset. Measured verbatim on 1.2.2 (hours) and 1.1.24 (seconds).
test("classifyCliFailure treats an AGY quota that resets in hours as durable quota", () => {
  const failure = classifyCliFailure({
    stderr: "API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h39m52s."
  });
  assert.equal(failure.category, "quota");
  assert.equal(failure.retryable, false);
  assert.doesNotMatch(failure.nextStep, /narrow the request/, "a smaller prompt does not refill a quota");
});

test("classifyCliFailure keeps an AGY quota that resets in seconds or minutes a rate limit", () => {
  for (const reset of ["58s", "4m10s", "30 minutes"]) {
    const failure = classifyCliFailure({
      stderr: `RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${reset}.`
    });
    assert.equal(failure.category, "rate-limit", reset);
  }
});

test("classifyCliFailure reads hours and days spelled out, not only the h/d suffix", () => {
  for (const reset of ["2 hours", "1hr", "3 days", "3d"]) {
    assert.equal(classifyCliFailure({ stderr: `429 Individual quota reached. Resets in ${reset}.` }).category, "quota", reset);
  }
});

// AGY 1.2.15 stopped retrying an exhausted plan quota that credits cannot cover
// and says so in one sentence with no quota, 429 or reset duration in it. Before
// the credits arm it read `unknown` bare and `rate-limit` under a
// RESOURCE_EXHAUSTED AGY_ERROR line, both retryable, so a refusal that cannot
// succeed was retried. The sentence is pinned from the changelog; a live
// emission was not observed, hence the two carriers.
test("classifyCliFailure treats AGY's credits-balance-too-low refusal as durable quota", () => {
  const sentence = "Your AI credits balance is too low to continue.";
  const carriers = {
    prose: sentence,
    "AGY_ERROR with a canonical RESOURCE_EXHAUSTED status": `AGY_ERROR: {"short_error":"${sentence}","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}`
  };
  for (const [label, stderr] of Object.entries(carriers)) {
    const failure = classifyCliFailure({ stderr, engine: "agy" });
    assert.equal(failure.category, "quota", label);
    assert.equal(failure.retryable, false, label);
  }
});

test("classifyCliFailure keeps a bare RESOURCE_EXHAUSTED retryable rather than unknown", () => {
  // No 429 in the text: without RESOURCE_EXHAUSTED in the rate-limit branch this
  // would fall past every category to `unknown`.
  const failure = classifyCliFailure({ stderr: "RESOURCE_EXHAUSTED: quota exceeded for project" });
  assert.equal(failure.category, "rate-limit");
  assert.equal(failure.retryable, true);
});

test("classifyCliFailure identifies 429 rate limits as retryable", () => {
  const failure = classifyCliFailure({ stderr: "429 Too Many Requests: rate limit exceeded" });
  assert.equal(failure.category, "rate-limit");
  assert.equal(failure.retryable, true);
  assert.match(failure.nextStep, /retry/i);
});

for (const signal of ["SIGTERM", "SIGKILL"]) {
  test(`explicit cancellation takes precedence over ${signal}`, () => {
    assert.equal(classifyCliFailure({ cancelled: true, signal }).category, "cancelled");
  });
}

test("classifyCliFailure identifies timeout failures", () => {
  const failure = classifyCliFailure({ error: Object.assign(new Error("spawn timed out"), { code: "ETIMEDOUT" }) });
  assert.equal(failure.category, "timeout");
  assert.equal(failure.retryable, true);
});

// Issue #153: the advice pointed away from the fix. Three runs were spent
// narrowing the scope, which the measurements showed does not help, before the
// budget itself turned out to be what was too small, and `--timeout`, the flag
// that raises it, was the one thing the message never named.
test("a timeout's next step names the flag that raises the budget", () => {
  const failure = classifyCliFailure({ error: Object.assign(new Error("spawn timed out"), { code: "ETIMEDOUT" }) });
  assert.match(failure.nextStep, /--timeout/, `the fix must be named: ${failure.nextStep}`);
});

// The real refusal, not a paraphrase: the classifier matches on its wording, so
// a test writing its own sentence would keep passing after the two drift apart.
// Found while reproducing #150 -- a queued background job did fail with the
// refusal as its summary, but filed under `unknown`, marked retryable, and
// advised "retry with a narrower prompt". A version floor is the one failure a
// retry provably cannot fix.
test("an AGY version refusal is not retryable, and says what does fix it", () => {
  for (const geminiUsable of [true, false]) {
    const message = agyFloorRefusal("1.0.3", { geminiUsable });
    const failure = classifyCliFailure({ error: new Error(message), errorMessage: message });

    assert.equal(failure.category, "engine-unsupported", `geminiUsable=${geminiUsable}`);
    assert.equal(failure.retryable, false, "the same request is refused identically until the binary changes");
    assert.match(failure.nextStep, /agy update/, failure.nextStep);
    assert.doesNotMatch(failure.nextStep, /narrower prompt/, "prompt size is not what was refused");
  }
});

// The ordering fence. When gemini has no usable credential either, the refusal
// explains why routing reached AGY at all -- and that sentence says
// "authenticate", which the `auth` arm matches. Measured: the auth pattern does
// fire on this variant and not on the other, so an arm placed after it would
// send a user whose AGY is merely old to `/gemini:setup`.
test("a version refusal that mentions authenticating is still a version refusal", () => {
  const message = agyFloorRefusal("1.0.3", { geminiUsable: false });
  assert.match(message, /authenticate/, "the premise of this test, not an assumption");

  const failure = classifyCliFailure({ error: new Error(message), errorMessage: message });
  assert.equal(failure.category, "engine-unsupported");
});

test("classifyCliFailure identifies model-unavailable failures", () => {
  const failure = classifyCliFailure({ stderr: "ModelNotFoundError: Requested entity was not found. code: 404" });
  assert.equal(failure.category, "model-unavailable");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /model/i);
});

// Verbatim wording from a live `agy --output-format json --model <bogus>` run on
// AGY 1.1.10. From 1.1.8 the ERROR envelope's `error` reaches the classifier,
// where previously AGY left stderr empty and this landed on "no-output".
test("classifyCliFailure identifies AGY's invalid model selection wording", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: 'invalid model selection (--model "definitely-not-a-real-model" --effort ""): model definitely-not-a-real-model is not recognized as a known model or custom model in settings',
    noOutput: true
  });
  assert.equal(failure.category, "model-unavailable");
  assert.equal(failure.retryable, false);
});

test("classifyCliFailure identifies empty output", () => {
  const failure = classifyCliFailure({ noOutput: true, status: 0, stdout: "", stderr: "" });
  assert.equal(failure.category, "no-output");
  assert.equal(failure.retryable, true);
});

test("classifyCliFailure identifies invalid JSON", () => {
  const failure = classifyCliFailure({ invalidJson: true, stdout: "not json" });
  assert.equal(failure.category, "invalid-json");
  assert.equal(failure.retryable, true);
});

test("classifyCliFailure marks AGY invalid --json-schema startup rejections non-retryable", () => {
  const stderr = 'Error: invalid --json-schema: failed to read schema file "/tmp/missing.json": no such file or directory\n';
  const failure = classifyCliFailure({ invalidJson: true, noOutput: true, status: 1, stderr });
  assert.equal(failure.category, "invalid-json");
  assert.equal(failure.retryable, false);
  assert.match(failure.detail ?? "", /invalid --json-schema/);
});

test("classifyCliFailure identifies transcript recovery failures", () => {
  assert.equal(classifyCliFailure({ transcriptReason: "no transcript file found" }).category, "transcript-missing");
  assert.equal(classifyCliFailure({ transcriptReason: "2 new dirs appeared; picked newest by mtime" }).category, "transcript-ambiguous");
});

// Driven by what an engine says, because that is the only way in now: the
// preflight that set a `promptTooLong` flag was deleted with the positional
// prompt path, so a flag-driven test would have pinned a caller that no longer
// exists.
test("classifyCliFailure identifies a prompt the model cannot accept", () => {
  const failure = classifyCliFailure({ stderr: "Error: prompt is too long for this model", engine: "agy" });
  assert.equal(failure.category, "prompt-too-long");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /shorten|narrow|split/i);
});

// Verbatim wording from a live AGY run. The exit status is 0 and stdout is
// empty, so without this rule the failure lands on "no-output" — which is marked
// retryable, and retrying a denied permission never succeeds.
test("classifyCliFailure identifies AGY headless tool-permission soft-denials", () => {
  const failure = classifyCliFailure({
    status: 0,
    stdout: "",
    stderr: 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.'
  });
  assert.equal(failure.category, "tool-permission-denied");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /allow-rule/i);
});

// The plugin removed --dangerously-skip-permissions in v0.16.0 and offers no way
// to reinstate it, so the advice must not tell a user to re-run with it — even
// though AGY's own message does, and the classifier still matches that wording.
test("the tool-permission next step does not name a flag the plugin cannot pass", () => {
  const failure = classifyCliFailure({ status: 0, stdout: "", stderr: "a tool was auto-denied" });
  assert.equal(failure.category, "tool-permission-denied");
  assert.doesNotMatch(failure.nextStep, /dangerously-skip-permissions/);
});

test("classifyCliFailure falls back to unknown", () => {
  const failure = classifyCliFailure({ stderr: "unexpected failure shape" });
  assert.equal(failure.category, "unknown");
  assert.equal(failure.retryable, true);
});

test("classifyCliFailure does not treat transport words in model prose as transport failures", () => {
  const failure = classifyCliFailure({
    status: 1,
    stdout: "The code returns a 429 and hits a rate limit under load.",
    stderr: ""
  });
  assert.notEqual(failure.category, "rate-limit");
});

// Verbatim from a live gemini 0.54.4 run on 2026-08-12 (`gemini -p "say OK"`
// against an account whose consumer access ended): HTTP 400, exit 1, no tokens
// spent. It classified as `unknown`, whose next step is "retry with a narrower
// prompt" — advice that cannot fix a rejected credential. The pattern it missed
// is word order: Google says "API key not valid", the classifier had "invalid
// api key".
test("Google's own API-key rejection classifies as auth, not unknown", () => {
  const stderr =
    'Error when talking to Gemini API _ApiError: {"error":{"message":"{\n  \\"error\\": {\n    ' +
    '\\"code\\": 400,\n    \\"message\\": \\"API key not valid. Please pass a valid API key.\\",\n    ' +
    '\\"status\\": \\"INVALID_ARGUMENT\\",\n    \\"details\\": [\n      {\n        ' +
    '\\"@type\\": \\"type.googleapis.com/google.rpc.ErrorInfo\\",\n        \\"reason\\": \\"API_KEY_INVALID\\"\n' +
    '      }\n    ]\n  }\n}\n","code":400,"status":"Bad Request"}}';
  const failure = classifyCliFailure({ engine: "gemini", status: 1, stdout: "", stderr });

  assert.equal(failure.category, "auth");
  assert.match(failure.nextStep, /gemini/, "the next step must point at re-authenticating");
  assert.doesNotMatch(failure.nextStep, /narrower prompt/);
});

// The status Google returns for a rejected key is also what it returns for a
// malformed request, including a bad --model id. Auth is tested before the model
// check, so matching the status rather than the key wording would swallow it.
test("a bad model id is still a model failure, not an auth failure", () => {
  const failure = classifyCliFailure({
    engine: "gemini",
    status: 1,
    stdout: "",
    stderr: '{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"models/nope-1.0 is not found or not supported"}}'
  });

  assert.notEqual(failure.category, "auth");
});

// These strings were written when AGY was the unreliable engine, and they all sent
// the user one way: to gemini. Field note gi-2026-08-24-b7c1 is the first recorded
// case of the reverse -- gemini stalling on a diff AGY answered in about 25 seconds
// -- and the plugin had nothing to say to that user beyond "retry or shrink it".
// A condition either engine can produce must not name only one of them.
test("advice for a failure either engine can hit names both engines", () => {
  const cases = [
    ["timeout", { code: "ETIMEDOUT" }],
    ["no-output", { stdout: "", stderr: "", exitCode: 0 }]
  ];
  for (const [expected, data] of cases) {
    const failure = classifyCliFailure(data);
    assert.equal(failure.category, expected);
    assert.match(failure.nextStep, /--engine agy/, `${expected} must offer AGY`);
    assert.match(failure.nextStep, /--engine gemini/, `${expected} must offer gemini`);
  }
});

// The other half of the same rule, and the reason this is not a blanket "always name
// both": transcript recovery is a mechanism only AGY has, and its brain directory is
// only AGY's to initialize. Advice that named gemini as an alternative for these
// would be describing a condition gemini cannot be in. Pinned so a later pass at
// symmetry does not flatten a real asymmetry into a false one.
test("advice for an AGY-only condition stays AGY-only", () => {
  for (const reason of ["brain root missing", "ambiguous conversation match"]) {
    const failure = classifyCliFailure({ transcriptReason: reason });
    assert.match(failure.category, /^transcript-/, `${reason} classifies as a transcript failure`);
    assert.doesNotMatch(failure.nextStep, /--engine agy/, "AGY is already the engine that failed");
    // Asserting only the absence let the asymmetry be deleted rather than kept: drop
    // the gemini alternative and nothing here noticed. The escape hatch is the point.
    assert.match(failure.nextStep, /--engine gemini/, "the way out is still offered");
  }
});

// An earlier attempt at this rewrote the default to describe AGY argv handling,
// on the assumption that the argv cases reach it. They never did, and now there
// are no argv cases at all: the traffic here is the text-matched arm --
// `context length`, `token limit` -- a model's context window, most often
// gemini's. Those users were handed a paragraph about AGY versions. What is
// pinned is that this default names no engine at all.
test("the default prompt-too-long advice belongs to no engine", () => {
  const failure = classifyCliFailure({ stderr: "Error: context length exceeded for the model" });
  assert.equal(failure.category, "prompt-too-long");
  assert.doesNotMatch(failure.nextStep, /--engine/, "a context window is not an engine's fault");
  assert.match(failure.nextStep, /scope|split/i, "and the remedy is to send less");
});

// ---------------------------------------------------------------------------
// `detail` carries the engine's own words. `summary` and `nextStep` are chosen
// from a fixed table keyed by category, so neither can name anything specific to
// the run — the model that was rejected, the ids that would have worked, when a
// limit resets. Before this field the engine's message was read by the
// classifier and then discarded. (#141)
// ---------------------------------------------------------------------------

test("classifyCliFailure keeps the engine's own message as detail", () => {
  const said = 'invalid model selection (--model "gemini-3-pro" --effort ""): model gemini-3-pro is not recognized\nAvailable models:\n  Gemini 3.1 Pro (High)';
  const failure = classifyCliFailure({ engine: "agy", status: 1, stdout: said, stderr: said, detail: said });
  assert.equal(failure.category, "model-unavailable");
  assert.equal(failure.detail, said);
  // The specifics live only in detail: the table-driven fields cannot carry them.
  assert.ok(!failure.summary.includes("gemini-3-pro"));
  assert.ok(!failure.nextStep.includes("Gemini 3.1 Pro"));
});

test("classifyCliFailure reports no detail as null rather than an empty string", () => {
  assert.equal(classifyCliFailure({ stderr: "429 Too Many Requests" }).detail, null);
  assert.equal(classifyCliFailure({ stderr: "429 Too Many Requests", detail: "   " }).detail, null);
});

test("classifyCliFailure caps a runaway detail instead of storing it whole", () => {
  // Engine output, not a fixed string, and it is written to job records on disk.
  const failure = classifyCliFailure({ stderr: "boom", detail: "x".repeat(5000) });
  assert.ok(failure.detail.length < 2200, `detail was ${failure.detail.length} characters`);
  assert.match(failure.detail, /truncated; 5000 characters total/);
});

test("a failure that is re-normalized does not lose its detail", () => {
  // Job records are stored and re-read, and an already-classified failure takes
  // the explicitFailure path rather than the text matchers.
  const first = classifyCliFailure({ stderr: "boom", detail: "the engine said this" });
  const second = classifyCliFailure({ failure: first });
  assert.equal(second.detail, "the engine said this");
  assert.equal(second.category, first.category);
});

// Review finding on #144. A stored failure is re-normalized every time a job
// record is read back, and the first version appended the marker AFTER slicing
// to the full budget — so the result exceeded the cap, the second pass sliced the
// marker off, and the replacement reported the truncated length. The original
// size was lost and another 37 characters of real message with it. The
// re-normalization test above uses a 20-character detail, so it cannot see this.
test("truncating an already-truncated detail is a no-op, and keeps the real total", () => {
  const once = classifyCliFailure({ stderr: "boom", detail: "x".repeat(5000) });
  const twice = classifyCliFailure({ failure: once });
  assert.equal(twice.detail, once.detail, "a second pass must not re-truncate");
  assert.match(twice.detail, /truncated; 5000 characters total/, "the engine's real size, not the truncated one");
  assert.ok(once.detail.length <= 2000, `marker must fit inside the cap, got ${once.detail.length}`);
});

// AGY 1.2.6 added `AGY_ERROR: {...}` on stderr, whose `status` carries gRPC
// canonical names. `Aborted` means a concurrency or transaction abort; the
// cancelled arm matches `aborted`, so it was filed as a user cancellation and
// the auth and quota arms below never ran.
//
// The cases below split three ways on purpose, because an earlier draft that
// removed the whole line regressed two of them: a recognised status is answered
// directly, an unrecognised one is left completely alone (its text is often the
// only classifiable thing present), and only the `aborted` value is blanked out.
const agyErrorLine = (status, extra = "") =>
  `AGY_ERROR: {"status":"${status}","code":10,"retryable":false,"error_id":"e-7"${extra}}`;

test("an AGY_ERROR status of Aborted is not a cancellation", () => {
  const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: agyErrorLine("Aborted") });
  assert.notEqual(failure.category, "cancelled", "gRPC ABORTED is a transaction abort, not a user cancel");
  assert.equal(failure.category, "unknown");
});

test("the wire spelling ABORTED is caught too", () => {
  const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: agyErrorLine("ABORTED") });
  assert.notEqual(failure.category, "cancelled");
});

test("an AGY_ERROR status of Canceled is still a cancellation", () => {
  for (const status of ["Canceled", "Cancelled", "CANCELED"]) {
    const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: agyErrorLine(status) });
    assert.equal(failure.category, "cancelled", `${status} must stay a cancellation`);
  }
});

test("an AGY_ERROR status of Unauthenticated is still an auth failure", () => {
  // Reached today through the `unauth` substring in the auth arm.
  const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: agyErrorLine("Unauthenticated") });
  assert.equal(failure.category, "auth");
});

// The prose arm is the fence this change deliberately left standing: `aborted`
// has been in the cancelled matcher since failures.mjs was created, with no
// recorded reason, so only the value inside the structured line was taken away.
test("the word aborted in engine prose is still a cancellation", () => {
  const failure = classifyCliFailure({ engine: "agy", status: 1, stderr: "the operation was aborted by the user" });
  assert.equal(failure.category, "cancelled");
});

// Review finding on the first draft. It removed any line that carried a status
// at all, so a status this plugin does not map took the rest of the line with
// it — including the only text that could be classified. That turned a durable
// quota refusal (not retryable, "wait for quota reset") into a retryable
// `unknown` told to narrow the prompt, undoing 20980ed.
test("an unmapped status does not cost the line its text", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 3,
    stderr: `AGY_ERROR: {"status":"Internal","short_error":"Individual quota reached. Resets in 2h39m52s."}`
  });
  assert.equal(failure.category, "quota");
  assert.equal(failure.retryable, false, "a reset hours away must not be retried");
});

// Same draft, same cause. The arms match the wire spelling case-insensitively,
// so removing the line threw away a classification that exists today.
test("an unmapped status in wire spelling keeps the classification it has", () => {
  const cases = [
    [`AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":8}`, "rate-limit"],
    [`AGY_ERROR: {"status":"NOT_FOUND","code":5}`, "model-unavailable"]
  ];
  for (const [stderr, expected] of cases) {
    assert.equal(classifyCliFailure({ engine: "agy", status: 3, stderr }).category, expected, stderr);
  }
});

// Blanking the value rather than the line is what makes this possible: the
// misleading token goes, everything beside it on the same line stays.
test("Aborted beside a quota message reaches the quota arm", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 3,
    stderr: `AGY_ERROR: {"status":"Aborted","short_error":"Individual quota reached. Resets in 2h39m52s."}`
  });
  assert.equal(failure.category, "quota");
});

test("the short_error fallback keeps its text, because it is the only description", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 3,
    stderr: `AGY_ERROR: {"short_error":"OAuth token expired, run /login to authenticate"}`
  });
  assert.equal(failure.category, "auth", "a line with no status must not be touched");
});

test("a second AGY_ERROR line cannot smuggle Aborted back into the cancelled arm", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 3,
    stderr: `${agyErrorLine("Internal")}\n${agyErrorLine("Aborted")}`
  });
  assert.notEqual(failure.category, "cancelled");
});

test("a matching but unparseable AGY_ERROR line is left in the prose", () => {
  // Distinct from a line with no closing brace, which never matches at all.
  const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: `AGY_ERROR: {not: json}` });
  assert.equal(failure.category, "unknown");
});

test("an AGY_ERROR line with no closing brace changes nothing", () => {
  const failure = classifyCliFailure({ engine: "agy", status: 3, stderr: "AGY_ERROR: {not json at all" });
  assert.equal(failure.category, "unknown");
});

test("AGY policy-denied write/read errors classify as tool-permission-denied ahead of auth", () => {
  const failure = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "Permission denied for write_file(/etc/passwd) by policy"
  });
  assert.equal(failure.category, "tool-permission-denied");
  assert.equal(failure.retryable, false);
  assert.doesNotMatch(failure.nextStep, /authenticate/i);

  const generic403 = classifyCliFailure({
    engine: "gemini",
    status: 1,
    stderr: "HTTP 403 Permission denied from API backend"
  });
  assert.equal(generic403.category, "auth");

  const timedOutMixed = classifyCliFailure({
    engine: "agy",
    status: 1,
    signal: "SIGTERM",
    code: "ETIMEDOUT",
    structuredError: "Permission denied for write_file(x.txt) by policy"
  });
  assert.equal(timedOutMixed.category, "timeout");

  const quotaMixed = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "Permission denied for write_file(x.txt) by policy\nIndividual quota reached. Resets in 2h0m0s."
  });
  assert.equal(quotaMixed.category, "quota");

  const rateMixed = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "Permission denied for write_file(x.txt) by policy\n429 RESOURCE_EXHAUSTED"
  });
  assert.equal(rateMixed.category, "rate-limit");

  const osEacces = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "Error: EACCES: permission denied, open '/tmp/locked.txt'"
  });
  assert.equal(osEacces.category, "unknown");
  assert.equal(osEacces.retryable, false);

  const osEperm = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "EPERM: operation not permitted, open 'D:\\locked.txt'"
  });
  assert.equal(osEperm.category, "unknown");
  assert.equal(osEperm.retryable, false);

  const spawnEacces = classifyCliFailure({
    engine: "agy",
    status: 1,
    stderr: "spawn agy.exe EACCES"
  });
  assert.equal(spawnEacces.category, "unknown");
  assert.equal(spawnEacces.retryable, false);

  const structEacces = classifyCliFailure({
    engine: "agy",
    error: Object.assign(new Error("forbidden"), { code: "EACCES" })
  });
  assert.equal(structEacces.category, "unknown");
  assert.equal(structEacces.retryable, false);

  assert.equal(classifyCliFailure({ code: "ENOBUFS" }).category, "unknown");
  assert.equal(classifyCliFailure({ code: "ENOBUFS" }).retryable, false);
  const enobufsWithSigterm = classifyCliFailure({
    engine: "agy",
    status: null,
    signal: "SIGTERM",
    error: Object.assign(new Error("spawnSync agy ENOBUFS"), { code: "ENOBUFS" })
  });
  assert.equal(enobufsWithSigterm.category, "unknown");
  assert.equal(enobufsWithSigterm.retryable, false);
  assert.match(enobufsWithSigterm.summary, /ENOBUFS/);
  assert.equal(classifyCliFailure({ signal: "SIGABRT" }).category, "unknown");
  assert.equal(
    classifyCliFailure({ signal: "SIGTERM", stderr: 'AGY_ERROR: {"status":"Unauthenticated","code":16}' }).category,
    "timeout"
  );

  const truncatedPolicyFlag = classifyCliFailure({
    engine: "agy",
    status: 1,
    structuredError: "short truncated message...",
    policyDenied: true
  });
  assert.equal(truncatedPolicyFlag.category, "tool-permission-denied");
});

// AGY 1.5.20: resuming an id AGY no longer has exits 1 with this line instead of
// opening a new conversation (reproduced live; field note gi-2026-12-01-c7e1).
// `agy conversations clean` (1.5.19) can delete threads the plugin still tracks.
// It used to land on `unknown`, which is retryable and advises a narrower prompt;
// neither helps, only dropping --resume does.
test("classifyCliFailure files a vanished AGY conversation as non-retryable", () => {
  const failure = classifyCliFailure({
    stderr: 'error: conversation "00000000-0000-4000-8000-00000000dead" not found\n',
    status: 1
  });
  assert.equal(failure.category, "conversation-not-found");
  assert.equal(failure.retryable, false);
  assert.match(failure.nextStep, /without --resume|fresh/i);
});

// Fence for the arm above: a missing *model* has its own category and must not
// be pulled into the conversation one.
test("classifyCliFailure keeps a missing model out of conversation-not-found", () => {
  const failure = classifyCliFailure({ stderr: "ModelNotFoundError: model gemini-x not found", status: 1 });
  assert.equal(failure.category, "model-unavailable");
});

// AGY 1.5.17 wording for an empty prepaid wallet (from its changelog; not yet
// seen live). Account state, so durable like the AI-credits sentence.
test("classifyCliFailure files an empty prepaid wallet as quota", () => {
  const failure = classifyCliFailure({
    stderr: "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
    status: 1
  });
  assert.equal(failure.category, "quota");
  assert.equal(failure.retryable, false);
});
