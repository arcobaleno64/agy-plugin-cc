import assert from "node:assert/strict";
import test from "node:test";

import { createAgyStreamReader, readAgyStream } from "../plugins/gemini/scripts/lib/agy-stream.mjs";

// Captured verbatim from AGY 1.1.12 answering "Count from 1 to 40, one number
// per line, nothing else." Kept as-is rather than hand-written, so a change in
// the upstream shape shows up here as a failure rather than as a reader that
// silently returns nothing.
const CONV = "44d667f8-dcda-4c7b-86ef-87a19f484dcd";
const MEASURED_STREAM = [
  `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"C:\\\\tmp","tools":["ask_permission"],"permission_mode":"default"}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":0,"state":"DONE","step_type":"user_input"}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"DONE","step_type":"unknown","duration_seconds":0.0019596}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"1\\n2\\n3"}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"\\n","usage":{"output_tokens":246}}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":3,"state":"DONE","step_type":"checkpoint","duration_seconds":0.6089184}}`,
  `{"event":"result","result":{"conversation_id":"${CONV}","status":"SUCCESS","response":"1\\n2\\n3\\n","duration_seconds":4.15,"num_turns":1,"usage":{"total_tokens":14301}}}`
].join("\n");

test("concatenated agent_response deltas reproduce the final response", () => {
  const reader = readAgyStream(MEASURED_STREAM);
  assert.equal(reader.partialText(), reader.envelope().response);
});

test("the terminal envelope is exposed as the engine returned it", () => {
  const envelope = readAgyStream(MEASURED_STREAM).envelope();
  assert.equal(envelope.status, "SUCCESS");
  assert.equal(envelope.usage.total_tokens, 14301);
});

test("the conversation id is picked up even before the result arrives", () => {
  const reader = createAgyStreamReader();
  reader.accept(MEASURED_STREAM.split("\n")[0]);
  assert.equal(reader.state.conversationId, CONV);
});

test("a metadata-only result preserves its envelope and conversation id without denial telemetry", () => {
  const result = { conversation_id: CONV, status: "ERROR" };
  const reader = readAgyStream(JSON.stringify({ event: "result", result }));
  assert.equal(reader.state.conversationId, CONV);
  assert.deepEqual(reader.envelope(), result);
  assert.equal(reader.resultObserved(), false);
});

test("a delta on a step that is not agent_response is never treated as answer text", () => {
  // The failure this guards against is silent corruption of the one output the
  // reader exists to preserve.
  const reader = readAgyStream(
    [
      `{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"tool_call","text_delta":"rm -rf /"}}`,
      `{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"real answer"}}`
    ].join("\n")
  );
  assert.equal(reader.partialText(), "real answer");
});

test("a stream cut off mid-answer keeps what was written", () => {
  // Everything up to and including the first agent_response delta, then nothing:
  // the shape of a run killed by a timeout.
  const truncated = MEASURED_STREAM.split("\n").slice(0, 4).join("\n");
  const reader = readAgyStream(truncated);
  assert.equal(reader.partialText(), "1\n2\n3");
  assert.equal(reader.envelope(), null, "no terminal envelope arrived");
  assert.match(reader.progressLabel(), /agent_response/);
});

test("an unparseable line is counted, not thrown on", () => {
  const reader = readAgyStream(`not json at all\n${MEASURED_STREAM}`);
  assert.equal(reader.state.unparsedLines, 1);
  assert.equal(reader.partialText(), "1\n2\n3\n", "the rest of the stream still parses");
});

test("an unrecognised event type does not stop the run", () => {
  const reader = readAgyStream(
    [
      `{"event":"something_upstream_added_later","payload":{"whatever":1}}`,
      `{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"agent_response","text_delta":"ok"}}`
    ].join("\n")
  );
  assert.equal(reader.partialText(), "ok");
  assert.equal(reader.state.unknownEvents.get("something_upstream_added_later"), 1);
});

test("a read-only slash command emits no steps and no text", () => {
  const reader = readAgyStream(
    [
      `{"event":"command_result","command":{"name":"usage","data":{}}}`,
      `{"event":"result","result":{"conversation_id":"","status":"SUCCESS","response":"98%"}}`
    ].join("\n")
  );
  assert.equal(reader.partialText(), "");
  assert.equal(reader.envelope().status, "SUCCESS");
});

test("progress is reportable before anything has been answered", () => {
  const reader = readAgyStream(MEASURED_STREAM.split("\n").slice(0, 2).join("\n"));
  assert.match(reader.progressLabel(), /step 0 user_input/);
});

test("an empty stream reports that nothing arrived rather than failing", () => {
  const reader = readAgyStream("");
  assert.equal(reader.partialText(), "");
  assert.equal(reader.envelope(), null);
  assert.equal(reader.progressLabel(), "no output received");
});

test("CRLF line endings parse identically", () => {
  const reader = readAgyStream(MEASURED_STREAM.replace(/\n(?={")/g, "\r\n"));
  assert.equal(reader.partialText(), "1\n2\n3\n");
});

// --- through the real turn path ---------------------------------------------

import { DEFAULT_REVIEW_SCHEMA, runGeminiTurn } from "../plugins/gemini/scripts/lib/gemini.mjs";

function agyEngine(version) {
  return () => ({ engine: "agy", binary: "/fake/agy.exe", version });
}

function stubRun({ stdout = "", stderr = "", status = 0, ...rest } = {}) {
  const calls = [];
  const fn = (binary, args, opts) => {
    calls.push({ binary, args, opts });
    return { stdout, stderr, status, ...rest };
  };
  fn.calls = calls;
  return fn;
}

test("an unverified AGY write resume refusal gives actionable options", async () => {
  const runCommandFn = stubRun();

  await assert.rejects(
    runGeminiTurn("/repo", { prompt: "continue", resumeLast: true, write: true }, {
      runCommandFn,
      detectEngineFn: agyEngine("1.5.16")
    }),
    (error) => {
      assert.match(error.message, /Refusing to resume a write-capable AGY conversation/);
      assert.match(error.message, /fresh .*--write/i);
      assert.match(error.message, /resume once without --write/i);
      assert.doesNotMatch(error.message, /allowUnverifiedResumeWorkspace/);
      return true;
    }
  );
  assert.equal(runCommandFn.calls.length, 0);
});

function outputFormatOf(call) {
  const at = call.args.indexOf("--output-format");
  return at === -1 ? null : call.args[at + 1];
}

// stream-json used to be gated at 1.1.12, the version it was measured on, with
// plain json below it. The declared AGY floor is that same version, so there is
// no "below it" any more: every supported AGY is asked for stream-json.
test("every supported AGY is asked for stream-json", async () => {
  for (const version of ["1.1.12", "1.1.24"]) {
    const runCommandFn = stubRun({ stdout: MEASURED_STREAM });
    await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
      runCommandFn,
      detectEngineFn: agyEngine(version)
    });
    assert.equal(outputFormatOf(runCommandFn.calls[0]), "stream-json", `AGY ${version}`);
  }
});

// A plain (non-stream) envelope still parses: the parser reads what actually
// arrived rather than trusting the flag, which is what keeps an engine that
// ignores --output-format from silently producing nothing.
test("a plain json envelope still parses when that is what arrives", async () => {
  const envelope = { conversation_id: "c", status: "SUCCESS", response: "done", num_turns: 1 };
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: `${JSON.stringify(envelope)}\n` }),
    detectEngineFn: agyEngine("1.1.24")
  });
  assert.equal(result.finalMessage, "done");
  assert.equal(result.failure ?? null, null);
});

test("a successful stream-json turn reads the response from its final event", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: MEASURED_STREAM }),
    detectEngineFn: agyEngine("1.1.12")
  });
  assert.equal(result.status, 0);
  assert.equal(result.finalMessage, "1\n2\n3");
  assert.equal(result.threadId, CONV);
  assert.equal(result.failure ?? null, null);
});

test("a print-timeout that empties the envelope still returns what was written", async () => {
  // The exact failure this whole change exists for: AGY's own timeout emits a
  // well-formed envelope whose response is empty, so every earlier path reported
  // nothing at all despite the deltas having already arrived.
  const timedOut = [
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"half an answer"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"timeout waiting for response","usage":{"output_tokens":31622}}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: timedOut, status: 1 }),
    detectEngineFn: agyEngine("1.1.12")
  });

  assert.equal(result.finalMessage, "half an answer", "the salvaged text is the output");
  assert.ok(result.failure, "and it is still reported as a failure, because it is partial");
  assert.notEqual(result.status, 0, "a cut-off run must never pass for a complete one");
});

test("salvaged text never overrides a response the envelope actually carried", async () => {
  const both = [
    `{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"agent_response","text_delta":"deltas"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"SUCCESS","response":"authoritative","num_turns":1}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: both }),
    detectEngineFn: agyEngine("1.1.12")
  });
  assert.equal(result.finalMessage, "authoritative");
});

test("a single-line json envelope is not mistaken for a one-event stream", () => {
  const envelope = { conversation_id: "c", status: "SUCCESS", response: "hi" };
  const reader = readAgyStream(`${JSON.stringify(envelope)}\n`);
  assert.equal(reader.looksLikeStream(), false);
  assert.equal(reader.envelope(), null, "it carries no `event` key, so it is not a stream event");
});

test("a real stream is recognised as one", () => {
  assert.equal(readAgyStream(MEASURED_STREAM).looksLikeStream(), true);
});

test("a timed-out run says how far it got, not just that it timed out", async () => {
  // The case that started this: the timeout landed before any answer was
  // written, so there is no text to salvage — but "reached step 2 tool_call"
  // is the difference between a report and a shrug.
  const beforeAnswering = [
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":2,"state":"ACTIVE","step_type":"tool_call"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"timeout waiting for response"}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: beforeAnswering, status: 1 }),
    detectEngineFn: agyEngine("1.1.12")
  });

  assert.ok(result.failure, "still a failure");
  assert.match(result.failure.summary, /reached step 2 tool_call/);
  assert.doesNotMatch(result.failure.summary, /partial output preserved/, "there was none to preserve");
});

test("when partial output survives, the summary says so", async () => {
  const withText = [
    `{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"half"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"timeout"}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: withText, status: 1 }),
    detectEngineFn: agyEngine("1.1.12")
  });

  assert.match(result.failure.summary, /partial output preserved/);
  assert.equal(result.finalMessage, "half");
});

test("a successful run's summary is not annotated", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: MEASURED_STREAM }),
    detectEngineFn: agyEngine("1.1.12")
  });
  assert.equal(result.failure ?? null, null, "nothing to annotate on success");
});

test("a SUCCESS envelope with an empty response does not let salvaged text pass for success", async () => {
  // The envelope is the authority on completeness. If it claims SUCCESS but
  // carries no response, the deltas are all there is — and there is no way to
  // know whether they are the whole answer. Returning them is right; calling
  // the run successful is not.
  const emptySuccess = [
    `{"event":"step_update","step_update":{"step_index":0,"state":"ACTIVE","step_type":"agent_response","text_delta":"maybe all of it, maybe not"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"SUCCESS","response":"","num_turns":1}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: emptySuccess, status: 0 }),
    detectEngineFn: agyEngine("1.1.12")
  });

  assert.equal(result.finalMessage, "maybe all of it, maybe not", "the text is still handed over");
  assert.ok(result.failure, "but completeness was never established, so this is not success");
  assert.notEqual(result.status, 0);
});

// --- AGY 1.1.28+: an expired print timeout exits 0 with a SUCCESS envelope ----
//
// The stderr line and the empty-response stream are captured from AGY 1.2.2
// (2026-09-14, `--print-timeout 12s`, timeout landed before any answer text).
// The SUCCESS-with-text shape is not measured: it is what the stderr line's
// "returning partial output" promises, and it is the case that would otherwise
// pass for a complete answer.

const PRINT_TIMEOUT_STDERR = "[agy] print timeout after 12s with turn in progress; returning partial output\n";
const CUT_CONV = "5f0ddadc-71df-4481-bce9-47e39ff85d9f";

function cutOffSuccess(response, { answeredStep = null } = {}) {
  return [
    `{"event":"init","conversation_id":"${CUT_CONV}","init":{"cwd":"C:\\\\repo","tools":["view_file"]}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CUT_CONV}","step_index":0,"state":"DONE","step_type":"user_input"}}`,
    ...(answeredStep
      ? [`{"event":"step_update","step_update":{"conversation_id":"${CUT_CONV}","step_index":1,"state":"${answeredStep}","step_type":"agent_response","text_delta":${JSON.stringify(response)}}}`]
      : []),
    `{"event":"result","result":{"conversation_id":"${CUT_CONV}","status":"SUCCESS","response":${JSON.stringify(response)},"duration_seconds":0,"num_turns":1,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}}`
  ].join("\n");
}

test("a SUCCESS envelope from a turn AGY says it cut off is not a success", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess("The keeper climbed the stairs and"), stderr: PRINT_TIMEOUT_STDERR, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.notEqual(result.status, 0, "exit 0 and SUCCESS do not outrank AGY's own 'turn in progress'");
  assert.equal(result.partial, true);
  assert.equal(result.finalMessage, "The keeper climbed the stairs and", "what was written is still handed over");
  assert.equal(result.failure.category, "timeout");
  assert.match(result.failure.summary, /partial output preserved/);
});

test("a cut-off review is partial, not a finished review", async () => {
  const findings = JSON.stringify({ verdict: "approve", summary: "s", findings: [], next_steps: [] });
  const result = await runGeminiReview("/repo", { prompt: "review this", engine: "agy" }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess(findings), stderr: PRINT_TIMEOUT_STDERR, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.equal(result.partial, true);
  assert.ok(result.failure, "an approve verdict from a turn that never finished is not an approval");
  assert.equal(result.reviewJson?.verdict, "approve", "but the review it wrote is kept, not dropped");
});

test("a cut-off turn whose response block finished is a timeout that points at the text, not at a retry", async () => {
  // AGY can finish an answer block and keep working (gi-2026-08-17-b2d9), so a
  // turn "in progress" may already hold a whole answer. It is still not called
  // a success; it gets the same read-before-retrying advice as the pre-1.1.28
  // ERROR shape (gi-2026-08-17-c4a1).
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess("the whole answer", { answeredStep: "DONE" }), stderr: PRINT_TIMEOUT_STDERR, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.partial, true);
  assert.equal(result.failure.category, "timeout");
  assert.match(result.failure.summary, /the recovered response block is complete/);
  assert.match(result.failure.nextStep, /Read the recovered response below/);
});

test("the measured 1.2.2 print timeout with nothing written is a timeout", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess(""), stderr: PRINT_TIMEOUT_STDERR, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.partial, false);
  assert.equal(result.failure.category, "timeout");
});

test("AGY's print-timeout status lines are not reported as reasoning", async () => {
  const measuredStderr = `${PRINT_TIMEOUT_STDERR}terminating 1 background task(s) on exit\n`;
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess(""), stderr: measuredStderr, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.equal(result.reasoningSummary, null);
  assert.equal(result.failure.category, "timeout", "the timeout is still what the failure says");
  assert.equal(result.stderr, measuredStderr, "and the lines are still there verbatim");
});

test("a real stderr line next to AGY's status lines still surfaces as reasoning", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess(""), stderr: `warning: something the user should see\n${PRINT_TIMEOUT_STDERR}`, status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.equal(result.reasoningSummary, "warning: something the user should see");
});

test("a finished turn is still a success when only its background tasks were cut off", async () => {
  // This line was seen on 1.2.2 next to the print-timeout line, not alone. That a
  // finished answer whose background tasks outlive the timeout prints it without
  // "turn in progress" is an assumption from the 1.1.28 notes, not a measurement;
  // this pins what the plugin does under that assumption.
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: cutOffSuccess("the whole answer"), stderr: "terminating 1 background task(s) on exit\n", status: 0 }),
    detectEngineFn: agyEngine("1.2.2")
  });

  assert.equal(result.status, 0);
  assert.equal(result.partial, false);
  assert.equal(result.failure ?? null, null);
});

// --- what a run with no text at all hands back -------------------------------
//
// gi-2026-08-17-b2d9: AGY timed out after 194,226 tokens with every one of its
// 82 step_update events carrying no text — the stream shape says nothing about
// assistant text on tool steps. With nothing to render, the plugin relayed the
// 84-line JSONL event log itself as the delegated model's answer, behind
// DELEGATED_OUTPUT_MARKER. The events are valid JSON, so nothing downstream
// could tell it apart from a reply.

import { runGeminiReview } from "../plugins/gemini/scripts/lib/gemini.mjs";

const NO_TEXT_STREAM = [
  `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo"}}`,
  `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":55,"state":"DONE","step_type":"tool","tool_name":"view_file","duration_seconds":0.028}}`,
  `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"timeout waiting for response","duration_seconds":103.8798991,"num_turns":1,"usage":{"input_tokens":180341,"output_tokens":13885,"thinking_tokens":11237,"cache_read_tokens":1366788,"total_tokens":194226}}}`
].join("\n");

async function timedOutTurnWithNoText() {
  return runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: NO_TEXT_STREAM, status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });
}

test("the event log is never relayed as the delegated model's answer", async () => {
  // Guard the fixture first: if it stopped looking like an event log, the
  // assertion below would pass for the wrong reason.
  assert.match(NO_TEXT_STREAM, /"event":"step_update"/, "fixture is still an event log");

  const result = await timedOutTurnWithNoText();
  assert.equal(result.finalMessage, "", "no text arrived, so there is no answer to hand over");
});

test("a run that returned nothing still reports what it cost", async () => {
  const result = await timedOutTurnWithNoText();
  assert.match(result.failure.summary, /194,226 tokens spent/);
});

test("a stream that recovered nothing says so rather than going quiet", async () => {
  const result = await timedOutTurnWithNoText();
  assert.match(result.failure.summary, /no response text was recovered/);
});

test("an envelope that did carry a response is not described as having recovered nothing", async () => {
  // The failure here is not a timeout, and the response arrived. Saying "no
  // response text was recovered" beside a response would be plainly false.
  const errorWithText = [
    `{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"agent_response","text_delta":"the answer"}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"the answer","error":"tool call was denied","usage":{"total_tokens":42}}}`
  ].join("\n");

  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: errorWithText, status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });

  assert.equal(result.finalMessage, "the answer");
  assert.doesNotMatch(result.failure.summary, /no response text was recovered/);
});

test("a review never parses the event log for findings", async () => {
  // Worse than the task path if it leaked: every event line is valid JSON, so a
  // JSON-shaped non-review would reach the findings renderer.
  const result = await runGeminiReview("/repo", { prompt: "review this", engine: "agy" }, {
    runCommandFn: stubRun({ stdout: NO_TEXT_STREAM, status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });

  assert.equal(result.reviewText, "");
  assert.equal(result.reviewJson, null);
});

test("the plain-json path still shows output that arrived and failed to parse", async () => {
  // The fence left standing on purpose. Below the stream-json gate, rawStdout is
  // a malformed envelope rather than a machine log: it is a diagnostic, and
  // suppressing it would remove information instead of noise.
  const junk = "agy: something went sideways before it could print an envelope";
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: junk, status: 1 }),
    detectEngineFn: agyEngine("1.1.11")
  });

  assert.equal(result.finalMessage, junk);
});

// --- a cut-off run that did produce text -------------------------------------
//
// gi-2026-08-17-c4a1: the run produced its entire deliverable — seven findings,
// both closing sections, nothing truncated — and was stored as `failed` with
// the generic timeout advice ("reduce prompt size or review scope"), which for that run buys a
// second identical answer at full price. The envelope is still the authority on
// completeness (a SUCCESS response is what makes a run successful, and that is
// unchanged), so this does not become a success. It stops being a bare failure.

function streamCutAfter(state, text) {
  return [
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":56,"state":"${state}","step_type":"agent_response","text_delta":${JSON.stringify(text)}}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"timeout waiting for response","usage":{"total_tokens":1000}}}`
  ].join("\n");
}

test("a run cut off after a finished response block is not told to retry", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: streamCutAfter("DONE", "the whole deliverable"), status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });

  assert.equal(result.partial, true);
  assert.equal(result.finalMessage, "the whole deliverable");
  assert.match(result.failure.summary, /the recovered response block is complete/);
  assert.doesNotMatch(result.failure.nextStep, /reduce prompt size/);
  assert.match(result.failure.nextStep, /Read the recovered response below/);
});

test("a run cut off mid-answer is partial but still says the text was truncated", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: streamCutAfter("ACTIVE", "half of a sen"), status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });

  assert.equal(result.partial, true);
  assert.match(result.failure.summary, /partial output preserved/);
  assert.doesNotMatch(result.failure.summary, /response block is complete/);
  assert.match(result.failure.nextStep, /reduce prompt size/, "there is nothing complete to read instead");
});

test("a run with nothing to show is a failure, not a partial one", async () => {
  const result = await timedOutTurnWithNoText();
  assert.equal(result.partial, false, "partial promises text; there is none");
});

test("a successful run is never partial", async () => {
  const result = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: MEASURED_STREAM }),
    detectEngineFn: agyEngine("1.1.13")
  });
  assert.equal(result.status, 0);
  assert.equal(result.partial, false);
});

test("a cut-off review is partial too, and keeps the findings it produced", async () => {
  const findings = JSON.stringify({ verdict: "needs-attention", summary: "s", findings: [], next_steps: [] });
  const result = await runGeminiReview("/repo", { prompt: "review this", engine: "agy" }, {
    runCommandFn: stubRun({ stdout: streamCutAfter("DONE", findings), status: 1 }),
    detectEngineFn: agyEngine("1.1.13")
  });

  assert.equal(result.partial, true);
  assert.equal(result.reviewJson.verdict, "needs-attention");
});

test("stream reader exposes init permissionMode, initCwd, and bounded deduplicated deniedTools without counting OS EACCES", () => {
  const lines = [
    `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"D:\\\\repo","permission_mode":"request-review"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"error":"Permission denied for write_file(x.txt) by policy"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"error":"Permission denied for write_file(x.txt) by policy"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"read_file","tool_info":{"error":"EACCES: permission denied, open '/tmp/foo'"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","state":"ERROR","step_type":"tool","tool_name":"${"very_long_tool_".repeat(10)}","tool_info":{"error":"Permission check failed: matches user-configured deny rule"}}}`
  ];
  for (let i = 3; i <= 505; i += 1) {
    lines.push(
      `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":${i},"state":"ERROR","step_type":"tool","tool_name":"read_file","tool_info":{"error":"Permission check failed: read_file(.env) matches user-configured deny rule ${"x".repeat(300)}"}}}`
    );
  }
  lines.push(`{"event":"result","result":{"conversation_id":"${CONV}","status":"SUCCESS","response":"ok"}}`);

  const reader = readAgyStream(lines.join("\n"));
  assert.equal(reader.permissionMode(), "request-review");
  assert.equal(reader.initCwd(), "D:\\repo");
  const denied = reader.deniedTools();
  assert.equal(denied.total, 505, "OS EACCES must not be counted, duplicate step 1 counted once, indexless event kept distinct");
  assert.equal(denied.truncated, true);
  assert.equal(denied.countExact, false);
  assert.equal(denied.items.length, 20);
  assert.equal(denied.items[0].tool, "write_file");
  assert.ok(denied.items[1].tool.length <= 80);
  assert.ok(denied.items[2].message.length <= 240);
});

test("timeout and signal are preserved alongside deniedTools telemetry even with SUCCESS envelope, and stderr rate-limit/quota outrank policy envelope", async () => {
  const timedOutStream = [
    `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo","permission_mode":"request-review"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"error":"Permission denied for write_file(x.txt) by policy"}}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"SUCCESS","response":"partial answer"}}`
  ].join("\n");

  const timedOut = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: timedOutStream, stderr: "", status: 1, signal: "SIGTERM", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.notEqual(timedOut.status, 0);
  assert.equal(timedOut.partial, true);
  assert.equal(timedOut.failure?.category, "timeout");
  assert.equal(timedOut.deniedTools?.total, 1);
  assert.match(timedOut.deniedToolsNotice, /write_file/);

  const policyEnvelopeStream = [
    `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo","permission_mode":"request-review"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"error":"Permission denied for write_file(x.txt) by policy"}}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":"Permission denied for write_file(x.txt) by policy"}}`
  ].join("\n");

  const rateLimited = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: policyEnvelopeStream, stderr: "429 RESOURCE_EXHAUSTED", status: 1 }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.equal(rateLimited.failure?.category, "rate-limit");
  assert.equal(rateLimited.deniedTools?.total, 1);

  const creditsLow = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: policyEnvelopeStream, stderr: "Your AI credits balance is too low to continue.", status: 1 }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.equal(creditsLow.failure?.category, "quota");
  assert.equal(creditsLow.deniedTools?.total, 1);

  const policyPlusChatter = [
    `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo","permission_mode":"request-review"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"${CONV}","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"error":"Permission denied for write_file(x.txt) by policy"}}}`,
    `{"event":"result","result":{"conversation_id":"${CONV}","status":"ERROR","response":"","error":""}}`
  ].join("\n");
  const deniedWithWarning = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: policyPlusChatter, stderr: "warning: diagnostic note on stderr", status: 1 }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.equal(deniedWithWarning.failure?.category, "tool-permission-denied");
  assert.equal(deniedWithWarning.deniedTools?.total, 1);

  // An isolated init event without valid step_update or result does not claim denialTelemetryAvailable
  const initOnly = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo","permission_mode":"request-review"}}`, stderr: "", status: 1 }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.equal(initOnly.agyProtection?.streamObserved, true);
  assert.equal(initOnly.agyProtection?.denialTelemetryAvailable, false);

  // Malformed step_update/result events lacking complete required payload fields keep denialTelemetryAvailable false
  const malformedPayloadStream = [
    `{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo","permission_mode":"request-review"}}`,
    '{"event":"step_update"}',
    '{"event":"step_update","step_update":{}}',
    '{"event":"step_update","step_update":{"state":""}}',
    '{"event":"step_update","step_update":{"step_index":-1}}',
    '{"event":"result"}',
    '{"event":"result","result":{}}',
    '{"event":"result","result":{"status":"SUCCESS"}}',
    '{"event":"result","result":{"response":""}}'
  ].join("\n");
  const malformedReader = readAgyStream(malformedPayloadStream);
  assert.equal(malformedReader.stepUpdatesObserved(), false);
  assert.equal(malformedReader.resultObserved(), false);
  const malformedTurn = await runGeminiTurn("/repo", { prompt: "hi", write: false }, {
    runCommandFn: stubRun({ stdout: malformedPayloadStream, stderr: "", status: 1 }),
    detectEngineFn: agyEngine("1.5.16")
  });
  assert.equal(malformedTurn.agyProtection?.denialTelemetryAvailable, false);

  for (const singleBadLine of [
    '{"event":"step_update","step_update":{"state":""}}',
    '{"event":"step_update","step_update":{"step_index":-1}}',
    '{"event":"result","result":{"status":"SUCCESS"}}',
    '{"event":"result","result":{"response":""}}'
  ]) {
    const r = readAgyStream(`{"event":"init","conversation_id":"${CONV}","init":{"cwd":"/repo"}}\n${singleBadLine}`);
    assert.equal(r.stepUpdatesObserved(), false, `stepUpdatesObserved must stay false for ${singleBadLine}`);
    assert.equal(r.resultObserved(), false, `resultObserved must stay false for ${singleBadLine}`);
  }

  // Conflicting init events (cross-event mixing or outer/inner id conflict) invalidate initCwd binding
  const crossInitReader = readAgyStream([
    '{"event":"init","init":{"cwd":"D:\\\\repo"}}',
    '{"event":"init","conversation_id":"conv-b","init":{}}'
  ].join("\n"));
  assert.equal(crossInitReader.initConversationConflict(), true);
  assert.equal(crossInitReader.initCwd(), null);

  const outerInnerConflictReader = readAgyStream(
    '{"event":"init","conversation_id":"conv-outer","init":{"conversation_id":"conv-inner","cwd":"D:\\\\repo"}}'
  );
  assert.equal(outerInnerConflictReader.initConversationConflict(), true);
  assert.equal(outerInnerConflictReader.initCwd(), null);
});

// --- repro: stop-gate findings on the metadata-only result handling and the
// --- unverified-resume message (2026-11-29) ----------------------------------
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initGitRepo } from "./helpers.mjs";

test("a metadata-only result arriving after a real result does not replace it", () => {
  const real = { conversation_id: CONV, status: "SUCCESS", response: "Done." };
  const stub = { conversation_id: CONV, status: "SUCCESS" };
  const reader = readAgyStream([
    JSON.stringify({ event: "result", result: real }),
    JSON.stringify({ event: "result", result: stub })
  ].join("\n"));
  assert.deepEqual(reader.envelope(), real);
  assert.equal(reader.resultObserved(), true);
});

test("an empty-string response still counts as an observed result (AGY's print-timeout envelope)", () => {
  const reader = readAgyStream(JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "ERROR", response: "" } }));
  assert.equal(reader.resultObserved(), true);
});

test("a metadata-only SUCCESS result is not reported as a successful turn", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "meta-only-"));
  try {
    initGitRepo(repo);
    const stdout = JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS" } });
    const result = await runGeminiTurn(repo, { prompt: "p", write: false, engine: "agy" }, {
      runCommandFn: stubRun({ stdout }),
      detectEngineFn: agyEngine("1.5.16")
    });
    assert.ok(result.status !== 0 || result.failure, `reported success with no answer: status=${result.status}`);
    assert.ok(!result.finalMessage, "no answer text should be fabricated");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("the read-only resume the refusal suggests actually runs and records the workspace", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ro-resume-"));
  try {
    initGitRepo(repo);
    const stdout = [
      `{"event":"init","conversation_id":"c-r","init":{"cwd":${JSON.stringify(repo)},"permission_mode":"request-review"}}`,
      '{"event":"result","result":{"conversation_id":"c-r","status":"SUCCESS","response":"ok"}}'
    ].join("\n");
    const runCommandFn = stubRun({ stdout });
    const result = await runGeminiTurn(repo, { prompt: "p", write: false, resumeLast: true, resumeThreadId: "c-r", engine: "agy" }, {
      runCommandFn,
      detectEngineFn: agyEngine("1.5.16")
    });
    assert.equal(runCommandFn.calls.length, 1, "the suggested read-only resume must be allowed to spawn");
    assert.equal(result.agyProtection?.initCwd, repo, "init.cwd is what later lets the binding be confirmed");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runGeminiReview forwards --json-schema on AGY default and deep runs while runGeminiTurn omits it", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-schema-args-"));
  try {
    initGitRepo(repo);
    const validReview = { verdict: "approve", summary: "ok", findings: [], next_steps: [] };
    const reviewStream = JSON.stringify({
      event: "result",
      result: { conversation_id: CONV, status: "SUCCESS", response: JSON.stringify(validReview), structured_output: validReview }
    });

    const defaultRun = stubRun({ stdout: reviewStream });
    await runGeminiReview(repo, { prompt: "review", engine: "agy", deep: false }, {
      runCommandFn: defaultRun,
      detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.5.21", supportsSettings: true })
    });

    const deepLegacyRun = stubRun({ stdout: reviewStream });
    await runGeminiReview(repo, { prompt: "review", engine: "agy", deep: true }, {
      runCommandFn: deepLegacyRun,
      detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.1.12", supportsSettings: false })
    });

    const deepSettingsRun = stubRun({ stdout: reviewStream });
    await runGeminiReview(repo, { prompt: "review", engine: "agy", deep: true }, {
      runCommandFn: deepSettingsRun,
      detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.5.21", supportsSettings: true })
    });

    const taskRun = stubRun({
      stdout: JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS", response: "ok" } })
    });
    await runGeminiTurn(repo, { prompt: "task", write: false, engine: "agy" }, {
      runCommandFn: taskRun,
      detectEngineFn: () => ({ engine: "agy", binary: "/fake/agy.exe", version: "1.5.21", supportsSettings: true })
    });

    for (const stub of [defaultRun, deepLegacyRun, deepSettingsRun]) {
      const args = stub.calls[0].args;
      const idx = args.indexOf("--json-schema");
      assert.notEqual(idx, -1, `expected --json-schema in ${args.join(" ")}`);
      assert.equal(args[idx + 1], DEFAULT_REVIEW_SCHEMA);
    }
    assert.ok(!taskRun.calls[0].args.includes("--json-schema"), "task turns must not pass --json-schema");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runGeminiReview prefers structured_output on uninterrupted SUCCESS and ignores it on ERROR or cut-off runs", async () => {
  const schemaResult = {
    verdict: "needs-attention",
    summary: "SQL injection detected.",
    findings: [
      {
        severity: "critical",
        title: "SQLi",
        body: "Unsanitized input",
        file: "auth.js",
        line_start: 1,
        line_end: 1,
        confidence: 0.95,
        recommendation: "Use parameterized queries"
      }
    ],
    next_steps: ["Fix query"]
  };

  // Non-JSON leading prose in response should not break when structured_output is present.
  const proseWithStructured = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          response: "prose summary instead of JSON",
          structured_output: schemaResult
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.equal(proseWithStructured.status, 0);
  assert.equal(proseWithStructured.partial, false);
  assert.deepEqual(proseWithStructured.reviewJson, schemaResult);

  // Empty string response with valid structured_output still succeeds cleanly.
  const emptyRespWithStructured = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          response: "",
          structured_output: schemaResult
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.equal(emptyRespWithStructured.status, 0);
  assert.equal(emptyRespWithStructured.partial, false);
  assert.deepEqual(emptyRespWithStructured.reviewJson, schemaResult);

  // ERROR envelope must not treat structured_output as a clean success.
  const errorWithStructured = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      status: 1,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "ERROR",
          response: "",
          error: "aborted by error",
          structured_output: schemaResult
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.equal(errorWithStructured.status, 1);
  assert.equal(errorWithStructured.reviewJson, null);

  // Mid-turn print-timeout must keep partial status and fail even if structured_output appeared.
  const cutOffWithStructured = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      status: 0,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          response: JSON.stringify(schemaResult),
          structured_output: schemaResult
        }
      }),
      stderr: "[agy] print timeout after 12s with turn in progress; returning partial output\n"
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.notEqual(cutOffWithStructured.status, 0);
  assert.equal(cutOffWithStructured.partial, true);
  assert.equal(cutOffWithStructured.failure?.category, "timeout");
});

import { ensureStateDir, listJobs, resolveJobLogFile, upsertJob } from "../plugins/gemini/scripts/lib/state.mjs";
import { createJobProgressUpdater, createJobRecord, createProgressReporter } from "../plugins/gemini/scripts/lib/tracked-jobs.mjs";
import { readJobProgressPreview } from "../plugins/gemini/scripts/lib/job-control.mjs";
import { makeTempDir } from "./helpers.mjs";

test("createAgyStreamReader emits sanitized deduplicated progress events for init, tools, deltas, and result", () => {
  const events = [];
  const reader = createAgyStreamReader({
    onProgress: (ev) => events.push(ev)
  });

  const lines = [
    JSON.stringify({ event: "init", conversation_id: CONV, init: { cwd: "/secret/repo", model: "gemini-4-neon" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "agent_response" } }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { parameters: { Path: "/Users/alice/private-repo/src/auth.mjs" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { parameters: { Path: "/Users/alice/private-repo/src/auth.mjs" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "grep_search",
        tool_info: { parameters: { Query: "SUPER_SECRET_TOKEN_123" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 3,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "edit_file",
        tool_info: { parameters: { TargetFile: "C:\\secret\\path\\handler.mjs" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "TOKEN=super-secret npm test /Users/alice/private-repo" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 5,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "rg SHELL_SECRET_QUERY /Users/alice/private-repo" } }
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 6,
        state: "ERROR",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { error: { message: "matches user-configured deny rule" } }
      }
    }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 7, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 7, state: "DONE", step_type: "agent_response", text_delta: " world" } }),
    JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS", finished_reason: "stop", response: "Hello world" } })
  ];

  for (const line of lines) reader.accept(line);

  const renderedAll = JSON.stringify(events);
  assert.doesNotMatch(renderedAll, /private-repo/, "host directory segments are stripped to basename");
  assert.doesNotMatch(renderedAll, /C:\\\\secret/, "Windows directory segments are stripped to basename");
  assert.doesNotMatch(renderedAll, /SUPER_SECRET_TOKEN_123|SHELL_SECRET_QUERY|super-secret/, "search queries and command arguments/secrets are never emitted");

  assert.deepEqual(
    events.map((e) => [e.phase, e.message]),
    [
      ["investigating", "AGY session initialized (gemini-4-neon)."],
      ["investigating", "Reading auth.mjs."],
      ["investigating", "Searching workspace."],
      ["editing", "Editing handler.mjs."],
      ["verifying", "Running verification command."],
      ["running", "Running command."],
      ["running", "AGY tool denied by policy (run_command)."],
      ["finalizing", "Generating AGY response..."],
      ["finalizing", "AGY result received (SUCCESS, finished_reason=stop)."]
    ]
  );
  assert.equal(events[0].threadId, CONV);
});

test("runGeminiTurn and runGeminiReview stream live AGY progress into tracked jobs and preview", async (t) => {
  const ws = makeTempDir("agy-stream-live-");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  ensureStateDir(ws);

  const jobId = "task-live-1";
  const logFile = resolveJobLogFile(ws, jobId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  upsertJob(ws, createJobRecord({ id: jobId, jobClass: "task", status: "running", prompt: "inspect" }));

  const onProgress = createProgressReporter({
    logFile,
    onEvent: createJobProgressUpdater(ws, jobId)
  });

  const observedDuringRun = [];
  const fakeStreamingRun = async (_binary, _args, opts) => {
    const streamLines = [
      JSON.stringify({ event: "init", conversation_id: CONV, init: { cwd: ws, model: "gemini-4-neon" } }),
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 0, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: path.join(ws, "app.mjs") } } }
      }),
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "node --test" } } }
      }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "Done." } }),
      JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS", response: "Done." } })
    ];
    for (const line of streamLines) {
      opts.onStdoutLine(line);
      const midJob = listJobs(ws).find((j) => j.id === jobId);
      observedDuringRun.push({ phase: midJob?.phase, threadId: midJob?.threadId });
    }
    return { status: 0, signal: null, stdout: streamLines.join("\n"), stderr: "", error: null };
  };

  const turnRes = await runGeminiTurn(ws, { prompt: "inspect", write: false, engine: "agy", onProgress }, {
    runCommandStreamingFn: fakeStreamingRun,
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.equal(turnRes.status, 0);
  assert.equal(turnRes.threadId, CONV);
  assert.equal(observedDuringRun[0].threadId, CONV, "threadId persisted as soon as init streamed");
  assert.ok(observedDuringRun.some((s) => s.phase === "investigating"));
  assert.ok(observedDuringRun.some((s) => s.phase === "verifying"));
  assert.ok(observedDuringRun.some((s) => s.phase === "finalizing"));

  const preview = readJobProgressPreview(logFile, 10);
  assert.ok(preview.some((line) => line.includes("Reading app.mjs.")));
  assert.ok(preview.some((line) => line.includes("Running verification command.")));
  assert.ok(preview.some((line) => line.includes("Generating AGY response...")));

  const reviewProgress = [];
  const reviewRes = await runGeminiReview(
    ws,
    { prompt: "review", engine: "agy", onProgress: (ev) => reviewProgress.push(ev) },
    { runCommandStreamingFn: fakeStreamingRun, detectEngineFn: agyEngine("1.5.21") }
  );
  assert.equal(reviewRes.status, 0);
  assert.ok(reviewProgress.some((ev) => ev.engine === "agy" && ev.message === "Reading app.mjs."));
});

test("resolveAgyStructuredResult treats finished_reason print_timeout and interrupted as incomplete even with SUCCESS envelope", async () => {
  const schemaResult = { verdict: "FAIL", summary: "Partial", findings: [] };

  const printTimedOutNoText = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      status: 0,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          finished_reason: "print_timeout",
          response: "",
          structured_output: schemaResult
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.notEqual(printTimedOutNoText.status, 0);
  assert.equal(printTimedOutNoText.partial, false);
  assert.equal(printTimedOutNoText.reviewJson, null);
  assert.equal(printTimedOutNoText.failure?.category, "timeout");

  const printTimedOutWithText = await runGeminiReview("/repo", { prompt: "review", engine: "agy" }, {
    runCommandFn: stubRun({
      status: 0,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          finished_reason: "print_timeout",
          response: JSON.stringify(schemaResult),
          structured_output: schemaResult
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.notEqual(printTimedOutWithText.status, 0);
  assert.equal(printTimedOutWithText.partial, true);
  assert.equal(printTimedOutWithText.failure?.category, "timeout");

  const interrupted = await runGeminiTurn("/repo", { prompt: "work", write: false, engine: "agy" }, {
    runCommandFn: stubRun({
      status: 0,
      stdout: JSON.stringify({
        event: "result",
        result: {
          conversation_id: CONV,
          status: "SUCCESS",
          finished_reason: "interrupted",
          response: "partial text"
        }
      })
    }),
    detectEngineFn: agyEngine("1.5.21")
  });
  assert.notEqual(interrupted.status, 0);
  assert.equal(interrupted.partial, true);
  assert.equal(interrupted.finalMessage, "partial text");
  assert.equal(interrupted.failure?.category, "cancelled");
});
