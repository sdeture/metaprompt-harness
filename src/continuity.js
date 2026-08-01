/**
 * Continuity — load prior conversation back into the context buffer on startup
 * so the agent wakes with working memory, not amnesia.
 *
 * Two sources, in priority order:
 *   1. An explicit `continuity.filePath` (operator-curated jsonl), if set.
 *   2. The agent's own `session_logs/*.jsonl` files, reverse-scanned by date.
 *
 * Source records are projected back to provider-shape messages
 * (`{ role, content, tool_calls?, tool_call_id? }`), trimmed to clean pair
 * boundaries, and capped at `continuity.maxTokens`. The result is returned to
 * the runner, which `addMany`s it into the ContextBuffer immediately after
 * construction.
 *
 * Note on fidelity: `reasoning_content` is *not* persisted by session-log
 * today, so DeepSeek thinking-mode replays will lack it. This is acceptable —
 * the next call refreshes reasoning anyway.
 */

import { readFile, readdir } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { estimateMessagesTokens, estimateMessageTokens } from "./tokens.js";
import {
  EMPTY_TOOL_CONTENT,
  hasNonWhitespaceText,
  nonWhitespaceText,
} from "./message-safety.js";

/**
 * Public entry. Returns:
 *   { messages: Message[], source: "file"|"session_logs"|"none", info: {...} }
 *
 * `messages` is safe to `addMany` directly. Empty array means no-op.
 */
export async function loadInitialContext({
  continuity,
  sessionLogDir,
  toolAllowlist,
}) {
  if (!continuity || continuity.enabled === false) {
    return { messages: [], source: "none", info: { reason: "disabled" } };
  }
  const maxTokens = continuity.maxTokens > 0 ? continuity.maxTokens : 20000;

  // Branch 1: explicit file
  if (continuity.filePath) {
    if (!existsSync(continuity.filePath)) {
      return {
        messages: [],
        source: "none",
        info: { reason: "file-missing", path: continuity.filePath },
      };
    }
    const raw = await readFile(continuity.filePath, "utf-8");
    const parsed = parseJsonlLines(raw);
    const toolFilter = normalizeToolCalls(parsed, toolAllowlist);
    const trimmed = trimToCleanBoundaries(toolFilter.messages, maxTokens);
    return {
      messages: trimmed,
      source: "file",
      info: {
        path: continuity.filePath,
        parsedCount: parsed.length,
        keptCount: trimmed.length,
        toolCallsRenamed: toolFilter.renamed,
        toolCallsDropped: toolFilter.dropped,
        approxTokens: estimateMessagesTokens(trimmed),
      },
    };
  }

  // Branch 2: session_logs (default)
  const src = continuity.source || "session_logs";
  if (src !== "session_logs") {
    return {
      messages: [],
      source: "none",
      info: { reason: `unknown-source:${src}` },
    };
  }
  if (!sessionLogDir || !existsSync(sessionLogDir)) {
    return {
      messages: [],
      source: "none",
      info: { reason: "no-session-log-dir" },
    };
  }
  const { messages: collected, filesUsed } = await collectFromSessionLogs(
    sessionLogDir,
    maxTokens,
  );
  if (collected.length === 0) {
    return {
      messages: [],
      source: "none",
      info: { reason: "session-logs-empty" },
    };
  }
  const toolFilter = normalizeToolCalls(collected, toolAllowlist);
  const trimmed = trimToCleanBoundaries(toolFilter.messages, maxTokens);
  return {
    messages: trimmed,
    source: "session_logs",
    info: {
      filesUsed,
      parsedCount: collected.length,
      keptCount: trimmed.length,
      toolCallsRenamed: toolFilter.renamed,
      toolCallsDropped: toolFilter.dropped,
      approxTokens: estimateMessagesTokens(trimmed),
    },
  };
}

/**
 * Normalize replayed assistant.tool_calls against the current tool allowlist.
 *
 * Why: replayed conversations may reference tools from a different harness
 * (e.g. ClaudeCode tool names — `Read`, `Bash`, `Agent`) that don't match the
 * harness tool registry (`read`, `bash`, etc.). When a model sees its own
 * history reference tools that aren't in the currently-advertised tools
 * array, some providers reject the call and others (GLM-5) fall back to
 * emitting native-format tool calls in `content` text. Either way the
 * structured tool-call path breaks for the remainder of the conversation.
 *
 * Behavior:
 *   - If `toolAllowlist` is unset/empty, this is a no-op (preserve all calls).
 *   - For each replayed tool_call: lowercase the name and check the allowlist.
 *     If it matches → rewrite to the canonical (lowercase) name.
 *     If it doesn't match → drop that single tool_call.
 *   - If an assistant turn loses ALL its tool_calls and has no text → drop
 *     the whole turn (the downstream trim handles orphaned tool results).
 *
 * Returns { messages, renamed, dropped }.
 */
export function normalizeToolCalls(messages, toolAllowlist) {
  if (!Array.isArray(toolAllowlist) || toolAllowlist.length === 0) {
    return { messages, renamed: 0, dropped: 0 };
  }
  const allowed = new Set(toolAllowlist.map((n) => String(n).toLowerCase()));
  let renamed = 0;
  let dropped = 0;

  const out = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) {
      out.push(m);
      continue;
    }
    const filtered = [];
    for (const tc of m.tool_calls) {
      const name = tc?.function?.name;
      if (typeof name !== "string") {
        dropped++;
        continue;
      }
      const lower = name.toLowerCase();
      if (!allowed.has(lower)) {
        dropped++;
        continue;
      }
      if (lower !== name) {
        renamed++;
        filtered.push({
          ...tc,
          function: { ...tc.function, name: lower },
        });
      } else {
        filtered.push(tc);
      }
    }
    const hasText =
      typeof m.content === "string" && m.content.trim().length > 0;
    if (filtered.length === 0 && !hasText) {
      // Whole assistant turn is now empty noise — drop it
      continue;
    }
    const updated = { ...m };
    if (filtered.length > 0) {
      updated.tool_calls = filtered;
    } else {
      delete updated.tool_calls;
    }
    out.push(updated);
  }
  return { messages: out, renamed, dropped };
}

/**
 * Reverse-scan `dir` for *.jsonl files (sorted by filename — `YYYY-MM-DD.jsonl`
 * sorts chronologically), reading lines in reverse until `maxTokens` of
 * material has been collected. Returns messages in CHRONOLOGICAL order.
 */
export async function collectFromSessionLogs(dir, maxTokens) {
  const entries = await readdir(dir).catch(() => []);
  const jsonlFiles = entries.filter((f) => f.endsWith(".jsonl")).sort();
  if (jsonlFiles.length === 0) return { messages: [], filesUsed: [] };

  const reverseCollected = [];
  const filesUsed = [];
  let approx = 0;

  for (let i = jsonlFiles.length - 1; i >= 0; i--) {
    const filePath = join(dir, jsonlFiles[i]);
    const raw = await readFile(filePath, "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    filesUsed.push(jsonlFiles[i]);

    for (let j = lines.length - 1; j >= 0; j--) {
      const msg = parseSessionLogLine(lines[j]);
      if (!msg) continue;
      reverseCollected.push(msg);
      approx += estimateMessageTokens(msg);
      if (approx >= maxTokens) break;
    }
    if (approx >= maxTokens) break;
  }

  // Reverse to chronological order
  reverseCollected.reverse();
  return { messages: reverseCollected, filesUsed: filesUsed.reverse() };
}

/** Parse a JSONL blob into messages, dropping bad lines silently. */
export function parseJsonlLines(raw) {
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const out = [];
  for (const line of lines) {
    const m = parseSessionLogLine(line);
    if (m) out.push(m);
  }
  return out;
}

/**
 * Project a single session-log JSON line into a provider-shape message.
 *
 * Handles both the harness's own session-log shape and Anthropic-native
 * exports (where `content` is an array of typed blocks and tool calls live
 * as `tool_use` blocks inside that array). Returns null on parse error,
 * missing role, or empty-noise messages that should be dropped from replay.
 *
 * Drop policy:
 *   - tool message with no usable content AND no tool_call_id → drop
 *   - assistant turn with empty/whitespace content AND no tool_calls → drop
 *     (these are noise that confuses models into native-format fallback)
 *   - user/system with non-string content that can't be flattened → drop
 */
export function parseSessionLogLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object" || !entry.role) return null;

  const { role } = entry;

  if (role === "tool") {
    if (!entry.tool_call_id) return null;
    const content = extractToolContent(entry);
    if (content === null) return null; // unrecoverable, drop
    return {
      role: "tool",
      tool_call_id: entry.tool_call_id,
      content: nonWhitespaceText(content, EMPTY_TOOL_CONTENT),
    };
  }

  if (role === "assistant") {
    // Extract text + tool_calls from either OpenAI-shape or Anthropic-shape
    const { text, toolCalls } = extractAssistantParts(entry);
    const hasText = typeof text === "string" && text.trim().length > 0;
    const hasToolCalls = toolCalls.length > 0;

    // Empty assistant noise — drop entirely
    if (!hasText && !hasToolCalls) return null;

    const msg = { role: "assistant" };
    if (hasText) {
      msg.content = text;
    } else {
      msg.content = null;
    }
    if (hasToolCalls) msg.tool_calls = toolCalls;
    if (typeof entry.reasoning_content === "string") {
      msg.reasoning_content = entry.reasoning_content;
    }
    return msg;
  }

  // user / system: accept string content, or flatten an Anthropic-shape array
  if (typeof entry.content === "string") {
    if (!hasNonWhitespaceText(entry.content)) return null;
    return { role, content: entry.content };
  }
  if (Array.isArray(entry.content)) {
    const text = flattenTextBlocks(entry.content);
    if (!hasNonWhitespaceText(text)) return null;
    return { role, content: text };
  }
  return null;
}

/**
 * Extract text content for a tool message from either string `result`,
 * string `content`, or an Anthropic-shape array of blocks. Returns a string
 * on success, "" if explicitly empty, or null if the entry is unrecoverable.
 */
function extractToolContent(entry) {
  if (typeof entry.result === "string") return entry.result;
  if (typeof entry.content === "string") return entry.content;
  if (Array.isArray(entry.content)) {
    const text = flattenTextBlocks(entry.content);
    return text ?? "";
  }
  if (typeof entry.result === "object" && entry.result != null) {
    return JSON.stringify(entry.result);
  }
  // Tolerate fully missing content as empty string; the model can still see
  // that this tool call existed via the assistant.tool_calls reference.
  return "";
}

/**
 * Extract (text, tool_calls) from an assistant entry handling both:
 *   - OpenAI shape: { content: string|null, tool_calls?: [...] }
 *   - Anthropic shape: { content: [{type:"text", text:...}, {type:"tool_use", id, name, input}, ...] }
 */
function extractAssistantParts(entry) {
  const toolCalls = [];

  // Start with OpenAI-shape tool_calls if present
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      if (tc && tc.id && tc.function?.name) toolCalls.push(tc);
    }
  }

  let text = null;

  if (typeof entry.content === "string") {
    text = entry.content;
  } else if (Array.isArray(entry.content)) {
    const textChunks = [];
    for (const block of entry.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        textChunks.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        // Skip thinking blocks — they're not replayable verbatim into a
        // fresh provider call. Reasoning is regenerated next turn.
        continue;
      } else if (block.type === "tool_use" && block.id && block.name) {
        // Convert Anthropic tool_use → OpenAI tool_calls shape
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    if (textChunks.length > 0) text = textChunks.join("\n");
  }

  return { text, toolCalls };
}

/**
 * Flatten an array of Anthropic-shape blocks to a single text string.
 * Returns null if no usable text was found.
 */
function flattenTextBlocks(blocks) {
  const chunks = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (hasNonWhitespaceText(block.text)) chunks.push(block.text);
    } else if (block.type === "tool_result") {
      // Anthropic tool_result block. Its content can itself be a string
      // or an array of blocks. Recurse safely.
      if (typeof block.content === "string") {
        if (hasNonWhitespaceText(block.content)) chunks.push(block.content);
      } else if (Array.isArray(block.content)) {
        const inner = flattenTextBlocks(block.content);
        if (inner) chunks.push(inner);
      }
    } else if (typeof block.text === "string") {
      // Best-effort fallback for unknown block types that still carry text
      if (hasNonWhitespaceText(block.text)) chunks.push(block.text);
    }
  }
  if (chunks.length === 0) return null;
  return chunks.join("\n");
}

/**
 * Trim a chronological message list to a safe-to-replay shape and a token cap.
 *
 * Rules:
 *   - Drop any leading non-`user` messages (a tool/assistant stranded at the
 *     front would reference state we don't have).
 *   - Drop trailing messages that leave the sequence in an inconsistent state:
 *     - tool messages whose tool_call_id has no preceding assistant.tool_calls
 *       earlier in the kept slice.
 *     - assistant messages with tool_calls whose tool results aren't all
 *       present in the kept slice (mid-tool-loop crash).
 *     - trailing tool messages at the very end (cleaner to end on user or
 *       text-only assistant so the next provider call resumes naturally).
 *   - Drop oldest pairs while estimated tokens > maxTokens.
 */
export function trimToCleanBoundaries(messages, maxTokens) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  // 1. Trim front to first user message
  let firstUser = messages.findIndex((m) => m.role === "user");
  if (firstUser === -1) return [];
  let arr = messages.slice(firstUser);

  // 2. Collect all tool_call ids from assistant messages
  const assistantToolCallIds = collectAssistantToolCallIds(arr);

  // 3. Drop orphaned tool messages surgically — keep everything else intact.
  //    (An orphan can appear in the middle of a long conversation after the
  //    normalization pass drops an out-of-allowlist tool call. The rest of
  //    the conversation is still fine.)
  arr = arr.filter(
    (m) => m.role !== "tool" || assistantToolCallIds.has(m.tool_call_id),
  );

  // 4. Trim trailing tail to a clean stopping point.
  arr = trimTrailingIncomplete(arr);

  // 5. If nothing left, bail.
  if (arr.length === 0) return [];

  // 6. Re-check front: trimming may have left only an assistant/tool prefix.
  firstUser = arr.findIndex((m) => m.role === "user");
  if (firstUser === -1) return [];
  if (firstUser > 0) arr = arr.slice(firstUser);

  // 7. Enforce maxTokens: drop oldest pairs.
  while (estimateMessagesTokens(arr) > maxTokens) {
    const dropped = dropOldestPair(arr);
    if (!dropped) break;
  }

  return arr;
}

function collectAssistantToolCallIds(messages) {
  const ids = new Set();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc && tc.id) ids.add(tc.id);
      }
    }
  }
  return ids;
}

/**
 * Trim trailing messages until the sequence ends on a valid terminal shape.
 *
 * Acceptable terminal shapes (in terms of what the next API call can see):
 *   1. `user`                                       — model will respond next.
 *   2. `assistant` with text content, no tool_calls — user message can follow.
 *   3. `assistant(tool_calls)` followed by tool messages covering ALL of those
 *      ids — the tool-loop is well-formed; either another assistant or a new
 *      user message is legal next. (Common shape if the runner crashed after
 *      receiving tool results but before the next model call.)
 *
 * Unacceptable (drop and walk back):
 *   - `assistant(tool_calls)` with no following tool results.
 *   - `tool` message whose parent assistant's other tool_calls aren't all
 *     present.
 */
function trimTrailingIncomplete(arr) {
  let out = [...arr];
  while (out.length > 0) {
    const last = out[out.length - 1];

    if (last.role === "user") return out;

    if (last.role === "assistant") {
      const hasToolCalls =
        Array.isArray(last.tool_calls) && last.tool_calls.length > 0;
      if (!hasToolCalls) return out;
      // assistant emitted tool_calls but no results followed — incomplete
      out.pop();
      continue;
    }

    if (last.role === "tool") {
      // Find the most recent assistant-with-tool_calls before this trailing
      // run of tool messages.
      let parentIdx = -1;
      for (let i = out.length - 2; i >= 0; i--) {
        if (out[i].role === "tool") continue;
        if (
          out[i].role === "assistant" &&
          Array.isArray(out[i].tool_calls) &&
          out[i].tool_calls.length > 0
        ) {
          parentIdx = i;
        }
        break;
      }
      if (parentIdx === -1) {
        // Orphan trailing tool — shouldn't normally happen post-orphan-check.
        out.pop();
        continue;
      }
      const needed = new Set(out[parentIdx].tool_calls.map((tc) => tc.id));
      const present = new Set();
      for (let i = parentIdx + 1; i < out.length; i++) {
        if (out[i].role === "tool") present.add(out[i].tool_call_id);
      }
      const allPresent = [...needed].every((id) => present.has(id));
      if (allPresent) {
        // Well-formed tool-loop, ending on a tool result — acceptable.
        return out;
      }
      // Incomplete loop: drop the trailing tool and re-check.
      out.pop();
      continue;
    }

    // system or unknown role at the end — drop
    out.pop();
  }
  return out;
}

/**
 * Drop the oldest user-rooted pair from `arr` in place. Returns true if a pair
 * was dropped. Logic mirrors context.js dropOneOldestPair so behavior matches
 * the runtime rolling-window evictor.
 */
function dropOldestPair(arr) {
  if (arr.length === 0) return false;
  let firstUser = -1;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].role === "user") {
      firstUser = i;
      break;
    }
  }
  if (firstUser === -1) {
    // No user messages — drop everything
    arr.length = 0;
    return true;
  }
  let nextUser = arr.length;
  for (let i = firstUser + 1; i < arr.length; i++) {
    if (arr[i].role === "user") {
      nextUser = i;
      break;
    }
  }
  arr.splice(firstUser, nextUser - firstUser);
  return true;
}
