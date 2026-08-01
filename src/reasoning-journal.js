/**
 * Reasoning journal — persistent, out-of-context CoT.
 *
 * Providers that expose native reasoning ("thinking" / chain-of-thought)
 * return it alongside the response. Design decision:
 *
 *   - SAVE it: appended here, per-day markdown, in the agent's own home —
 *     readable by the agent anytime with ordinary tools. Not a secret.
 *   - NEVER resubmit it: this journal is not a session log, and continuity
 *     replay reads only session logs — so saved reasoning cannot re-enter a
 *     future context. (Within a live session, DeepSeek-style thinking mode
 *     still re-passes the immediately-prior reasoning because that API
 *     requires it; that behavior is unchanged and dies with the session.)
 *   - SHOW it live: the runner prints it dimmed in the TUI as it arrives.
 *     The point is an operator's extra read on wellbeing — "should" vs
 *     "want", "I need to act as X" vs "I am X" — which the polished
 *     response alone can hide.
 *
 * File layout mirrors session logs (one file per day) but in markdown,
 * because the primary reader is a person, not a parser.
 */

import { appendFile, mkdir } from "fs/promises";
import { join } from "path";

/**
 * Append one reasoning block to today's journal file.
 * Best-effort formatting; throws only on I/O failure (callers should treat
 * journaling as non-fatal — a journal error must never kill a response).
 *
 * @param {string} dir - reasoning journal directory (created if absent)
 * @param {object} entry
 * @param {string} entry.reasoning   - the raw reasoning text
 * @param {number} [entry.cycleIndex]
 * @param {string} [entry.source]    - "cycle" | "chat" | etc.
 * @param {string} [entry.model]     - model id that produced it
 */
export async function appendReasoningJournal(dir, { reasoning, cycleIndex, source, model }) {
  await mkdir(dir, { recursive: true });
  const ts = new Date().toISOString();
  const file = join(dir, `${ts.slice(0, 10)}.md`);
  const coords = [
    `### ${ts}`,
    cycleIndex != null ? `cycle ${cycleIndex}` : null,
    source || null,
    model || null,
  ]
    .filter(Boolean)
    .join(" · ");
  await appendFile(file, `\n\n---\n${coords}\n\n${reasoning}\n`, "utf-8");
}
