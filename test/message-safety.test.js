import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer } from "../src/context.js";
import { parseSessionLogLine } from "../src/continuity.js";
import { applyAnthropicCaching } from "../src/providers/caching.js";
import { callProvider } from "../src/providers/index.js";
import {
  EMPTY_ASSISTANT_CONTENT,
  EMPTY_TOOL_CONTENT,
  sanitizeOutboundMessages,
} from "../src/message-safety.js";

function makeResponseRunner(provider) {
  const runner = new Runner("/unused/config.json");
  runner.config = { maxToolIterations: 3 };
  runner.state = { cycleIndex: 0 };
  runner.sessionLog = { record: async () => {} };
  runner.archive = { record: async () => {} };
  runner._baseMessages = (context) => context.get().slice();
  runner._callProvider = provider;
  return runner;
}

function assertNoBlankText(messages) {
  for (const message of messages) {
    if (typeof message?.content === "string") {
      assert.ok(
        message.content.trim(),
        "400 Bad Request: messages: text content blocks must contain non-whitespace text",
      );
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "text") {
        assert.ok(
          typeof block.text === "string" && block.text.trim(),
          "400 Bad Request: messages: text content blocks must contain non-whitespace text",
        );
      }
    }
  }
}

test("empty terminal assistant reply stays nonblank through Anthropic caching", async () => {
  const context = new ContextBuffer();
  context.add({ role: "user", content: "scratch prompt" });
  const logged = [];
  const runner = makeResponseRunner(async () => ({
    content: "",
    reasoning: "",
    tool_calls: [],
    usage: null,
  }));
  runner.sessionLog = { record: async (entry) => logged.push(entry) };

  await runner._respondWithTools({
    context,
    model: { modelId: "anthropic/claude-opus-4" },
    tools: [],
    sourceLabel: "repro",
  });

  assert.equal(context.get().at(-1).content, EMPTY_ASSISTANT_CONTENT);
  assert.equal(logged.at(-1).content, EMPTY_ASSISTANT_CONTENT);

  const outbound = [
    { role: "system", content: "system" },
    ...structuredClone(context.get()),
    { role: "user", content: "next prompt" },
  ];
  applyAnthropicCaching(outbound);
  assertNoBlankText(outbound);
});

test("empty file read cannot poison the next tool-loop request", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-empty-tool-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const emptyPath = join(dir, "empty.txt");
  await writeFile(emptyPath, "", "utf-8");

  let calls = 0;
  const runner = makeResponseRunner(async ({ messages }) => {
    calls++;
    if (calls === 1) {
      return {
        content: "",
        reasoning: "",
        tool_calls: [
          {
            id: "read-empty",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: emptyPath }),
            },
          },
        ],
        usage: null,
      };
    }
    assertNoBlankText(messages);
    assert.equal(messages.at(-1).content, EMPTY_TOOL_CONTENT);
    return {
      content: "done",
      reasoning: "",
      tool_calls: [],
      usage: null,
    };
  });
  const context = new ContextBuffer();
  context.add({ role: "user", content: "read the empty file" });

  await runner._respondWithTools({
    context,
    model: { modelId: "scratch" },
    tools: [],
    sourceLabel: "repro",
  });

  assert.equal(calls, 2);
  assert.equal(context.get().at(-2).content, EMPTY_TOOL_CONTENT);
  assert.equal(context.get().at(-1).content, "done");
});

test("provider boundary sanitizes legacy snapshot and nested block shapes", async (t) => {
  const legacy = [
    { role: "system", content: "system" },
    { role: "user", content: "prompt" },
    { role: "assistant", content: "\n\t" },
    { role: "tool", tool_call_id: "old-tool", content: "\n" },
    {
      role: "user",
      content: [
        { type: "text", text: " " },
        {
          type: "tool_result",
          tool_use_id: "old-tool",
          content: [{ type: "text", text: "\n" }],
        },
      ],
    },
    {
      role: "assistant",
      content: " ",
      tool_calls: [
        {
          id: "next-tool",
          type: "function",
          function: { name: "read", arguments: "{}" },
        },
      ],
    },
  ];
  const original = structuredClone(legacy);
  const safe = sanitizeOutboundMessages(legacy);

  assert.deepEqual(legacy, original, "sanitizer must not mutate live context");
  assert.equal(safe[2].content, EMPTY_ASSISTANT_CONTENT);
  assert.equal(safe[3].content, EMPTY_TOOL_CONTENT);
  assert.equal(safe[4].content.length, 1, "blank sibling text block was removed");
  assert.equal(safe[4].content[0].content, EMPTY_TOOL_CONTENT);
  assert.equal(safe[5].content, null, "tool-only assistant content stays null");

  const originalFetch = globalThis.fetch;
  let sentBody;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  await callProvider({
    messages: legacy,
    tools: [],
    modelConfig: {
      provider: "custom",
      modelId: "anthropic/claude-opus-4",
      caching: "enabled",
    },
    configProviders: {
      custom: { baseUrl: "https://scratch.invalid/v1", apiKey: "scratch" },
    },
  });

  assertNoBlankText(sentBody.messages);
});

test("continuity never rebuilds blank prompt or tool content", () => {
  assert.equal(
    parseSessionLogLine(JSON.stringify({ role: "user", content: "\n\t" })),
    null,
  );
  assert.deepEqual(
    parseSessionLogLine(
      JSON.stringify({
        role: "tool",
        tool_call_id: "legacy-empty-read",
        result: "\n",
      }),
    ),
    {
      role: "tool",
      tool_call_id: "legacy-empty-read",
      content: EMPTY_TOOL_CONTENT,
    },
  );
});
