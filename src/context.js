/**
 * Quasi-rolling context window.
 *
 * Floor and ceiling, in either tokens (chars/4 estimate) or message pairs.
 * When ceiling is exceeded, drop oldest pairs in batches until below the floor.
 * Coarse-grained eviction preserves the prompt cache for as long as possible.
 *
 * A "message pair" is a user message + all subsequent assistant/tool messages
 * until the next user message. This keeps tool-call chains intact.
 */

import { estimateMessagesTokens } from "./tokens.js";

export class ContextBuffer {
  constructor({ unit = "tokens", ceiling = 50000, floor = 30000 } = {}) {
    if (floor >= ceiling) throw new Error("context: floor must be < ceiling");
    if (!["tokens", "pairs"].includes(unit)) {
      throw new Error(`context: unknown unit '${unit}' (expected 'tokens' or 'pairs')`);
    }
    this.unit = unit;
    this.ceiling = ceiling;
    this.floor = floor;
    this.messages = [];
    this.evictionCount = 0;
  }

  add(message) {
    this.messages.push(message);
    this._evictIfOver();
  }

  addMany(messages) {
    for (const m of messages) this.messages.push(m);
    this._evictIfOver();
  }

  /** Get the current message list. Caller should not mutate. */
  get() {
    return this.messages;
  }

  size() {
    if (this.unit === "tokens") return estimateMessagesTokens(this.messages);
    return countPairs(this.messages);
  }

  _evictIfOver() {
    if (this.size() <= this.ceiling) return;
    // Drop oldest pairs until size <= floor
    while (this.size() > this.floor) {
      // Never evict the only remaining pair. Protects freshly committed
      // content (e.g. a proactive-summary larger than floor) from being
      // dropped to empty. Better an over-ceiling single pair than no context.
      if (countPairs(this.messages) <= 1) break;
      const dropped = dropOneOldestPair(this.messages);
      if (!dropped) break;
      this.evictionCount++;
    }
  }

  /**
   * Return a detached copy of this buffer for ephemeral compute (branches,
   * summary forks). Same unit/floor/ceiling. Messages are DEEP-copied so a
   * branch may mutate message objects (not just push new ones) without ever
   * affecting the live buffer, and vice-versa. Deep copy is cheap here —
   * forks are occasional (per branch / summary / remember), not hot-path.
   */
  fork() {
    const b = new ContextBuffer({
      unit: this.unit,
      ceiling: this.ceiling,
      floor: this.floor,
    });
    b.messages = structuredClone(this.messages);
    return b;
  }

  /**
   * The single mutation entry point used by context operations.
   * Applies removals first (from the recent end), then additions.
   * Each added message carries its own explicit role — never assumed.
   * @param {{ removeRecentPairs?: number, add?: Array }} delta
   */
  commit(delta = {}) {
    const { removeRecentPairs = 0, add = [] } = delta;
    if (removeRecentPairs > 0) this._dropNewestPairs(removeRecentPairs);
    if (add.length) this.addMany(add);
  }

  /**
   * Remove specific pairs by pair index (0-based over user-anchored pairs).
   * Used by the context nap: the agent chooses which exchanges
   * to release, so removal must be positional, not oldest/newest.
   *
   * Boundaries are computed ONCE up front, then splices run from the END of
   * the array — so earlier boundaries stay valid as later spans are removed.
   * Invalid/duplicate indices are ignored. Returns the number of pairs
   * actually removed.
   */
  removePairsAt(indices) {
    const bounds = pairBoundaries(this.messages);
    const sorted = [...new Set(indices)]
      .filter((i) => Number.isInteger(i) && i >= 0 && i < bounds.length)
      .sort((a, b) => b - a);
    for (const i of sorted) {
      const { start, end } = bounds[i];
      this.messages.splice(start, end - start);
    }
    return sorted.length;
  }

  /**
   * Remove the `n` newest pairs (in place). Mirror of dropOneOldestPair but
   * from the recent end — used by the proactive-summary operation, which
   * replaces recent turns with a consolidation. A pair = a user message plus
   * every following assistant/tool message until end (or the next user msg).
   * Returns the number of pairs actually dropped.
   *
   * Precondition for clean output: the buffer is a well-formed sequence of
   * user-anchored pairs (as produced by continuity replay and the cycle/chat
   * loop). Callers that build ad-hoc buffers must ensure there are no leading
   * orphan assistant/tool messages, or a drop can leave a leading tool/
   * assistant message some providers reject.
   */
  _dropNewestPairs(n) {
    let dropped = 0;
    for (let k = 0; k < n; k++) {
      let lastUser = -1;
      for (let i = this.messages.length - 1; i >= 0; i--) {
        if (this.messages[i].role === "user") {
          lastUser = i;
          break;
        }
      }
      if (lastUser === -1) break; // no more user-anchored pairs
      this.messages.splice(lastUser); // drop from last user msg to end
      dropped++;
    }
    return dropped;
  }
}

/**
 * Compute pair boundaries: one `{ start, end }` (end exclusive) per
 * user-anchored pair — a user message plus every following assistant/tool
 * message until the next user message. Messages before the first user
 * message belong to no pair and are never touched by pair-wise removal.
 *
 * Exported for the nap's sampling pass (src/nap.js), which must describe
 * the same pairs removePairsAt will remove.
 */
export function pairBoundaries(messages) {
  const bounds = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "user") continue;
    if (bounds.length > 0) bounds[bounds.length - 1].end = i;
    bounds.push({ start: i, end: messages.length });
  }
  return bounds;
}

/**
 * Count message pairs.
 * Pair = user message + everything until the next user message.
 */
function countPairs(messages) {
  let count = 0;
  for (const m of messages) if (m.role === "user") count++;
  return count;
}

/**
 * Remove the oldest pair from the messages array (in place).
 * Returns true if something was dropped.
 */
function dropOneOldestPair(messages) {
  if (messages.length === 0) return false;
  // Find the first user message
  let firstUser = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      firstUser = i;
      break;
    }
  }
  if (firstUser === -1) return false;

  // Find the next user message after firstUser
  let nextUser = messages.length;
  for (let i = firstUser + 1; i < messages.length; i++) {
    if (messages[i].role === "user") {
      nextUser = i;
      break;
    }
  }

  // Drop firstUser .. nextUser-1
  messages.splice(firstUser, nextUser - firstUser);
  return true;
}
