/**
 * GLM native tool-call text sanitation.
 *
 * Background: GLM-family models (zai-org/GLM-5, GLM-5.1) emit tool calls in a
 * native XML-ish text format when they decide to act but have NO structured
 * tool-calling channel available — i.e. when the request advertised `tools: []`.
 * The metaprompt AUTHOR call is exactly that case: it is tool-less by design
 * (its only job is to write the next prompt). When GLM ignores "write back just
 * the prompt" and tries to *act*, it dumps the call as literal text like:
 *
 *   <tool_call>bash<arg_key>command</arg_key><arg_value>ls -la</arg_value></tool_call>
 *
 * with several observed variants: a missing `</arg_key>`, a doubled
 * `<arg_value><arg_value>`, multiple concatenated blocks, optional prose before
 * the blocks, and (rarely) a dangling `<tool_call>` with no closing tag from a
 * truncated generation.
 *
 * Since an author's output should be a clean PROMPT, this native syntax is
 * always spurious there. We STRIP it (we deliberately do NOT parse-and-execute:
 * the scaffolding is inconsistent enough that reconstructing a shell command to
 * run would risk executing a misparsed one). Stripping is intentionally scoped
 * to the author paths — NOT applied globally in the provider — because a
 * legitimate response (e.g. a agent writing *about* this very issue) may
 * contain the literal string and must be preserved.
 */

// Well-formed block: opening tag through the nearest closing tag.
const NATIVE_BLOCK_RE = /<tool_call>[\s\S]*?<\/tool_call>/g;
// Any leftover scaffolding tag (orphans after block removal, or a dangling open).
const SCAFFOLD_TAG_RE = /<\/?(?:tool_call|arg_key|arg_value)>/g;

/** True if the text contains GLM native tool-call syntax. */
export function hasNativeToolCalls(text) {
  return typeof text === "string" && text.includes("<tool_call>");
}

/**
 * Remove GLM native tool-call text from a string, returning the cleaned prose.
 *
 * Steps:
 *   1. Drop every well-formed `<tool_call>…</tool_call>` block.
 *   2. If a dangling `<tool_call>` remains (truncated generation, no closing
 *      tag), drop from that point to end-of-string — everything after an
 *      unclosed tool-call open is tool-call payload, not prose.
 *   3. Remove any orphan scaffolding tags left behind.
 *   4. Tidy the whitespace the removals leave (collapse 3+ newlines, trim).
 *
 * Non-string input returns "" so callers can use `|| fallback`.
 */
export function stripNativeToolCalls(text) {
  if (typeof text !== "string") return "";
  let out = text.replace(NATIVE_BLOCK_RE, "");
  const dangling = out.indexOf("<tool_call>");
  if (dangling !== -1) out = out.slice(0, dangling);
  out = out.replace(SCAFFOLD_TAG_RE, "");
  out = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return out;
}
