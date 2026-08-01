/**
 * OpenAI-compatible provider adapter.
 *
 * Works with: openai, openrouter, groq, together, deepseek, ollama, zenmux,
 * and any custom endpoint
 * that speaks OpenAI's /v1/chat/completions format.
 *
 * Handles:
 * - Request building from a normalized model config
 * - Anthropic-style cache_control marking (for Opus/Sonnet/Haiku via Zenmux/OpenRouter)
 * - DeepSeek V4 thinking-mode params and reasoning_content re-passing
 * - Tool calls in/out
 */

import { applyAnthropicCaching, isAnthropicCached } from "./caching.js";
import {
  isDeepSeekThinking,
  ensureReasoningContentOnAssistants,
  getDeepSeekThinkingParams,
} from "./deepseek-compat.js";
import { fetchWithRetry } from "./fetch-retry.js";

/**
 * Make a single chat-completion request.
 *
 * @param {object} opts
 * @param {Array<object>} opts.messages    - the message list (system + chat)
 * @param {Array<object>} [opts.tools]      - tool definitions (OpenAI format)
 * @param {object} opts.modelConfig         - { provider, modelId, temperature, maxTokens, reasoning, caching }
 * @param {object} opts.providerConfig      - { baseUrl, apiKey }
 * @returns {Promise<{content: string, reasoning: string, tool_calls: any[], finish_reason: string, raw: object}>}
 */
export async function call({ messages, tools, modelConfig, providerConfig }) {
  const { modelId, temperature, maxTokens, reasoning, caching } = modelConfig;
  const { baseUrl, apiKey } = providerConfig;

  // Clone so caller's messages aren't mutated.
  const msgs = structuredClone(messages);

  // Apply DeepSeek-V4 reasoning_content re-pass if applicable.
  if (isDeepSeekThinking(modelId) && reasoning && reasoning !== "off") {
    ensureReasoningContentOnAssistants(msgs);
  }

  // Apply Anthropic-style cache markers if applicable.
  if (caching !== "disabled" && isAnthropicCached(modelId)) {
    applyAnthropicCaching(msgs);
  }

  // Build request body.
  const body = {
    model: modelId,
    messages: msgs,
    stream: false,
  };
  if (typeof temperature === "number") body.temperature = temperature;
  if (maxTokens != null) body.max_tokens = maxTokens;
  if (tools && tools.length) body.tools = tools;

  // Reasoning level: pass through in the most common shape; DeepSeek gets special handling.
  if (reasoning && reasoning !== "off") {
    if (isDeepSeekThinking(modelId)) {
      Object.assign(body, getDeepSeekThinkingParams(modelId, reasoning));
    } else {
      // Generic OpenAI-compat: pass `reasoning.effort` and a top-level `reasoning_effort`
      // — providers tolerate either; OpenRouter accepts the nested form for
      // models that expose it.
      body.reasoning = { effort: reasoning };
      body.reasoning_effort = reasoning;
    }
  }

  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const resp = await fetchWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
    providerConfig.retryConfig,
  );

  const data = await resp.json();
  return normalizeResponse(data);
}

/**
 * Normalize the response into a uniform shape.
 *
 * Handles two common content shapes:
 *  1. message.content is a string (OpenAI default)
 *  2. message.content is an array of blocks (Anthropic via Zenmux/OpenRouter
 *     when extended thinking is on — typically a mix of {type:"thinking"} and
 *     {type:"text"} blocks)
 *
 * Reasoning is also extracted from:
 *  - thinking blocks in the content array (Anthropic-style)
 *  - message.reasoning_content (DeepSeek-style)
 *  - message.reasoning (other providers)
 */
function normalizeResponse(data) {
  const choice = data.choices?.[0];
  const message = choice?.message || {};
  let content = "";
  let reasoning = "";

  if (typeof message.content === "string") {
    content = message.content;
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const type = block.type;
      if (type === "text" && typeof block.text === "string") {
        content += block.text;
      } else if (type === "thinking" && typeof block.thinking === "string") {
        reasoning += (reasoning ? "\n\n" : "") + block.thinking;
      } else if (type === "reasoning" && typeof block.reasoning === "string") {
        reasoning += (reasoning ? "\n\n" : "") + block.reasoning;
      }
    }
  }

  if (!reasoning) {
    reasoning = message.reasoning_content || message.reasoning || "";
  }

  return {
    content,
    reasoning,
    tool_calls: message.tool_calls || [],
    finish_reason: choice?.finish_reason || "stop",
    usage: data.usage || null,
    raw: data,
  };
}
