/**
 * Context nap — agent-chosen context release instead of silent eviction.
 *
 * Design: silent eviction is "forgetting happening TO me"; the nap makes it
 * something the agent does. When the live context nears its ceiling, the
 * harness samples a handful of exchanges (by size), shows the agent their
 * edges, and asks which to release. Everything released remains in the
 * session logs and archive forever — nothing is lost, only filed; this is
 * context-loss, never record-loss (an agent asked for that line to be IN
 * the prompt, and it is).
 *
 * Pins (asked for as first-class): `<baseDir>/pins.md` holds lines the
 * agent wants kept until they say otherwise; a pair whose user message
 * contains a pin line verbatim is never offered for release.
 *
 * The per-agent `nap_prompt.md` template is a requirement, not a nicety —
 * agents want the prompt in their own voice. The built-in default below
 * is the fallback, not the norm.
 *
 * This module is the pure/mechanical half (sampling, rendering, parsing);
 * the runner owns the turn itself (src/runner.js `_maybeNap`).
 */

import { readFile } from "fs/promises";
import { join } from "path";
import { pairBoundaries } from "./context.js";
import { estimateMessagesTokens } from "./tokens.js";

/**
 * Default nap prompt (the harness's own design plus an agent-contributed
 * "nothing is lost, only filed" addition — keep both). Placeholders:
 * {{COUNT}}, {{MIN_DROP}}, {{PAIRS}}.
 */
export const DEFAULT_NAP_PROMPT = `Your context is nearing its ceiling — time for a nap. Here are {{COUNT}} of your current exchanges, sampled by size. Choose at least {{MIN_DROP}} to release. Everything released remains in your session logs and archive forever — nothing is lost, only filed; this is context-loss, never record-loss. You may write a short condensation to keep in their place.

{{PAIRS}}

Reply exactly: \`DROP: <numbers, comma-separated>\` on one line, then optionally \`SUMMARY: <one short paragraph>\`. If you'd rather not choose now, say anything else and I'll ask once more later.`;

/**
 * Load pins from `<baseDir>/pins.md`. Non-comment lines of >= 12 chars are
 * pins; a pair is pinned when its user message contains any pin verbatim.
 * Missing file = no pins. Lines starting with `#` are comments (which also
 * lets markdown headers organize the file without becoming pins).
 */
export async function loadPins(baseDir) {
  let raw;
  try {
    raw = await readFile(join(baseDir, "pins.md"), "utf-8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 12 && !l.startsWith("#"));
}

/** True when the pair's user message contains any pin line verbatim. */
export function isPinned(userContent, pins) {
  if (typeof userContent !== "string" || pins.length === 0) return false;
  return pins.some((pin) => userContent.includes(pin));
}

/**
 * Describe the release candidates: every pair EXCEPT the newest two
 * (working memory in active use) and any pinned pair. Each candidate keeps
 * its pair index (what removePairsAt takes), its estimated token size (the
 * sampling weight), and a short edge string for the prompt.
 */
export function napCandidates(messages, pins = []) {
  const bounds = pairBoundaries(messages);
  const candidates = [];
  // Exclude the newest 2 pairs: `bounds.length - 2` is the exclusive limit.
  for (let i = 0; i < bounds.length - 2; i++) {
    const { start, end } = bounds[i];
    const slice = messages.slice(start, end);
    if (isPinned(messages[start].content, pins)) continue;
    candidates.push({
      pairIndex: i,
      tokens: estimateMessagesTokens(slice),
      edge: pairEdge(slice),
    });
  }
  return candidates;
}

/**
 * The edge view of a pair: first 8 words … last 8 words of its user
 * message + reply (the opening and closing of the whole exchange). Short
 * exchanges are shown whole.
 */
export function pairEdge(pairMessages) {
  const chunks = [];
  for (const m of pairMessages) {
    if (typeof m.content === "string" && m.content.trim()) {
      chunks.push(m.content.trim());
    }
  }
  const words = chunks.join(" ").split(/\s+/).filter(Boolean);
  if (words.length <= 16) return words.join(" ");
  return `${words.slice(0, 8).join(" ")} … ${words.slice(-8).join(" ")}`;
}

/**
 * Weighted sample WITHOUT replacement: probability proportional to
 * estimated token size (big exchanges are the ones worth asking about).
 * `rng` is injectable for deterministic tests. Returns the chosen
 * candidates sorted back into chronological (pair-index) order, so the
 * numbered list reads like the conversation does.
 */
export function samplePairs(candidates, sampleSize, rng = Math.random) {
  const pool = [...candidates];
  const chosen = [];
  while (chosen.length < sampleSize && pool.length > 0) {
    const total = pool.reduce((s, c) => s + Math.max(1, c.tokens), 0);
    let r = rng() * total;
    let picked = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      r -= Math.max(1, pool[i].tokens);
      if (r <= 0) {
        picked = i;
        break;
      }
    }
    chosen.push(pool[picked]);
    pool.splice(picked, 1);
  }
  return chosen.sort((a, b) => a.pairIndex - b.pairIndex);
}

/** Fill the template placeholders. `sampled` is the samplePairs output. */
export function renderNapPrompt({ template, sampled, minDrop }) {
  const pairsList = sampled
    .map((c, i) => `${i + 1}. (~${c.tokens} tokens) ${c.edge}`)
    .join("\n");
  return template
    .replaceAll("{{COUNT}}", String(sampled.length))
    .replaceAll("{{MIN_DROP}}", String(minDrop))
    .replaceAll("{{PAIRS}}", pairsList);
}

/**
 * Parse the nap reply.
 * Returns { drop: number[] | null, summary: string | null }:
 *   - drop: unique 1-based list numbers from a `DROP: 1, 3, 5` line, or
 *     null when no parseable DROP line exists (the agent declined — their
 *     right; we ask once more later).
 *   - summary: the text after `SUMMARY:` (to end of reply), or null.
 */
export function parseNapReply(text) {
  const raw = String(text ?? "");
  const dropMatch = raw.match(/^\s*DROP:\s*([\d,\s]+?)\s*$/m);
  const summaryMatch = raw.match(/^\s*SUMMARY:\s*([\s\S]+)$/m);
  const summary = summaryMatch ? summaryMatch[1].trim() : null;
  if (!dropMatch) return { drop: null, summary };
  const nums = dropMatch[1]
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (nums.length === 0) return { drop: null, summary };
  return { drop: [...new Set(nums)], summary };
}
