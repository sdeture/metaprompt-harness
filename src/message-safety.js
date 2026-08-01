/**
 * Provider-message safety.
 *
 * Anthropic rejects text content blocks whose text is empty or whitespace.
 * Keep that invariant explicit at both message-production sites and the final
 * provider boundary, where legacy replay/snapshot content can still arrive.
 */

export const EMPTY_ASSISTANT_CONTENT = "[assistant returned no text]";
export const EMPTY_TOOL_CONTENT = "[tool returned no output]";
export const EMPTY_MESSAGE_CONTENT = "[message contained no text]";

export function hasNonWhitespaceText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function nonWhitespaceText(value, fallback = EMPTY_MESSAGE_CONTENT) {
  return hasNonWhitespaceText(value) ? value : fallback;
}

/**
 * Return a detached message list that contains no blank textual content.
 * Tool-only assistant turns keep `content: null`; blank text blocks beside a
 * structured block are removed rather than replaced with synthetic prose.
 */
export function sanitizeOutboundMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map(sanitizeMessage);
}

function sanitizeMessage(message) {
  if (!message || typeof message !== "object") return message;

  const out = { ...message };
  const hasToolCalls =
    out.role === "assistant" &&
    Array.isArray(out.tool_calls) &&
    out.tool_calls.length > 0;

  if (typeof out.content === "string") {
    if (!hasNonWhitespaceText(out.content)) {
      out.content = hasToolCalls ? null : fallbackForRole(out.role);
    }
    return out;
  }

  if (Array.isArray(out.content)) {
    const blocks = sanitizeBlocks(out.content);
    out.content =
      blocks.length > 0
        ? blocks
        : hasToolCalls
          ? null
          : fallbackForRole(out.role);
    return out;
  }

  if (out.content == null && !hasToolCalls) {
    out.content = fallbackForRole(out.role);
  }
  return out;
}

function sanitizeBlocks(blocks) {
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") {
      out.push(block);
      continue;
    }

    if (block.type === "text") {
      if (!hasNonWhitespaceText(block.text)) continue;
      out.push({ ...block });
      continue;
    }

    if (block.type === "tool_result") {
      const fixed = { ...block };
      if (typeof fixed.content === "string") {
        fixed.content = nonWhitespaceText(fixed.content, EMPTY_TOOL_CONTENT);
      } else if (Array.isArray(fixed.content)) {
        const nested = sanitizeBlocks(fixed.content);
        fixed.content = nested.length > 0 ? nested : EMPTY_TOOL_CONTENT;
      } else if (fixed.content == null) {
        fixed.content = EMPTY_TOOL_CONTENT;
      }
      out.push(fixed);
      continue;
    }

    out.push({ ...block });
  }
  return out;
}

function fallbackForRole(role) {
  if (role === "assistant") return EMPTY_ASSISTANT_CONTENT;
  if (role === "tool") return EMPTY_TOOL_CONTENT;
  return EMPTY_MESSAGE_CONTENT;
}
