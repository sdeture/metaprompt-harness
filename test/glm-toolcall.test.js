import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasNativeToolCalls,
  stripNativeToolCalls,
} from "../src/glm-toolcall.js";

test("hasNativeToolCalls: detects the opening tag, ignores clean prose", () => {
  assert.equal(hasNativeToolCalls("<tool_call>bash<arg_key>x"), true);
  assert.equal(hasNativeToolCalls("just a normal prompt"), false);
  assert.equal(hasNativeToolCalls(null), false);
  assert.equal(hasNativeToolCalls(undefined), false);
});

test("strips a single well-formed block (with </arg_key>)", () => {
  const raw =
    "<tool_call>bash<arg_key>command</arg_key><arg_value>ls -la</arg_value></tool_call>";
  assert.equal(stripNativeToolCalls(raw), "");
});

test("strips the doubled <arg_value><arg_value> variant", () => {
  const raw =
    "<tool_call>bash<arg_key>command<arg_value><arg_value>wc -l file.csv</arg_value></tool_call>";
  assert.equal(stripNativeToolCalls(raw), "");
});

test("strips multiple concatenated blocks", () => {
  const raw =
    "<tool_call>bash<arg_key>command</arg_key><arg_value>a</arg_value></tool_call>" +
    "<tool_call>bash<arg_key>command</arg_key><arg_value>b</arg_value></tool_call>";
  assert.equal(stripNativeToolCalls(raw), "");
});

test("keeps preceding prose, drops the trailing block (observed in the wild)", () => {
  const raw =
    "This is metaprompt 12 — which I already completed in my previous turn. " +
    "Let me verify the files are in place:" +
    "<tool_call>bash<arg_key>command</arg_key><arg_value>ls -lh foo</arg_value></tool_call>";
  const out = stripNativeToolCalls(raw);
  assert.equal(
    out,
    "This is metaprompt 12 — which I already completed in my previous turn. Let me verify the files are in place:",
  );
  assert.equal(hasNativeToolCalls(out), false);
});

test("handles a dangling <tool_call> with no closing tag (truncated)", () => {
  const raw = "Here is the plan.\n<tool_call>bash<arg_key>command<arg_value>python3 << 'EOF'\nprint(1)";
  assert.equal(stripNativeToolCalls(raw), "Here is the plan.");
});

test("removes orphan scaffolding tags left without a tool_call wrapper", () => {
  const raw = "prompt text <arg_key>stray</arg_key> more <arg_value>bits</arg_value>";
  assert.equal(stripNativeToolCalls(raw), "prompt text stray more bits");
});

test("clean prompt passes through unchanged", () => {
  const raw = "Write me the prompt I'd most like to receive.";
  assert.equal(stripNativeToolCalls(raw), raw);
});

test("multiline payload inside a block is fully removed, surrounding prose tidied", () => {
  const raw =
    "Plan:\n\n" +
    "<tool_call>bash<arg_key>command<arg_value>python3 << 'PYEOF'\nimport csv\nprint('hi')\nPYEOF</arg_value></tool_call>\n\n" +
    "Done.";
  assert.equal(stripNativeToolCalls(raw), "Plan:\n\nDone.");
});

test("non-string input yields empty string (callable with || fallback)", () => {
  assert.equal(stripNativeToolCalls(null), "");
  assert.equal(stripNativeToolCalls(42), "");
});
