/**
 * Caching rules per provider/model.
 *
 * Caching is prefix-based: we mark a point in the message list as a cache
 * breakpoint, and the provider caches the prefix up to that point. Subsequent
 * calls with the same prefix hit the cache.
 *
 * Different providers use different mechanisms:
 * - Anthropic (direct, or via OpenRouter/Zenmux): cache_control on content block
 * - Mistral 3.5 Medium: prompt_cache parameter (see mistral.js)
 * - Others: typically automatic, no marking needed
 */

const ANTHROPIC_PATTERN = /\b(opus|sonnet|haiku)\b/i;
const MISTRAL_PATTERN = /\bmistral\b/i;

/**
 * Does this model use Anthropic-style cache_control markings?
 */
export function isAnthropicCached(modelId) {
  return ANTHROPIC_PATTERN.test(modelId || "");
}

/**
 * Does this model use Mistral-style caching?
 */
export function isMistralCached(modelId) {
  return MISTRAL_PATTERN.test(modelId || "");
}

/**
 * Apply Anthropic-style cache_control to a message list.
 *
 * Mutates the last user message (the cache breakpoint) by wrapping its content
 * into a content-block array with cache_control set on the final block.
 *
 * This works for OpenRouter and Zenmux when routing to Anthropic models. The
 * OpenAI-style chat-completions endpoint passes cache_control through to
 * Anthropic via OpenRouter's and Zenmux's compatibility layers.
 *
 * @param {Array<object>} messages - mutated in place
 * @param {object} opts
 * @param {boolean} [opts.cacheSystem=true] - also cache the system message if present
 */
export function applyAnthropicCaching(messages, opts = {}) {
  const { cacheSystem = true } = opts;
  if (!Array.isArray(messages) || messages.length === 0) return;

  // 1. Cache the system message (the biggest, most stable prefix)
  if (cacheSystem) {
    const sys = messages[0];
    if (sys && sys.role === "system") {
      sys.content = toBlocksWithCache(sys.content);
    }
  }

  // 2. Cache the last message of context-before-current-turn.
  // Heuristic: cache the last assistant message in the list (the most recent
  // stable prefix before the new user turn that's about to be added).
  // If there are no assistant messages yet, cache the last user message.
  let breakpointIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      breakpointIdx = i;
      break;
    }
  }
  if (breakpointIdx === -1) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user" && i !== 0) {
        breakpointIdx = i;
        break;
      }
    }
  }
  if (breakpointIdx > 0) {
    messages[breakpointIdx].content = toBlocksWithCache(messages[breakpointIdx].content);
  }
}

/**
 * Convert a string-or-blocks content into a blocks array with cache_control
 * on the last block. If already an array, mutate; if a string, wrap.
 */
function toBlocksWithCache(content) {
  let blocks;
  if (typeof content === "string") {
    blocks = [{ type: "text", text: content }];
  } else if (Array.isArray(content)) {
    blocks = content.map((b) => ({ ...b }));
  } else {
    return content; // unknown shape; don't touch
  }
  if (blocks.length > 0) {
    const last = blocks[blocks.length - 1];
    last.cache_control = { type: "ephemeral" };
  }
  return blocks;
}

/**
 * Apply Mistral-style caching. Returns extra request params to merge in.
 *
 * As of 2026-05, Mistral 3.5 Medium supports caching when configured. See:
 *   https://docs.mistral.ai/capabilities/prompt-caching/   (verify before relying on hits)
 *
 * The mechanism is to send `prompt_cache: { mode: "auto" }` on the request,
 * which tells Mistral to cache the system + early-message prefix. Cache hits
 * are reported in the response usage block under `cached_tokens`.
 *
 * NOTE: This is the best-known mechanism as of the build date. Verify against
 * current Mistral docs. If their schema changes, update here.
 */
export function getMistralCachingParams(modelId, mode) {
  if (mode === "disabled") return {};
  if (!isMistralCached(modelId)) return {};
  return {
    prompt_cache: { mode: "auto" },
  };
}
