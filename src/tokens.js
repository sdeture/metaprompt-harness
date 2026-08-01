/**
 * Token estimation.
 *
 * We use chars/4 as a rough estimate. Real per-provider tokenization would be
 * more accurate but more complex. For context-window budgeting, an estimate is fine —
 * floor and ceiling are configured with this estimate in mind.
 */

/** @param {string} s */
export function estimateTokens(s) {
  if (typeof s !== "string") return 0;
  return Math.ceil(s.length / 4);
}

/**
 * Estimate tokens in a message-shaped object: { role, content }.
 * `content` may be a string or an array of content blocks.
 */
export function estimateMessageTokens(message) {
  if (!message) return 0;
  const c = message.content;
  let total = 0;
  if (typeof c === "string") {
    total = estimateTokens(c);
  } else if (Array.isArray(c)) {
    for (const block of c) {
      if (block && typeof block === "object") {
        if (typeof block.text === "string") total += estimateTokens(block.text);
        if (typeof block.thinking === "string") total += estimateTokens(block.thinking);
        if (typeof block.reasoning === "string") total += estimateTokens(block.reasoning);
        if (typeof block.reasoning_content === "string") total += estimateTokens(block.reasoning_content);
        // tool_use and tool_result content lengths
        if (typeof block.content === "string") total += estimateTokens(block.content);
      }
    }
  }
  // Assistant tool_calls carry real payload (function name + arguments JSON)
  // that is sent to the provider but lives OUTSIDE `content`. Omitting it
  // makes the estimate undercount tool-heavy turns by ~2x, so a rolling-window
  // ceiling tuned in estimated tokens never fires and the real request silently
  // overflows the model's context window (manifesting as an opaque upstream
  // 400). Count it. Structural overhead (~8 tok) per call covers the wrapping
  // keys (id, type, function) that every tool_call serializes.
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      const fn = tc?.function;
      if (fn) {
        if (typeof fn.name === "string") total += estimateTokens(fn.name);
        if (typeof fn.arguments === "string") total += estimateTokens(fn.arguments);
      }
      total += 8;
    }
  }

  // Re-passed reasoning (DeepSeek-style `reasoning_content`) is also sent in
  // the request body when present, so it counts toward the window.
  if (typeof message.reasoning_content === "string") {
    total += estimateTokens(message.reasoning_content);
  }

  // A small overhead per message for role/structure.
  return total + 4;
}

/** @param {Array<object>} messages */
export function estimateMessagesTokens(messages) {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}
