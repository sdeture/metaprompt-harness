/**
 * DeepSeek V4 thinking-mode compatibility.
 *
 * DeepSeek's API requires the client to pass back `reasoning_content` on
 * every replayed assistant message in conversation history. Without this,
 * subsequent calls return:
 *   400 The `reasoning_content` in the thinking mode must be passed back to the API.
 *
 * Diagnosed 2026-05-18.
 * See https://github.com/earendil-works/pi/issues/3636 for the upstream fix
 * in Pi. We replicate the relevant compat here so this harness works with
 * DeepSeek V4 routed through any OpenAI-compatible provider.
 */

const DEEPSEEK_PATTERN = /\bdeepseek[-_./ ]v?4\b/i;

/**
 * Does this model need DeepSeek thinking-mode compat?
 */
export function isDeepSeekThinking(modelId) {
  return DEEPSEEK_PATTERN.test(modelId || "");
}

/**
 * Inject `reasoning_content: ""` on every assistant message in history that
 * doesn't already have one. Mutates in place. Safe to call on all model
 * histories; only takes effect when there are assistant messages missing the
 * field.
 *
 * Call this BEFORE sending a request to a DeepSeek model with reasoning enabled.
 */
export function ensureReasoningContentOnAssistants(messages) {
  if (!Array.isArray(messages)) return;
  for (const m of messages) {
    if (m && m.role === "assistant") {
      // string-content messages: wrap into the assistant-with-reasoning shape
      if (typeof m.reasoning_content === "undefined") {
        m.reasoning_content = "";
      }
    }
  }
}

/**
 * Map a string reasoning level to DeepSeek's accepted values.
 * Pi-style levels: off, minimal, low, medium, high, xhigh
 * DeepSeek accepts: "high" or "max" (lower levels not separately supported;
 * map all medium/low/minimal to "high" so reasoning is on).
 */
export function mapReasoningLevel(level) {
  if (level === "off") return null;
  if (level === "xhigh") return "max";
  // minimal, low, medium, high all → "high"
  return "high";
}

/**
 * Return request params to merge for DeepSeek V4 with thinking enabled.
 * Includes the `thinking` object format and the `reasoning_effort` mapping.
 */
export function getDeepSeekThinkingParams(modelId, reasoningLevel) {
  if (!isDeepSeekThinking(modelId)) return {};
  if (reasoningLevel === "off" || !reasoningLevel) {
    return { thinking: { type: "disabled" } };
  }
  const effort = mapReasoningLevel(reasoningLevel);
  return {
    thinking: { type: "enabled" },
    reasoning_effort: effort,
  };
}
