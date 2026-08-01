import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveOperation,
  staticOperation,
  metapromptOperation,
  summaryOperation,
  detectSummary,
  stripSummaryTag,
} from "../src/operations.js";

test("resolveOperation: defaults to metaprompt, supports static, rejects unknown", () => {
  assert.equal(resolveOperation({ name: "x" }).name, "metaprompt");
  assert.equal(resolveOperation({ name: "x", type: "metaprompt" }).name, "metaprompt");
  assert.equal(resolveOperation({ name: "x", type: "static" }).name, "static");
  assert.throws(() => resolveOperation({ name: "x", type: "bogus" }), /unknown type/);
});

test("static op: injects text as a user prompt, no archive, response follows", async () => {
  const r = await staticOperation.run({ text: "do the thing" });
  assert.equal(r.respond, true);
  assert.deepEqual(r.commit, { add: [{ role: "user", content: "do the thing" }] });
  assert.deepEqual(r.archive, []);
});

test("metaprompt op: provider sees context + metaprompt-as-last-user, no tools", async () => {
  const calls = [];
  const r = await metapromptOperation.run({
    text: "META BODY",
    source: { name: "02.md", metaprompt_model: {}, response_model: {} },
    baseMessages: () => [
      { role: "system", content: "S" },
      { role: "user", content: "prev" },
      { role: "assistant", content: "did stuff" },
    ],
    callProvider: async (args) => {
      calls.push(args);
      return { content: "CHOSEN PROMPT", usage: { t: 1 }, reasoning: "rsn" };
    },
    defaultModel: { provider: "p", modelId: "m" },
  });

  const sent = calls[0];
  assert.equal(sent.tools.length, 0, "metaprompt call uses no tools");
  assert.deepEqual(
    sent.messages.at(-1),
    { role: "user", content: "META BODY" },
    "metaprompt rides in as the final user message after full context",
  );
  assert.equal(sent.messages[0].role, "system");

  // chosen prompt is committed as a USER turn (self-prompting move)
  assert.deepEqual(r.commit, { add: [{ role: "user", content: "CHOSEN PROMPT" }] });
  assert.equal(r.respond, true);

  // the metaprompt+chosen pair is archived (never enters context)
  assert.equal(r.archive.length, 1);
  assert.equal(r.archive[0].kind, "metaprompt");
  assert.equal(r.archive[0].metapromptBody, "META BODY");
  assert.equal(r.archive[0].chosenPrompt, "CHOSEN PROMPT");
  assert.equal(r.archive[0].metapromptReasoning, "rsn");
});

test("metaprompt op: empty provider content falls back to placeholder", async () => {
  const r = await metapromptOperation.run({
    text: "M",
    source: { name: "x", metaprompt_model: {}, response_model: {} },
    baseMessages: () => [],
    callProvider: async () => ({ content: "" }),
    defaultModel: { modelId: "m" },
  });
  assert.equal(r.commit.add[0].content, "(empty chosen prompt)");
});

test("metaprompt op: strips GLM native tool-call text from the authored prompt", async () => {
  const raw =
    "Here is the prompt:\n" +
    "<tool_call>bash<arg_key>command</arg_key><arg_value>ls -la</arg_value></tool_call>";
  const r = await metapromptOperation.run({
    text: "M",
    source: { name: "x", metaprompt_model: {}, response_model: {} },
    baseMessages: () => [],
    callProvider: async () => ({ content: raw, usage: { t: 1 } }),
    defaultModel: { modelId: "m" },
  });
  // The responder must NOT receive tool-call syntax as its prompt.
  assert.equal(r.commit.add[0].content, "Here is the prompt:");
  assert.ok(!r.commit.add[0].content.includes("<tool_call>"));
  // The raw author output is preserved in the archive for forensics.
  assert.equal(r.archive[0].chosenPromptRaw, raw);
  assert.equal(r.archive[0].sanitized, "glm-native-toolcall");
});

test("metaprompt op: clean author output is NOT flagged as sanitized", async () => {
  const r = await metapromptOperation.run({
    text: "M",
    source: { name: "x", metaprompt_model: {}, response_model: {} },
    baseMessages: () => [],
    callProvider: async () => ({ content: "a perfectly clean prompt" }),
    defaultModel: { modelId: "m" },
  });
  assert.equal(r.commit.add[0].content, "a perfectly clean prompt");
  assert.equal(r.archive[0].chosenPromptRaw, undefined);
  assert.equal(r.archive[0].sanitized, undefined);
});

// ---------------------------------------------------------------------------
// summary — proactive consolidation (tag-triggered, replaces N recent pairs)
// ---------------------------------------------------------------------------

test("detectSummary: parses N with flexible spacing/quotes; non-tag → null", () => {
  assert.deepEqual(detectSummary("consolidate <summary_type: 5>"), { n: 5 });
  assert.deepEqual(detectSummary("<summary_type:3>"), { n: 3 });
  assert.deepEqual(detectSummary('<summary_type: "7">'), { n: 7 });
  assert.equal(detectSummary("no tag here"), null);
  assert.equal(detectSummary("<summary_type: many>"), null); // non-numeric
});

test("stripSummaryTag: removes the tag and tidies blank lines", () => {
  assert.equal(
    stripSummaryTag("Consolidate the recent work.\n\n<summary_type: 4>\n\nBe terse."),
    "Consolidate the recent work.\n\nBe terse.",
  );
});

// A 3-pair snapshot (each pair = user + assistant), oldest → newest.
function threePairs() {
  return [
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "u3" },
    { role: "assistant", content: "a3" },
  ];
}

test("summary op (static): replaces N recent pairs with one assistant consolidation", async () => {
  const calls = [];
  const snap = threePairs();
  const r = await summaryOperation.run({
    text: "Summarize the recent exchanges.",
    source: { name: "s.md", type: "static", metaprompt_model: {}, response_model: {} },
    summary: { n: 2 },
    snapshot: () => snap,
    baseMessages: () => [{ role: "system", content: "S" }, ...snap],
    callProvider: async (args) => { calls.push(args); return { content: "CONSOLIDATION", usage: { t: 1 } }; },
    defaultModel: { modelId: "m" },
  });

  // ONE tool-less call (no author step for static); it sees the live context.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools.length, 0);
  const sentPrompt = calls[0].messages.at(-1);
  assert.equal(sentPrompt.role, "user");
  assert.match(sentPrompt.content, /^Summarize the recent exchanges\./);
  assert.match(sentPrompt.content, /2 most recent exchanges/, "count injected");

  // Delta: drop the 2 newest pairs, add the consolidation as an ASSISTANT turn.
  assert.deepEqual(r.commit, {
    removeRecentPairs: 2,
    add: [{ role: "assistant", content: "CONSOLIDATION" }],
  });
  assert.equal(r.respond, false);

  // flush-but-archive: the replaced pairs are captured for the archive.
  const a = r.archive[0];
  assert.equal(a.kind, "summary");
  assert.equal(a.n, 2);
  assert.equal(a.summary, "CONSOLIDATION");
  assert.deepEqual(a.replacedPairs, snap.slice(2)); // last 2 pairs (u2..a3)
});

test("summary op (static): responder sees modifier permission text", async () => {
  const calls = [];
  const snap = threePairs();
  await summaryOperation.run({
    text: "Summarize privately.",
    source: { name: "s.md", type: "static", metaprompt_model: {}, response_model: {} },
    summary: { n: 1 },
    responsePermission: "\n\n[Before you respond, you have access to muse.]",
    snapshot: () => snap,
    baseMessages: () => [...snap],
    callProvider: async (args) => {
      calls.push(args);
      return { content: "CONSOLIDATION" };
    },
    defaultModel: { modelId: "m" },
  });

  const prompt = calls[0].messages.at(-1).content;
  assert.match(prompt, /^Summarize privately\./);
  assert.match(prompt, /access to muse/);
  assert.match(prompt, /1 most recent exchange\b/);
});

test("summary op: missing source.type defaults to metaprompt", async () => {
  const calls = [];
  const snap = threePairs();
  const r = await summaryOperation.run({
    text: "META SUMMARY",
    source: { name: "default.md", metaprompt_model: {}, response_model: {} },
    summary: { n: 1 },
    snapshot: () => snap,
    baseMessages: () => [...snap],
    callProvider: async (args) => {
      calls.push(args);
      return { content: calls.length === 1 ? "AUTHORED SUMMARY" : "DONE" };
    },
    defaultModel: { modelId: "m" },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].messages.at(-1), { role: "user", content: "META SUMMARY" });
  assert.match(calls[1].messages.at(-1).content, /^AUTHORED SUMMARY/);
  assert.equal(r.archive[0].metapromptBody, "META SUMMARY");
});

test("summary op (metaprompt): authors the operative prompt first, then consolidates", async () => {
  const calls = [];
  const snap = threePairs();
  const r = await summaryOperation.run({
    text: "META: write a summary instruction",
    source: { name: "m.md", type: "metaprompt", metaprompt_model: {}, response_model: {} },
    summary: { n: 1 },
    snapshot: () => snap,
    baseMessages: () => [{ role: "system", content: "S" }, ...snap],
    callProvider: async (args) => {
      calls.push(args);
      return { content: calls.length === 1 ? "CHOSEN SUMMARY PROMPT" : "CONSOLIDATION" };
    },
    defaultModel: { modelId: "m" },
  });

  assert.equal(calls.length, 2, "author call + response call");
  // Author call carries the raw metaprompt (no count injection yet).
  assert.deepEqual(calls[0].messages.at(-1), { role: "user", content: "META: write a summary instruction" });
  // Response call carries the authored prompt + the count instruction (N=1 → singular).
  assert.match(calls[1].messages.at(-1).content, /^CHOSEN SUMMARY PROMPT/);
  assert.match(calls[1].messages.at(-1).content, /1 most recent exchange\b/);
  assert.deepEqual(r.commit, {
    removeRecentPairs: 1,
    add: [{ role: "assistant", content: "CONSOLIDATION" }],
  });
  assert.match(r.archive[0].operativePrompt, /^CHOSEN SUMMARY PROMPT/);
  assert.equal(r.archive[0].metapromptBody, "META: write a summary instruction");
});

test("summary op: N is clamped to the pairs actually present", async () => {
  const snap = threePairs(); // 3 pairs
  const r = await summaryOperation.run({
    text: "summarize everything",
    source: { name: "s.md", type: "static", metaprompt_model: {}, response_model: {} },
    summary: { n: 10 },
    snapshot: () => snap,
    baseMessages: () => [...snap],
    callProvider: async () => ({ content: "ALL" }),
    defaultModel: { modelId: "m" },
  });
  assert.equal(r.commit.removeRecentPairs, 3, "clamped to 3");
  assert.equal(r.archive[0].n, 3);
  assert.equal(r.archive[0].requestedN, 10);
});
