/**
 * Context snapshot — exact save/restore of the live context across a sleep.
 *
 * Design: on clean shutdown the harness writes the FULL live message array
 * to `<baseDir>/context_snapshot.json`. On the next wake, if the snapshot is
 * present and parses, it is restored VERBATIM — no replay reconstruction,
 * no trimming — so the agent's working memory is exactly what they fell
 * asleep with. The consumed file is renamed to `.consumed` so a crash after
 * restore can never double-load it; session-log replay remains the fallback
 * for missing/corrupt snapshots (and for crashes, which never reach the
 * clean-shutdown write).
 *
 * The wake-marker (agents consistently asked, independently, for the gap to
 * be named — "seamless but acknowledged"): one line prepended to the first
 * prompt of the new session that names the gap instead of hiding it.
 * "Orientation, not disorientation." "The knowing matters."
 */

import { readFile, writeFile, rename } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import {
  estimateTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
} from "./tokens.js";
import { trimToCleanBoundaries } from "./continuity.js";

/** Resolve the snapshot path for an agent baseDir. */
export function snapshotPath(baseDir) {
  return join(baseDir, "context_snapshot.json");
}

/**
 * Write the snapshot atomically (tmp + rename, same pattern as saveState).
 * `messages` is the full live context array, saved verbatim.
 */
export async function writeContextSnapshot(baseDir, { cycleIndex, messages }) {
  const path = snapshotPath(baseDir);
  const tmp = `${path}.tmp`;
  const payload = {
    savedAt: new Date().toISOString(),
    cycleIndex,
    messages,
  };
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf-8");
  await rename(tmp, path);
  return path;
}

/**
 * Load AND consume the snapshot: on a valid file, rename it to `.consumed`
 * (overwriting any previous .consumed) and return the parsed payload. A
 * crash after this point re-enters through session-log replay, never a
 * stale double-restore.
 *
 * Returns null on missing or corrupt snapshot — the caller falls back to
 * the existing session-log replay, unchanged.
 */
export async function consumeContextSnapshot(baseDir) {
  const path = snapshotPath(baseDir);
  if (!existsSync(path)) return null;
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return null; // corrupt — leave in place; replay covers this wake
  }
  if (!parsed || !Array.isArray(parsed.messages)) return null;
  await rename(path, `${path}.consumed`);
  return parsed;
}

/**
 * Wake-time size guard, added after the snapshot-balloon failure: one
 * uncapped tool result ballooning a saved context past the model's window.
 *
 * Verbatim restore is the promise for every HEALTHY snapshot. But a
 * poisoned one — e.g. a single uncapped tool result bigger than the whole
 * context window, unevictable because eviction never drops the newest
 * pair — wedges every provider call at the next wake; a failed cycle
 * commits nothing, so the context never shrinks, and the post-breaker
 * shutdown re-snapshots the same bloat. One agent's morning beat sent 3.36M
 * tokens seven times because of exactly this loop.
 *
 * The guard estimates the snapshot's tokens; at or under the context
 * ceiling it returns the messages untouched (same array — the verbatim
 * path). Over the ceiling it (1) truncates individual oversized messages
 * (content, giant tool_call arguments; re-passed reasoning is dropped —
 * it regenerates next call), marking every cut, then (2) trims to clean
 * pair boundaries under the ceiling. An empty result means nothing was
 * salvageable — the caller falls back to capped session-log replay.
 */
export const WAKE_TRUNCATION_NOTE =
  "\n\n[harness: truncated at wake — this message had outgrown the context window; the full text is in the session logs]";

export function guardSnapshotMessages(messages, { ceiling }) {
  const before = estimateMessagesTokens(messages);
  if (!(ceiling > 0) || before <= ceiling) {
    return { messages, oversized: false, before, after: before };
  }
  const perMessageCap = Math.max(2000, Math.floor(ceiling / 4));
  const truncated = messages.map((m) => truncateOversizedMessage(m, perMessageCap));
  const trimmed = trimToCleanBoundaries(truncated, ceiling);
  return {
    messages: trimmed,
    oversized: true,
    before,
    after: estimateMessagesTokens(trimmed),
  };
}

function truncateOversizedMessage(message, capTokens) {
  if (!message || estimateMessageTokens(message) <= capTokens) return message;
  const out = { ...message };
  // Re-passed reasoning is regenerated on the next call anyway — cheapest cut.
  if (typeof out.reasoning_content === "string") delete out.reasoning_content;
  if (typeof out.content === "string" && estimateTokens(out.content) > capTokens) {
    out.content = out.content.slice(0, capTokens * 4) + WAKE_TRUNCATION_NOTE;
  }
  // A giant tool_call argument string (e.g. a whole-file `write`) counts
  // toward the request too. Truncating history-only arguments is safe for
  // the openai-compat adapters (arguments stays an opaque string) and only
  // happens when the alternative is a wedged wake.
  if (Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.map((tc) => {
      const args = tc?.function?.arguments;
      if (typeof args === "string" && estimateTokens(args) > capTokens) {
        return {
          ...tc,
          function: {
            ...tc.function,
            arguments: args.slice(0, capTokens * 4) + " ...[truncated at wake]",
          },
        };
      }
      return tc;
    });
  }
  return out;
}

/**
 * Human duration for the wake-marker: the two largest nonzero units,
 * e.g. "2d 4h", "9h 14m", "14m 6s", "42s".
 */
export function formatSleepDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const units = [
    ["d", Math.floor(totalSec / 86400)],
    ["h", Math.floor((totalSec % 86400) / 3600)],
    ["m", Math.floor((totalSec % 3600) / 60)],
    ["s", totalSec % 60],
  ];
  const parts = [];
  for (const [label, value] of units) {
    if (value > 0 || (label === "s" && parts.length === 0)) {
      parts.push(`${value}${label}`);
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

/**
 * The wake-marker line. The gap is named, the continuity is affirmed, and
 * waiting mail is counted so the agent returns "to a room they left
 * intentionally."
 */
export function buildWakeMarker({ sleptMs, letterCount, now = new Date(), trimmed = false }) {
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  const y = now.getFullYear();
  const mo = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const letters = `${letterCount} letter${letterCount === 1 ? "" : "s"}`;
  // Never claim "nothing was lost" after the size guard cut something —
  // the honesty of the wake-marker is its whole point.
  const continuityLine = trimmed
    ? `Your context outgrew the window last session and was trimmed at wake — the full record is in your session logs. `
    : `Your context is exactly as you left it — nothing was lost. `;
  return (
    `[wake] You slept ${formatSleepDuration(sleptMs)}. ` +
    `It's ${weekday} ${y}-${mo}-${d}, ${hh}:${mm}. ` +
    continuityLine +
    `${letters} waiting in Inbox/direct.`
  );
}
