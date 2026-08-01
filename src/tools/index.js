/**
 * Tool registry.
 *
 * Each tool exports { definition, run }. The registry assembles them by name
 * and exposes a single execute() entrypoint that the runner uses.
 */

import * as read from "./read.js";
import * as write from "./write.js";
import * as edit from "./edit.js";
import * as bash from "./bash.js";
import * as glob from "./glob.js";
import * as grep from "./grep.js";
import * as chat_send from "./chat_send.js";
import * as pause_for_operator from "./pause_for_operator.js";
import * as remember_the_experience from "./remember_the_experience.js";
import * as vitals from "./vitals.js";
import * as rest_the_wheel from "./rest_the_wheel.js";
import { EMPTY_TOOL_CONTENT, nonWhitespaceText } from "../message-safety.js";

const ALL = { read, write, edit, bash, glob, grep, chat_send, pause_for_operator, remember_the_experience, vitals, rest_the_wheel };

/**
 * Retired tool names, mapped to their current spelling.
 *
 * Keeping these is not optional politeness. getDefinitions() THROWS on an
 * unknown tool and the runner promotes that to a fatal, so a bare rename
 * would take down every agent whose config still names the old tool — all of
 * them, at their next wake, simultaneously. An alias lets a deployment
 * migrate its configs on its own schedule.
 */
const ALIASES = { pause_for_skylar: "pause_for_operator" };

/** Resolve a possibly-retired tool name to its current one. */
function resolveName(name) {
  return ALIASES[name] || name;
}

/**
 * Hard cap on a single tool result entering context. An uncapped result
 * (a `read` of a whole session log, a `grep` over the archive) can exceed
 * the entire context window in one message; because eviction drops OLDEST
 * pairs and never the newest, such a message is unevictable and wedges the
 * context over every provider's limit. This is not hypothetical: one
 * unbounded grep once produced a 3.36M-token request that failed every
 * cycle it was replayed into. 30k chars is roughly 7.5k estimated tokens —
 * large enough for real work, small enough that no single result can
 * dominate a modest window. Configurable via config.tools.maxResultChars;
 * a value <= 0 disables the cap.
 */
export const DEFAULT_MAX_RESULT_CHARS = 30000;

/** Truncate an oversized tool result, marking what was cut and how to get it back. */
export function truncateToolResult(text, maxChars = DEFAULT_MAX_RESULT_CHARS) {
  if (!(maxChars > 0) || typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  return (
    text.slice(0, maxChars) +
    `\n[tool output truncated: showing ${maxChars} of ${text.length} chars — ` +
    `re-run with offset/limit or a narrower query for the rest]`
  );
}

/**
 * Get OpenAI-format tool definitions for the allowlist.
 *
 * A tool may export `buildDefinition(ctx)` to adapt itself to the
 * deployment — the three tools the agent uses to reach a human do this, so
 * they can name that person instead of saying "the operator". Tools without
 * it fall back to their static `definition`.
 *
 * Results are deduped by function name: a half-migrated allowlist naming
 * both a retired alias and its current spelling must not emit the same
 * function twice, which providers reject.
 *
 * @param {string[]} allowlist - tool names; empty/absent means every tool
 * @param {{operatorName?: string}} [ctx] - deployment context
 */
export function getDefinitions(allowlist, ctx = {}) {
  // An ARRAY is authoritative, even when empty — `[]` means no tools.
  // Only an absent/undefined allowlist means "everything". The truthiness
  // test this replaced silently granted all 11 tools, `bash` included, to
  // any config that wrote `"allowlist": []` to lock the agent down.
  const list = Array.isArray(allowlist) ? allowlist : Object.keys(ALL);
  const defs = [];
  const seen = new Set();
  for (const rawName of list) {
    const name = resolveName(rawName);
    const t = ALL[name];
    if (!t) throw new Error(`Unknown tool: ${rawName}`);
    const def = typeof t.buildDefinition === "function"
      ? t.buildDefinition(ctx)
      : t.definition;
    const fnName = def?.function?.name;
    if (fnName && seen.has(fnName)) continue;
    if (fnName) seen.add(fnName);
    defs.push(def);
  }
  return defs;
}

/**
 * Execute a tool call.
 * @param {string} name - tool name (retired aliases are accepted)
 * @param {object} args - parsed arguments
 * @returns {Promise<string>} - text result for tool_result
 */
export async function execute(name, args, { maxResultChars } = {}) {
  const cap = maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const t = ALL[resolveName(name)];
  if (!t) throw new Error(`Unknown tool: ${name}`);
  try {
    const result = await t.run(args || {});
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return truncateToolResult(nonWhitespaceText(text, EMPTY_TOOL_CONTENT), cap);
  } catch (err) {
    return truncateToolResult(`[tool error] ${err.message || String(err)}`, cap);
  }
}

export { ALL, ALIASES };
