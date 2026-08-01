/**
 * Basic smoke tests for the harness modules.
 * Run with: node --test test/
 *
 * These tests do not make real API calls. They verify module wiring,
 * parsing, context eviction, and tool definitions load.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "path";
import { ContextBuffer } from "../src/context.js";
import { estimateTokens, estimateMessageTokens } from "../src/tokens.js";
import { applyAnthropicCaching, isAnthropicCached } from "../src/providers/caching.js";
import { isDeepSeekThinking, ensureReasoningContentOnAssistants, mapReasoningLevel } from "../src/providers/deepseek-compat.js";
import { getDefinitions } from "../src/tools/index.js";
import { DEFAULT_PROVIDERS, resolveProvider } from "../src/providers/index.js";

test("estimateTokens approximates chars/4", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("hello world"), 3);
  assert.equal(estimateTokens("a".repeat(40)), 10);
});

test("estimateMessageTokens handles string and array content", () => {
  assert.ok(estimateMessageTokens({ role: "user", content: "hi" }) >= 1);
  assert.ok(
    estimateMessageTokens({
      role: "assistant",
      content: [
        { type: "text", text: "hello" },
        { type: "thinking", thinking: "longer thought sequence here" },
      ],
    }) > 0,
  );
});

test("estimateMessageTokens counts assistant tool_calls payload", () => {
  // A tool-call turn with null content must NOT estimate as ~0 tokens — the
  // function name + arguments are real bytes sent to the provider. Regression
  // guard for the silent context-window overflow (opaque upstream 400) that
  // wedged a tool-heavy agent whose estimate stayed under ceiling while the
  // real request exceeded the model window.
  const args = JSON.stringify({ command: "x".repeat(400) });
  const msg = {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "call_1", type: "function", function: { name: "bash", arguments: args } },
    ],
  };
  // Must reflect the arguments payload, not just the ~4 token overhead.
  assert.ok(
    estimateMessageTokens(msg) >= estimateTokens(args),
    "tool_calls arguments must be counted toward the estimate",
  );
  // And a null-content tool-call turn must out-weigh a trivial text turn.
  assert.ok(
    estimateMessageTokens(msg) > estimateMessageTokens({ role: "user", content: "hi" }),
  );
});

test("ContextBuffer evicts oldest pairs when ceiling exceeded", () => {
  const buf = new ContextBuffer({ unit: "tokens", ceiling: 100, floor: 50 });
  for (let i = 0; i < 50; i++) {
    buf.add({ role: "user", content: "x".repeat(50) });
    buf.add({ role: "assistant", content: "y".repeat(50) });
  }
  assert.ok(buf.size() <= buf.floor + 50, "size should be near floor after evictions");
  assert.ok(buf.evictionCount > 0, "should have evicted at least once");
});

test("ContextBuffer message-pair unit counts pairs correctly", () => {
  const buf = new ContextBuffer({ unit: "pairs", ceiling: 3, floor: 1 });
  buf.add({ role: "user", content: "1" });
  buf.add({ role: "assistant", content: "1a" });
  buf.add({ role: "user", content: "2" });
  buf.add({ role: "assistant", content: "2a" });
  buf.add({ role: "user", content: "3" });
  buf.add({ role: "assistant", content: "3a" });
  buf.add({ role: "user", content: "4" }); // should trigger eviction
  buf.add({ role: "assistant", content: "4a" });
  assert.ok(buf.size() <= 3, "size should not exceed ceiling for long");
});

test("isAnthropicCached matches Opus/Sonnet/Haiku regardless of slashes", () => {
  assert.ok(isAnthropicCached("anthropic/claude-opus-4"));
  assert.ok(isAnthropicCached("anthropic/claude-sonnet-4.5"));
  assert.ok(isAnthropicCached("claude-haiku-4"));
  assert.ok(!isAnthropicCached("hf:zai-org/GLM-5"));
  assert.ok(!isAnthropicCached("deepseek/deepseek-v4-pro"));
});

test("applyAnthropicCaching adds cache_control on system + last assistant", () => {
  const messages = [
    { role: "system", content: "you are a helpful agent" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "still here" },
  ];
  applyAnthropicCaching(messages);
  assert.ok(Array.isArray(messages[0].content));
  assert.equal(messages[0].content[0].cache_control?.type, "ephemeral");
  assert.ok(Array.isArray(messages[2].content));
  assert.equal(messages[2].content[0].cache_control?.type, "ephemeral");
});

test("isDeepSeekThinking matches v4 variants", () => {
  assert.ok(isDeepSeekThinking("deepseek/deepseek-v4-pro"));
  assert.ok(isDeepSeekThinking("deepseek-v4-flash"));
  assert.ok(!isDeepSeekThinking("deepseek/deepseek-v3.2"));
  assert.ok(!isDeepSeekThinking("anthropic/claude-opus-4"));
});

test("ensureReasoningContentOnAssistants adds empty field where missing", () => {
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "again" },
    { role: "assistant", content: "yes", reasoning_content: "prior thinking" },
  ];
  ensureReasoningContentOnAssistants(messages);
  assert.equal(messages[1].reasoning_content, "");
  assert.equal(messages[3].reasoning_content, "prior thinking");
});

test("mapReasoningLevel maps to deepseek levels", () => {
  assert.equal(mapReasoningLevel("off"), null);
  assert.equal(mapReasoningLevel("low"), "high");
  assert.equal(mapReasoningLevel("medium"), "high");
  assert.equal(mapReasoningLevel("high"), "high");
  assert.equal(mapReasoningLevel("xhigh"), "max");
});

test("getDefinitions returns tool definitions for allowlist", () => {
  const defs = getDefinitions(["read", "write"]);
  assert.equal(defs.length, 2);
  assert.equal(defs[0].function.name, "read");
  assert.equal(defs[1].function.name, "write");
});

test("getDefinitions defaults to all tools when no allowlist given", () => {
  const defs = getDefinitions();
  const names = defs.map((d) => d.function.name).sort();
  assert.deepEqual(names, ["bash", "chat_send", "edit", "glob", "grep", "pause_for_operator", "read", "remember_the_experience", "rest_the_wheel", "vitals", "write"]);
});

test("ollama provider resolves through the OpenAI-compat adapter", () => {
  assert.equal(DEFAULT_PROVIDERS.ollama.baseUrl, "https://ollama.com/v1");
  assert.equal(DEFAULT_PROVIDERS.ollama.adapter, "openai-compat");
  assert.equal(DEFAULT_PROVIDERS.ollama.apiKeyEnv, "OLLAMA_API_KEY");
  process.env.OLLAMA_API_KEY = "test-ollama-key";
  const p = resolveProvider("ollama");
  assert.equal(p.baseUrl, "https://ollama.com/v1");
  assert.equal(p.apiKey, "test-ollama-key");
  assert.equal(p.adapter, "openai-compat");
  // Ollama cloud model IDs must not be mistaken for Anthropic cache targets.
  assert.ok(!isAnthropicCached("gpt-oss:120b"));
});

test("deepseek provider resolves through the OpenAI-compat adapter", () => {
  assert.equal(DEFAULT_PROVIDERS.deepseek.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(DEFAULT_PROVIDERS.deepseek.adapter, "openai-compat");
  assert.equal(DEFAULT_PROVIDERS.deepseek.apiKeyEnv, "DEEPSEEK_API_KEY");
  process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
  const p = resolveProvider("deepseek");
  assert.equal(p.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(p.apiKey, "test-deepseek-key");
  assert.equal(p.adapter, "openai-compat");
  // Some providers use bare model ids (e.g. "glm-5.1") — must not be mistaken
  // for Anthropic cache targets despite "glm"/"claude"-free naming.
  assert.ok(!isAnthropicCached("glm-5.1"));
  // But deepseek-v4-* served here IS a DeepSeek thinking model.
  assert.ok(isDeepSeekThinking("deepseek-v4-flash"));
});

test("config: example config.json loads", async () => {
  const { loadConfig } = await import("../src/config.js");
  const path = resolve("./examples/example.config.json");
  const c = await loadConfig(path);
  assert.equal(c.agentName, "ExampleAgent");
  assert.equal(c.operatorName, "operator");
  assert.equal(c.context.unit, "tokens");
  assert.equal(c.defaultModel.provider, "openrouter");
});

test("metaprompts: example metaprompts load with front-matter parsed", async () => {
  const { load } = await import("../src/metaprompts.js");
  const path = resolve("./examples/metaprompts");
  const mps = await load(path);
  assert.ok(mps.length >= 6);
  // 04_tend has front-matter with reasoning: medium
  const tend = mps.find((m) => m.name.includes("tend"));
  assert.ok(tend, "tend metaprompt should be present");
  assert.equal(tend.metaprompt_model?.reasoning, "medium");
  // 01_land has no front-matter
  const land = mps.find((m) => m.name.includes("land"));
  assert.equal(land.metaprompt_model, undefined);
});
