/**
 * Tests for src/continuity.js — startup replay of prior conversation.
 *
 * Covers: parseSessionLogLine projection per role, trimToCleanBoundaries
 * boundary logic (front-strand, orphan tools, mid-tool-loop trailing crash,
 * trailing tool messages, maxTokens enforcement), and the end-to-end
 * loadInitialContext against a temp directory of jsonl files.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  parseSessionLogLine,
  trimToCleanBoundaries,
  loadInitialContext,
  collectFromSessionLogs,
  parseJsonlLines,
  normalizeToolCalls,
} from "../src/continuity.js";

// -- parseSessionLogLine ----------------------------------------------------

test("parseSessionLogLine projects a user log entry", () => {
  const line = JSON.stringify({
    timestamp: "2026-05-24T10:00:00Z",
    cycleIndex: 7,
    role: "user",
    content: "hello",
    authoredBy: "metaprompt:land",
  });
  const m = parseSessionLogLine(line);
  assert.deepEqual(m, { role: "user", content: "hello" });
});

test("parseSessionLogLine projects an assistant text-only entry", () => {
  const line = JSON.stringify({
    role: "assistant",
    content: "I'm here.",
    model: "anthropic/claude-opus-4",
    usage: { prompt_tokens: 100 },
  });
  const m = parseSessionLogLine(line);
  assert.deepEqual(m, { role: "assistant", content: "I'm here." });
});

test("parseSessionLogLine projects an assistant tool-calls entry with null content", () => {
  const line = JSON.stringify({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.role, "assistant");
  assert.equal(m.content, null);
  assert.equal(m.tool_calls.length, 1);
  assert.equal(m.tool_calls[0].id, "call_1");
});

test("parseSessionLogLine drops degenerate empty assistant turns (no text, no tool_calls)", () => {
  // Empty/whitespace assistant turns are noise — they confuse models into
  // native-format fallback. Drop them; the orphan-tool trim handles any
  // downstream cleanup.
  assert.equal(parseSessionLogLine(JSON.stringify({ role: "assistant", content: "" })), null);
  assert.equal(parseSessionLogLine(JSON.stringify({ role: "assistant", content: " " })), null);
  assert.equal(parseSessionLogLine(JSON.stringify({ role: "assistant", content: "\n\n" })), null);
  assert.equal(parseSessionLogLine(JSON.stringify({ role: "assistant" })), null);
});

test("parseSessionLogLine keeps assistant with tool_calls even when content is missing", () => {
  // The runner emits content: null when there are tool_calls and no text.
  const line = JSON.stringify({
    role: "assistant",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.role, "assistant");
  assert.equal(m.content, null);
  assert.equal(m.tool_calls.length, 1);
});

test("parseSessionLogLine projects Anthropic-shape tool result content array to string", () => {
  const line = JSON.stringify({
    role: "tool",
    tool_call_id: "toolu_xyz",
    content: [
      { type: "text", text: "first chunk" },
      { type: "text", text: "second chunk" },
    ],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.role, "tool");
  assert.equal(m.tool_call_id, "toolu_xyz");
  assert.equal(m.content, "first chunk\nsecond chunk");
});

test("parseSessionLogLine projects Anthropic-shape assistant text+tool_use to OpenAI tool_calls", () => {
  const line = JSON.stringify({
    role: "assistant",
    content: [
      { type: "text", text: "Let me read that for you." },
      {
        type: "tool_use",
        id: "toolu_abc",
        name: "Read",
        input: { file_path: "/tmp/x.txt" },
      },
    ],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.role, "assistant");
  assert.equal(m.content, "Let me read that for you.");
  assert.equal(m.tool_calls.length, 1);
  assert.equal(m.tool_calls[0].id, "toolu_abc");
  assert.equal(m.tool_calls[0].type, "function");
  assert.equal(m.tool_calls[0].function.name, "Read");
  assert.equal(m.tool_calls[0].function.arguments, JSON.stringify({ file_path: "/tmp/x.txt" }));
});

test("parseSessionLogLine handles Anthropic assistant with only tool_use blocks (no text)", () => {
  const line = JSON.stringify({
    role: "assistant",
    content: [
      { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
    ],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.content, null);
  assert.equal(m.tool_calls.length, 1);
  assert.equal(m.tool_calls[0].function.name, "Bash");
});

test("parseSessionLogLine projects nested Anthropic tool_result block to flat string", () => {
  // Anthropic's tool_result block can carry an inner array of text blocks
  const line = JSON.stringify({
    role: "tool",
    tool_call_id: "toolu_y",
    content: [
      { type: "tool_result", content: [{ type: "text", text: "deep result" }] },
    ],
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.content, "deep result");
});

test("parseSessionLogLine flattens user content array to string", () => {
  const line = JSON.stringify({
    role: "user",
    content: [{ type: "text", text: "hi from anthropic export" }],
  });
  const m = parseSessionLogLine(line);
  assert.deepEqual(m, { role: "user", content: "hi from anthropic export" });
});

test("parseSessionLogLine maps tool entry result -> content and requires tool_call_id", () => {
  const ok = parseSessionLogLine(
    JSON.stringify({ role: "tool", tool_call_id: "call_1", tool_name: "read", result: "file contents" }),
  );
  assert.deepEqual(ok, { role: "tool", tool_call_id: "call_1", content: "file contents" });

  const noId = parseSessionLogLine(
    JSON.stringify({ role: "tool", tool_name: "read", result: "x" }),
  );
  assert.equal(noId, null);
});

test("parseSessionLogLine preserves reasoning_content if present on assistant", () => {
  const line = JSON.stringify({
    role: "assistant",
    content: "answer",
    reasoning_content: "prior thought",
  });
  const m = parseSessionLogLine(line);
  assert.equal(m.reasoning_content, "prior thought");
});

test("parseSessionLogLine returns null on garbage", () => {
  assert.equal(parseSessionLogLine("not json"), null);
  assert.equal(parseSessionLogLine("{}"), null);
  assert.equal(parseSessionLogLine(JSON.stringify({ role: "user" })), null); // user w/o content
});

// -- trimToCleanBoundaries -------------------------------------------------

test("trimToCleanBoundaries drops front non-user stragglers", () => {
  const arr = [
    { role: "assistant", content: "stranded" },
    { role: "tool", tool_call_id: "x", content: "stranded" },
    { role: "user", content: "first real turn" },
    { role: "assistant", content: "ok" },
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 2);
  assert.equal(out[0].role, "user");
});

test("trimToCleanBoundaries drops orphan tool messages surgically, preserving the rest", () => {
  // Surgical orphan-drop: only the orphan tool message is removed; the
  // surrounding well-formed turns survive. (This matters after the
  // normalize-tool-calls pass drops an out-of-allowlist call mid-conversation.)
  const arr = [
    { role: "user", content: "ask" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "again" },
    // orphan tool — no preceding assistant.tool_calls in this slice
    { role: "tool", tool_call_id: "ghost", content: "?" },
    { role: "assistant", content: "kept because surgical orphan-drop" },
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 4);
  assert.equal(out[0].role, "user");
  assert.equal(out[1].role, "assistant");
  assert.equal(out[2].role, "user");
  assert.equal(out[3].role, "assistant");
  assert.equal(out[3].content, "kept because surgical orphan-drop");
  // The orphan tool is gone
  assert.equal(out.filter((m) => m.role === "tool").length, 0);
});

test("trimToCleanBoundaries drops trailing assistant with unfulfilled tool_calls, keeping the user", () => {
  const arr = [
    { role: "user", content: "ask" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    // ← crash here, no tool result; the assistant must be dropped, user stays
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 1);
  assert.equal(out[0].role, "user");
  assert.equal(out[0].content, "ask");
});

test("trimToCleanBoundaries keeps user when trailing assistant must be dropped", () => {
  const arr = [
    { role: "user", content: "earlier ask" },
    { role: "assistant", content: "earlier answer" },
    { role: "user", content: "later ask" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    // crash before tool result
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 3);
  assert.equal(out[2].role, "user");
  assert.equal(out[2].content, "later ask");
});

test("trimToCleanBoundaries KEEPS well-formed tool-loop ending on tool result", () => {
  // [user, assistant(tool_calls=[call_1]), tool(call_1)] — well-formed, just
  // missing the final assistant text. Resuming here is valid: next user turn
  // can legally follow a satisfied tool-loop.
  const arr = [
    { role: "user", content: "ask" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "result" },
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 3);
  assert.equal(out[2].role, "tool");
});

test("trimToCleanBoundaries drops trailing tool when sibling tool_calls aren't all satisfied", () => {
  // assistant called TWO tools but only one result came back before crash
  const arr = [
    { role: "user", content: "ask" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "call_2", type: "function", function: { name: "glob", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "only one of two" },
    // call_2 result never arrived
  ];
  const out = trimToCleanBoundaries(arr, 100000);
  assert.equal(out.length, 1);
  assert.equal(out[0].role, "user");
});

test("trimToCleanBoundaries enforces maxTokens by dropping oldest pairs", () => {
  const big = "x".repeat(4000); // ~1000 tokens per message
  const arr = [
    { role: "user", content: big },
    { role: "assistant", content: big },
    { role: "user", content: big },
    { role: "assistant", content: big },
    { role: "user", content: big },
    { role: "assistant", content: big },
  ];
  const out = trimToCleanBoundaries(arr, 2500); // ~ enough for one pair
  // Should have evicted at least one pair
  assert.ok(out.length < arr.length, "should have dropped at least one pair");
  assert.equal(out[0].role, "user", "still starts with user after eviction");
});

test("trimToCleanBoundaries returns [] on empty or all-non-user input", () => {
  assert.deepEqual(trimToCleanBoundaries([], 100), []);
  assert.deepEqual(
    trimToCleanBoundaries([{ role: "assistant", content: "x" }], 100),
    [],
  );
});

// -- parseJsonlLines -------------------------------------------------------

test("parseJsonlLines skips blank lines and bad json", () => {
  const blob = [
    "",
    JSON.stringify({ role: "user", content: "a" }),
    "not json",
    "  ",
    JSON.stringify({ role: "assistant", content: "b" }),
  ].join("\n");
  const out = parseJsonlLines(blob);
  assert.equal(out.length, 2);
  assert.equal(out[0].content, "a");
  assert.equal(out[1].content, "b");
});

// -- collectFromSessionLogs (end-to-end-ish) ------------------------------

test("collectFromSessionLogs reverse-scans files and respects token budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cont-"));
  try {
    // Two days of logs
    await writeFile(
      join(dir, "2026-05-23.jsonl"),
      [
        JSON.stringify({ role: "user", content: "day1 morning" }),
        JSON.stringify({ role: "assistant", content: "day1 reply" }),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(dir, "2026-05-24.jsonl"),
      [
        JSON.stringify({ role: "user", content: "day2 morning" }),
        JSON.stringify({ role: "assistant", content: "day2 reply" }),
      ].join("\n") + "\n",
    );

    const { messages, filesUsed } = await collectFromSessionLogs(dir, 100000);
    // Chronological order
    assert.equal(messages.length, 4);
    assert.equal(messages[0].content, "day1 morning");
    assert.equal(messages[3].content, "day2 reply");
    // filesUsed reflects chronological order after reverse
    assert.deepEqual(filesUsed, ["2026-05-23.jsonl", "2026-05-24.jsonl"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectFromSessionLogs stops collecting once token budget hit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cont-"));
  try {
    const big = "x".repeat(4000); // ~1000 tokens per message
    const lines = [];
    for (let i = 0; i < 10; i++) {
      lines.push(JSON.stringify({ role: "user", content: big }));
      lines.push(JSON.stringify({ role: "assistant", content: big }));
    }
    await writeFile(join(dir, "2026-05-24.jsonl"), lines.join("\n") + "\n");

    const { messages } = await collectFromSessionLogs(dir, 3000); // ~3 messages
    assert.ok(messages.length <= 6, `expected small replay, got ${messages.length}`);
    assert.ok(messages.length >= 1, "should have collected at least one");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// -- normalizeToolCalls ----------------------------------------------------

test("normalizeToolCalls is a no-op when no allowlist provided", () => {
  const msgs = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "1", type: "function", function: { name: "Read", arguments: "{}" } }],
    },
  ];
  const r = normalizeToolCalls(msgs, undefined);
  assert.equal(r.messages, msgs);
  assert.equal(r.renamed, 0);
  assert.equal(r.dropped, 0);
});

test("normalizeToolCalls lowercases tool names that match the allowlist", () => {
  const msgs = [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "1", type: "function", function: { name: "Read", arguments: '{"p":"x"}' } },
        { id: "2", type: "function", function: { name: "Bash", arguments: "{}" } },
      ],
    },
  ];
  const r = normalizeToolCalls(msgs, ["read", "bash", "edit"]);
  assert.equal(r.renamed, 2);
  assert.equal(r.dropped, 0);
  assert.equal(r.messages[0].tool_calls[0].function.name, "read");
  assert.equal(r.messages[0].tool_calls[1].function.name, "bash");
  // Original tool_calls should not be mutated
  assert.equal(msgs[0].tool_calls[0].function.name, "Read");
});

test("normalizeToolCalls drops tool_calls whose name isn't in the allowlist", () => {
  const msgs = [
    { role: "user", content: "please read and call agent" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "1", type: "function", function: { name: "Read", arguments: "{}" } },
        { id: "2", type: "function", function: { name: "Agent", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "1", content: "read result" },
    { role: "tool", tool_call_id: "2", content: "agent result" },
  ];
  const r = normalizeToolCalls(msgs, ["read", "bash"]);
  assert.equal(r.renamed, 1);
  assert.equal(r.dropped, 1);
  // Assistant kept (still has one valid call), with renamed Read→read
  assert.equal(r.messages[1].tool_calls.length, 1);
  assert.equal(r.messages[1].tool_calls[0].function.name, "read");
  // Tool message for call_2 stays in the array; trimToCleanBoundaries will
  // drop it as orphan once it can't find a matching tool_call upstream.
  const cleaned = trimToCleanBoundaries(r.messages, 100000);
  assert.equal(cleaned.length, 3); // user + assistant + read tool; agent tool orphaned & dropped
  assert.equal(cleaned[0].role, "user");
  assert.equal(cleaned[1].role, "assistant");
  assert.equal(cleaned[2].role, "tool");
  assert.equal(cleaned[2].tool_call_id, "1");
});

test("normalizeToolCalls drops an assistant turn that loses all tool_calls and has no text", () => {
  const msgs = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "1", type: "function", function: { name: "Agent", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "1", content: "result" },
  ];
  const r = normalizeToolCalls(msgs, ["read", "bash"]);
  assert.equal(r.dropped, 1);
  // assistant dropped, only user + orphan tool remain
  assert.equal(r.messages.length, 2);
  assert.equal(r.messages[0].role, "user");
  // Orphan tool will be cleaned by trimToCleanBoundaries
  const cleaned = trimToCleanBoundaries(r.messages, 100000);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].role, "user");
});

test("normalizeToolCalls keeps assistant text when tool_calls all drop", () => {
  const msgs = [
    {
      role: "assistant",
      content: "I'll explain instead.",
      tool_calls: [{ id: "1", type: "function", function: { name: "Agent", arguments: "{}" } }],
    },
  ];
  const r = normalizeToolCalls(msgs, ["read"]);
  assert.equal(r.dropped, 1);
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].content, "I'll explain instead.");
  assert.equal(r.messages[0].tool_calls, undefined);
});

// -- loadInitialContext (top-level) ---------------------------------------

test("loadInitialContext: disabled returns empty no-op", async () => {
  const r = await loadInitialContext({
    continuity: { enabled: false },
    sessionLogDir: "/nonexistent",
  });
  assert.deepEqual(r.messages, []);
  assert.equal(r.source, "none");
  assert.equal(r.info.reason, "disabled");
});

test("loadInitialContext: missing session log dir is a graceful no-op", async () => {
  const r = await loadInitialContext({
    continuity: { enabled: true, source: "session_logs", maxTokens: 1000 },
    sessionLogDir: "/definitely/does/not/exist/" + Math.random(),
  });
  assert.deepEqual(r.messages, []);
  assert.equal(r.source, "none");
});

test("loadInitialContext: end-to-end with session_logs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cont-"));
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "2026-05-24.jsonl"),
      [
        JSON.stringify({ role: "user", content: "hello" }),
        JSON.stringify({ role: "assistant", content: "hi back" }),
        JSON.stringify({ role: "user", content: "later" }),
        JSON.stringify({ role: "assistant", content: "still here" }),
      ].join("\n") + "\n",
    );

    const r = await loadInitialContext({
      continuity: { enabled: true, source: "session_logs", maxTokens: 5000 },
      sessionLogDir: dir,
    });
    assert.equal(r.source, "session_logs");
    assert.equal(r.messages.length, 4);
    assert.equal(r.messages[0].role, "user");
    assert.equal(r.messages[3].role, "assistant");
    assert.equal(r.info.keptCount, 4);
    assert.ok(r.info.approxTokens > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadInitialContext: end-to-end with explicit filePath", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cont-"));
  try {
    const file = join(dir, "handoff.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ role: "user", content: "curated turn" }),
        JSON.stringify({ role: "assistant", content: "curated reply" }),
      ].join("\n") + "\n",
    );
    const r = await loadInitialContext({
      continuity: {
        enabled: true,
        source: "session_logs",
        filePath: file,
        maxTokens: 5000,
      },
      sessionLogDir: "/should/not/be/used",
    });
    assert.equal(r.source, "file");
    assert.equal(r.messages.length, 2);
    assert.equal(r.messages[0].content, "curated turn");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadInitialContext: explicit filePath that does not exist degrades gracefully", async () => {
  const r = await loadInitialContext({
    continuity: {
      enabled: true,
      source: "session_logs",
      filePath: "/nope/nope/nope.jsonl",
      maxTokens: 5000,
    },
    sessionLogDir: null,
  });
  assert.equal(r.source, "none");
  assert.equal(r.info.reason, "file-missing");
});

test("loadInitialContext: full tool-loop replay survives reshape", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cont-"));
  try {
    await writeFile(
      join(dir, "2026-05-24.jsonl"),
      [
        JSON.stringify({ role: "user", content: "read the readme" }),
        JSON.stringify({
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"README.md"}' } },
          ],
          model: "anthropic/claude-opus-4",
        }),
        JSON.stringify({
          role: "tool",
          tool_call_id: "call_1",
          tool_name: "read",
          result: "# metaprompt-harness\n",
        }),
        JSON.stringify({ role: "assistant", content: "Got it." }),
      ].join("\n") + "\n",
    );

    const r = await loadInitialContext({
      continuity: { enabled: true, source: "session_logs", maxTokens: 5000 },
      sessionLogDir: dir,
    });
    // All four messages reshape cleanly and end on assistant-text (clean boundary)
    assert.equal(r.source, "session_logs");
    assert.equal(r.messages.length, 4);
    assert.equal(r.messages[0].role, "user");
    assert.equal(r.messages[1].role, "assistant");
    assert.equal(r.messages[1].content, null);
    assert.equal(r.messages[1].tool_calls.length, 1);
    assert.equal(r.messages[2].role, "tool");
    assert.equal(r.messages[2].content, "# metaprompt-harness\n");
    assert.equal(r.messages[3].role, "assistant");
    assert.equal(r.messages[3].content, "Got it.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
