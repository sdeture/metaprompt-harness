/**
 * Mistral provider.
 *
 * Mistral's chat API is OpenAI-compatible at the surface, but caching for
 * Mistral 3.5 Medium requires explicit configuration (not on by default,
 * even though the model supports it). Other Mistral models have automatic
 * caching.
 *
 * Reference: https://docs.mistral.ai/capabilities/prompt-caching/
 * (Verify schema against current docs before relying on cache hits.)
 */

import { applyAnthropicCaching, isAnthropicCached, isMistralCached, getMistralCachingParams } from "./caching.js";
import * as openaiCompat from "./openai-compat.js";
import { fetchWithRetry } from "./fetch-retry.js";

const MEDIUM_PATTERN = /\bmistral[-_./ ]?(?:3\.5[-_./ ]?)?medium\b/i;

export async function call({ messages, tools, modelConfig, providerConfig }) {
  const { modelId, caching } = modelConfig;

  // For Mistral 3.5 Medium specifically, we need to add caching params to the request.
  // For other Mistral models, caching is automatic.
  const extraParams =
    caching !== "disabled" && MEDIUM_PATTERN.test(modelId || "")
      ? getMistralCachingParams(modelId, caching)
      : {};

  // The OpenAI-compat call handles the rest. We just need to inject the extra params.
  // We do this by wrapping the modelConfig with a marker; openai-compat doesn't read
  // arbitrary keys, so we patch by calling fetch directly with the extras.
  if (Object.keys(extraParams).length === 0) {
    return openaiCompat.call({ messages, tools, modelConfig, providerConfig });
  }

  // Custom path: build the body ourselves so we can inject Mistral params.
  const msgs = structuredClone(messages);
  if (caching !== "disabled" && isAnthropicCached(modelId)) {
    // No Anthropic models via Mistral, but the helper is harmless.
    applyAnthropicCaching(msgs);
  }
  const body = {
    model: modelId,
    messages: msgs,
    stream: false,
    ...extraParams,
  };
  if (typeof modelConfig.temperature === "number") body.temperature = modelConfig.temperature;
  if (modelConfig.maxTokens != null) body.max_tokens = modelConfig.maxTokens;
  if (tools && tools.length) body.tools = tools;
  if (modelConfig.reasoning && modelConfig.reasoning !== "off") {
    body.reasoning_effort = modelConfig.reasoning;
  }

  const url = `${providerConfig.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const resp = await fetchWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${providerConfig.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    providerConfig.retryConfig,
  );
  const data = await resp.json();
  const choice = data.choices?.[0];
  const message = choice?.message || {};
  return {
    content: typeof message.content === "string" ? message.content : "",
    reasoning: message.reasoning_content || message.reasoning || "",
    tool_calls: message.tool_calls || [],
    finish_reason: choice?.finish_reason || "stop",
    usage: data.usage || null,
    raw: data,
  };
}
