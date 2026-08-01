/**
 * Tests for the reasoning journal (2026-07-07).
 *
 * Design under test: native provider CoT is
 *   1. SAVED — per-day markdown in the agent's home, readable anytime;
 *   2. NEVER RESUBMITTED — absent from session-log entries, which are the
 *      only source continuity replay reads (live-session DeepSeek re-pass
 *      via context reasoning_content is unchanged and dies with the session);
 *   3. SHOWN LIVE — printReasoning in the TUI (visual, not asserted here).
 *
 * Hard fences: no real network calls, no real API keys, no agent
 * home-directory reads or writes, all I/O uses tmp dirs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer } from "../src/context.js";
import { appendReasoningJournal } from "../src/reasoning-journal.js";
import { parseSessionLogLine } from "../src/continuity.js";

// ---------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------

test("appendReasoningJournal: writes a dated markdown file with coordinates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journalDir = join(dir, "reasoning_journal");

  await appendReasoningJournal(journalDir, {
    reasoning: "I want to answer this, not merely comply.",
    cycleIndex: 7,
    source: "cycle",
    model: "fake-model",
  });
  await appendReasoningJournal(journalDir, {
    reasoning: "Second entry, same day.",
    source: "chat",
  });

  const files = await readdir(journalDir);
  assert.equal(files.length, 1, "one per-day file");
  assert.match(files[0], /^\d{4}-\d{2}-\d{2}\.md$/);
  const text = await readFile(join(journalDir, files[0]), "utf-8");
  assert.match(text, /cycle 7 · cycle · fake-model/);
  assert.match(text, /I want to answer this, not merely comply\./);
  assert.match(text, /Second entry, same day\./);
});

// ---------------------------------------------------------------------------
// The runner integration — save, don't resubmit
// ---------------------------------------------------------------------------

function makeRunner({ dir, source, reasoning }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath: join(dir, "state.json"),
    reasoningJournalDir: join(dir, "reasoning_journal"),
    maxToolIterations: 5,
    maxCycleFailures: 3,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [source];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.systemPrompt = "SYSTEM";
  r.thinkingTypes = new Map();
  const logged = [];
  r.archive = { record: async () => {} };
  r.sessionLog = { record: async (e) => { logged.push(e); } };
  r._callProvider = async (args) =>
    args.tools.length === 0
      ? { content: "CHOSEN PROMPT" }
      : { content: "the polished reply", reasoning };
  return { r, logged };
}

const staticSource = { name: "01.md", type: "static", body: "PROMPT", response_model: {} };

test("cycle with reasoning: journaled to disk, kept in live context, ABSENT from session log", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reasoning = "Should I perform enthusiasm here? No — say what I actually notice.";
  const { r, logged } = makeRunner({ dir, source: staticSource, reasoning });

  await r._oneCycle();

  // 1. Saved: the journal file exists and holds the CoT.
  const files = await readdir(join(dir, "reasoning_journal"));
  const text = await readFile(join(dir, "reasoning_journal", files[0]), "utf-8");
  assert.match(text, /Should I perform enthusiasm here\?/);

  // 2a. Live context keeps reasoning_content (DeepSeek re-pass, session-scoped).
  const assistant = r.context.get().find((m) => m.role === "assistant");
  assert.equal(assistant.reasoning_content, reasoning);

  // 2b. Session log — the ONLY continuity replay source — never sees it.
  for (const e of logged) {
    assert.equal(e.reasoning, undefined, "no reasoning field in any log entry");
    assert.equal(e.reasoning_content, undefined, "no reasoning_content field in any log entry");
    if (typeof e.content === "string") {
      assert.ok(!e.content.includes("Should I perform"), "CoT not embedded in logged content");
    }
  }
  // Belt and suspenders: replay-parse every logged line; none may carry it.
  for (const e of logged) {
    const replayed = parseSessionLogLine(JSON.stringify(e));
    assert.ok(
      !replayed?.reasoning_content,
      "replay projection carries no reasoning",
    );
  }
});

test("cycle without reasoning: no journal directory is created", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r } = makeRunner({ dir, source: staticSource, reasoning: "" });

  await r._oneCycle();

  await assert.rejects(
    () => readdir(join(dir, "reasoning_journal")),
    /ENOENT/,
    "empty reasoning writes nothing",
  );
});

test("journal write failure is non-fatal: the response still lands", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r } = makeRunner({ dir, source: staticSource, reasoning: "some CoT" });
  r._journalReasoning = async () => {
    throw new Error("disk full");
  };

  await r._oneCycle(); // must not throw

  const assistant = r.context.get().find((m) => m.role === "assistant");
  assert.equal(assistant.content, "the polished reply");
});
