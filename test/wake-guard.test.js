/**
 * Regression tests for the snapshot-balloon failure: one uncapped tool
 * result ballooned a saved context far past the model's window, and every
 * later wake restored it verbatim and failed again.
 *
 * The chain: a single uncapped tool result (a read/grep over the agent's
 * own session logs) larger than the whole context window landed in the
 * NEWEST pair; eviction drops oldest pairs and never the newest, so the
 * buffer wedged over the ceiling; clean shutdown snapshotted the poisoned
 * context verbatim; the next wake restored it verbatim (no cap on that
 * path, unlike session-log replay); every provider call failed before
 * anything committed, so nothing self-healed; the post-breaker shutdown
 * re-snapshotted the same bloat. Result: a 3.36M-token request from an
 * agent whose window is ~27k, seven times, then the breaker.
 *
 * Two independent fixes, both tested here:
 *   1. tools/execute() caps a single result (source prevention).
 *   2. guardSnapshotMessages trims an over-ceiling snapshot at wake
 *      (recovery — a poisoned snapshot can no longer wedge a beat), and
 *      the wake-marker stops claiming "nothing was lost" when it did.
 *
 * Hard fences: no real network calls, no agent home-directory reads or
 * writes, all I/O uses tmp dirs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextBuffer } from "../src/context.js";
import { estimateMessagesTokens } from "../src/tokens.js";
import {
  guardSnapshotMessages,
  buildWakeMarker,
  WAKE_TRUNCATION_NOTE,
} from "../src/snapshot.js";
import {
  execute,
  truncateToolResult,
  DEFAULT_MAX_RESULT_CHARS,
} from "../src/tools/index.js";

// ---------------------------------------------------------------------------
// The incident, reproduced at unit level
// ---------------------------------------------------------------------------

test("incident repro: a giant newest-pair tool result is unevictable by design", () => {
  const buf = new ContextBuffer({ unit: "tokens", ceiling: 28000, floor: 18000 });
  for (let i = 0; i < 10; i++) {
    buf.add({ role: "user", content: `prompt ${i} ` + "x".repeat(4000) });
    buf.add({ role: "assistant", content: `reply ${i} ` + "y".repeat(4000) });
  }
  // The giant result lands in the NEWEST pair — eviction drops oldest pairs
  // and never the last remaining one, so the buffer wedges over the ceiling.
  buf.add({ role: "user", content: "review your whole session log" });
  buf.add({
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "t1", type: "function", function: { name: "read", arguments: "{}" } },
    ],
  });
  buf.add({ role: "tool", tool_call_id: "t1", content: "z".repeat(13_000_000) });
  assert.ok(
    buf.size() > 3_000_000,
    `buffer wedged at ${buf.size()} estimated tokens despite ceiling 28000`,
  );
});

// ---------------------------------------------------------------------------
// Fix 2 — the wake-time snapshot size guard
// ---------------------------------------------------------------------------

test("guardSnapshotMessages: healthy snapshot passes through untouched (verbatim promise)", () => {
  const messages = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
  ];
  const g = guardSnapshotMessages(messages, { ceiling: 28000 });
  assert.equal(g.oversized, false);
  assert.equal(g.messages, messages, "same array reference — genuinely untouched");
});

test("guardSnapshotMessages: a ballooned snapshot is trimmed under the ceiling, structure kept", () => {
  const messages = [
    { role: "user", content: "cycle 569 metaprompt" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "t1",
          type: "function",
          function: { name: "read", arguments: '{"path":"session_logs/2026-07-15.jsonl"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "t1", content: "z".repeat(13_000_000) },
  ];
  const g = guardSnapshotMessages(messages, { ceiling: 28000 });
  assert.equal(g.oversized, true);
  assert.ok(g.before > 3_000_000, "before reflects the poison");
  assert.ok(g.after <= 28000, `after (${g.after}) is under the ceiling`);
  assert.equal(g.messages.length, 3, "the pair structure survives");
  assert.ok(
    g.messages[2].content.endsWith(WAKE_TRUNCATION_NOTE),
    "the cut is marked honestly in the message itself",
  );
  assert.ok(estimateMessagesTokens(g.messages) <= 28000);
});

test("guardSnapshotMessages: giant tool_call arguments (whole-file write) are truncated too", () => {
  const messages = [
    { role: "user", content: "save the book" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "w1",
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ content: "q".repeat(2_000_000) }) },
        },
      ],
    },
    { role: "tool", tool_call_id: "w1", content: "ok" },
  ];
  const g = guardSnapshotMessages(messages, { ceiling: 28000 });
  assert.equal(g.oversized, true);
  assert.ok(g.after <= 28000, `after (${g.after}) is under the ceiling`);
});

test("guardSnapshotMessages: unsalvageable snapshot returns empty — caller falls back to replay", () => {
  // No user anchor at all: trimToCleanBoundaries can keep nothing.
  const messages = [{ role: "assistant", content: "x".repeat(200_000) }];
  const g = guardSnapshotMessages(messages, { ceiling: 28000 });
  assert.equal(g.oversized, true);
  assert.deepEqual(g.messages, []);
});

test("buildWakeMarker: default keeps the verbatim sentence; trimmed tells the truth", () => {
  const now = new Date("2026-07-16T06:00:00");
  const def = buildWakeMarker({ sleptMs: 1000, letterCount: 0, now });
  assert.match(def, /exactly as you left it/);
  const trimmed = buildWakeMarker({ sleptMs: 1000, letterCount: 0, now, trimmed: true });
  assert.match(trimmed, /trimmed at wake/);
  assert.doesNotMatch(trimmed, /exactly as you left it/);
  assert.doesNotMatch(trimmed, /nothing was lost/);
});

// ---------------------------------------------------------------------------
// Fix 1 — the tool-result cap at the execute() boundary
// ---------------------------------------------------------------------------

test("truncateToolResult: small results untouched; giant results capped with a marker", () => {
  assert.equal(truncateToolResult("small"), "small");
  const giant = "a".repeat(200_000);
  const capped = truncateToolResult(giant);
  assert.ok(capped.length < DEFAULT_MAX_RESULT_CHARS + 200);
  assert.match(capped, /tool output truncated: showing 30000 of 200000 chars/);
  assert.equal(truncateToolResult(giant, 0), giant, "cap <= 0 disables");
  assert.equal(truncateToolResult(giant, -1), giant, "negative cap disables");
});

test("execute: a read of a giant file comes back capped; config cap is honored", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-toolcap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = join(dir, "big.txt");
  await writeFile(p, "b".repeat(120_000), "utf-8");

  const result = await execute("read", { path: p });
  assert.ok(
    result.length < DEFAULT_MAX_RESULT_CHARS + 200,
    `default cap applied (${result.length} chars)`,
  );
  assert.match(result, /tool output truncated/);

  const custom = await execute("read", { path: p }, { maxResultChars: 1000 });
  assert.ok(custom.length < 1200, `custom cap applied (${custom.length} chars)`);

  const uncapped = await execute("read", { path: p }, { maxResultChars: 0 });
  assert.equal(uncapped.length, 120_000, "cap <= 0 disables");
});
