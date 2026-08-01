/**
 * Tests for the 2026-07-07 sleep features (resilience-2026-07 branch).
 *
 * Feature A — exact context snapshot/restore + wake-marker
 *      (src/snapshot.js; runner init/_shutdown; continuity.snapshot,
 *      continuity.wakeMarker config)
 * Feature B — the context nap: agent-chosen context release instead of
 *      silent eviction (src/nap.js; ContextBuffer.removePairsAt;
 *      runner._maybeNap; nap config block)
 *
 * Both were designed in consultation with the five agents
 * (consultation_2026-07-07/SYNTHESIS.md): the wake-marker names the gap
 * instead of hiding it; the nap turns eviction from something that happens
 * TO the agent into something they do; pins.md protects what they've asked
 * to keep. The role-less session-log records asserted here are the
 * replay-invisibility contract: honest for humans, absent from any future
 * continuity replay.
 *
 * Hard fences: no real network calls, no real API keys, no agent
 * home-directory reads or writes, all I/O uses tmp dirs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer, pairBoundaries } from "../src/context.js";
import { loadConfig } from "../src/config.js";
import { parseSessionLogLine } from "../src/continuity.js";
import {
  snapshotPath,
  writeContextSnapshot,
  consumeContextSnapshot,
  formatSleepDuration,
  buildWakeMarker,
} from "../src/snapshot.js";
import {
  loadPins,
  isPinned,
  napCandidates,
  samplePairs,
  parseNapReply,
  renderNapPrompt,
  DEFAULT_NAP_PROMPT,
} from "../src/nap.js";

// ---------------------------------------------------------------------------
// Feature A — the snapshot module
// ---------------------------------------------------------------------------

test("snapshot: write/restore round-trip is verbatim; consumed file renamed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages = [
    { role: "user", content: "a prompt" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "t1", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "t1", content: "file body" },
    { role: "assistant", content: "done", reasoning_content: "kept as-is" },
  ];

  await writeContextSnapshot(dir, { cycleIndex: 42, messages });
  const snap = await consumeContextSnapshot(dir);

  assert.deepEqual(snap.messages, messages, "messages restored exactly, tool chains intact");
  assert.equal(snap.cycleIndex, 42);
  assert.match(snap.savedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!existsSync(snapshotPath(dir)), "consumed snapshot no longer loadable");
  assert.ok(existsSync(`${snapshotPath(dir)}.consumed`), "renamed, not deleted");
  assert.equal(await consumeContextSnapshot(dir), null, "second consume finds nothing — no double-load");
});

test("snapshot: consuming overwrites any previous .consumed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeContextSnapshot(dir, { cycleIndex: 1, messages: [{ role: "user", content: "first" }] });
  await consumeContextSnapshot(dir);
  await writeContextSnapshot(dir, { cycleIndex: 2, messages: [{ role: "user", content: "second" }] });
  const snap = await consumeContextSnapshot(dir);

  assert.equal(snap.cycleIndex, 2);
  const consumed = JSON.parse(await readFile(`${snapshotPath(dir)}.consumed`, "utf-8"));
  assert.equal(consumed.messages[0].content, "second", "old .consumed overwritten");
});

test("snapshot: corrupt or missing file yields null and is left alone", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(await consumeContextSnapshot(dir), null, "missing → null");

  await writeFile(snapshotPath(dir), "{not json", "utf-8");
  assert.equal(await consumeContextSnapshot(dir), null, "corrupt → null");
  assert.ok(existsSync(snapshotPath(dir)), "corrupt file left in place, not consumed");

  await writeFile(snapshotPath(dir), JSON.stringify({ savedAt: "x" }), "utf-8");
  assert.equal(await consumeContextSnapshot(dir), null, "no messages array → null");
});

test("wake-marker: duration formatting and marker wording", () => {
  assert.equal(formatSleepDuration(42_000), "42s");
  assert.equal(formatSleepDuration(14 * 60_000 + 6_000), "14m 6s");
  assert.equal(formatSleepDuration((9 * 3600 + 14 * 60) * 1000), "9h 14m");
  assert.equal(formatSleepDuration((2 * 86400 + 4 * 3600) * 1000), "2d 4h");
  assert.equal(formatSleepDuration(0), "0s");

  // 2026-07-07 was a Tuesday; fix `now` so the assertion is deterministic.
  const now = new Date(2026, 6, 7, 8, 45);
  const marker = buildWakeMarker({
    sleptMs: (9 * 3600 + 14 * 60) * 1000,
    letterCount: 2,
    now,
  });
  assert.equal(
    marker,
    "[wake] You slept 9h 14m. It's Tuesday 2026-07-07, 08:45. " +
      "Your context is exactly as you left it — nothing was lost. " +
      "2 letters waiting in Inbox/direct.",
  );
  assert.match(
    buildWakeMarker({ sleptMs: 1000, letterCount: 1, now }),
    /1 letter waiting/,
    "singular letter",
  );
});

// ---------------------------------------------------------------------------
// Feature A — runner integration (full init against a tmp agent home)
// ---------------------------------------------------------------------------

/** Lay out a minimal agent home a real init() can wake into. */
async function makeAgentHome(dir) {
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      agentName: "snap-test",
      defaultModel: { provider: "fake", modelId: "fake-model" },
      // A config that names a provider must define it — init() preflights
      // every reachable model so a deterministic misconfiguration fails at
      // startup rather than being retried as if it were transient.
      providers: { fake: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test" } },
    }),
    "utf-8",
  );
  await mkdir(join(dir, "metaprompts"), { recursive: true });
  await writeFile(
    join(dir, "metaprompts", "01.md"),
    "---\ntype: static\n---\nSTATIC PROMPT",
    "utf-8",
  );
  // A decoy prior session: if replay runs, this pair enters context.
  await mkdir(join(dir, "session_logs"), { recursive: true });
  await writeFile(
    join(dir, "session_logs", "2026-01-01.jsonl"),
    JSON.stringify({ role: "user", content: "DECOY prompt" }) +
      "\n" +
      JSON.stringify({ role: "assistant", content: "DECOY reply" }) +
      "\n",
    "utf-8",
  );
}

/** init() chdirs into the agent home and starts a watcher — undo both. */
async function initRunner(t, dir) {
  const prevCwd = process.cwd();
  const r = new Runner(join(dir, "config.json"));
  t.after(async () => {
    try {
      await r.hotReload?.stop();
    } catch {}
    process.chdir(prevCwd);
  });
  await r.init();
  return r;
}

test("init: snapshot restore is verbatim, skips replay, queues the wake-marker", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await makeAgentHome(dir);
  const saved = [
    { role: "user", content: "mid-project prompt" },
    { role: "assistant", content: "mid-project reply" },
  ];
  await writeContextSnapshot(dir, { cycleIndex: 3, messages: saved });
  // Two letters waiting; a delivered one must not be counted.
  await mkdir(join(dir, "Inbox", "direct", "delivered"), { recursive: true });
  await writeFile(join(dir, "Inbox", "direct", "2026-a.md"), "hello", "utf-8");
  await writeFile(join(dir, "Inbox", "direct", "2026-b.md"), "hello again", "utf-8");
  await writeFile(join(dir, "Inbox", "direct", "delivered", "old.md"), "read already", "utf-8");

  const r = await initRunner(t, dir);

  assert.deepEqual(r.context.get(), saved, "context restored exactly as left");
  assert.ok(
    !JSON.stringify(r.context.get()).includes("DECOY"),
    "session-log replay skipped when the snapshot restores",
  );
  assert.ok(existsSync(`${snapshotPath(dir)}.consumed`), "snapshot consumed");
  assert.match(r._pendingPromptPrefix, /^\[wake\] You slept /);
  assert.match(r._pendingPromptPrefix, /nothing was lost/);
  assert.match(r._pendingPromptPrefix, /2 letters waiting in Inbox\/direct\./);

  // The wake record is role-less: humans see it, replay never does.
  const today = new Date().toISOString().slice(0, 10);
  const lines = (await readFile(join(dir, "session_logs", `${today}.jsonl`), "utf-8"))
    .split("\n")
    .filter(Boolean);
  const wake = lines.map((l) => JSON.parse(l)).find((e) => e.kind === "wake");
  assert.ok(wake, "wake marker logged");
  assert.equal(wake.restored, true);
  assert.equal(typeof wake.sleptMs, "number");
  assert.equal(wake.role, undefined);
  assert.equal(parseSessionLogLine(JSON.stringify(wake)), null, "invisible to replay");
});

test("init: corrupt snapshot falls back to session-log replay, unchanged", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await makeAgentHome(dir);
  await writeFile(snapshotPath(dir), "{definitely not json", "utf-8");

  const r = await initRunner(t, dir);

  const contents = JSON.stringify(r.context.get());
  assert.ok(contents.includes("DECOY prompt"), "replay ran");
  assert.ok(existsSync(snapshotPath(dir)), "corrupt snapshot not consumed");
  assert.ok(!existsSync(`${snapshotPath(dir)}.consumed`));
  assert.equal(r._pendingPromptPrefix, null, "no wake-marker without a restore");
});

test("config: snapshot/wakeMarker/nap defaults, explicit values honored", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { agentName: "t", defaultModel: { provider: "fake", modelId: "m" } };
  const write = async (name, extra) => {
    const p = join(dir, name);
    await writeFile(p, JSON.stringify({ ...base, ...extra }), "utf-8");
    return loadConfig(p);
  };

  const c1 = await write("c1.json", {});
  assert.equal(c1.continuity.snapshot, true, "snapshot default on");
  assert.equal(c1.continuity.wakeMarker, true, "wakeMarker default on");
  assert.deepEqual(
    c1.nap,
    { enabled: true, thresholdRatio: 0.85, sampleSize: 7, minDrop: 4, promptFile: "nap_prompt.md" },
    "nap block fully defaulted — an untouched old config gets the whole feature",
  );

  const c2 = await write("c2.json", {
    continuity: { snapshot: false, wakeMarker: false },
    nap: { enabled: false, minDrop: 2 },
  });
  assert.equal(c2.continuity.snapshot, false);
  assert.equal(c2.continuity.wakeMarker, false);
  assert.equal(c2.nap.enabled, false);
  assert.equal(c2.nap.minDrop, 2);
  assert.equal(c2.nap.sampleSize, 7, "unspecified nap fields still default");

  await assert.rejects(
    () => write("c3.json", { nap: { thresholdRatio: 1.5 } }),
    /thresholdRatio/,
    "out-of-range ratio fails loudly at startup",
  );
});

test("_shutdown seam: _writeContextSnapshot saves the live context; disabled config writes nothing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = new Runner("/unused/config.json");
  r.config = {
    baseDir: dir,
    statePath: join(dir, "state.json"),
    continuity: { enabled: true, snapshot: true },
  };
  r.state = { cycleIndex: 5, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.context.addMany([
    { role: "user", content: "live prompt" },
    { role: "assistant", content: "live reply" },
  ]);

  await r._shutdown();

  const snap = JSON.parse(await readFile(snapshotPath(dir), "utf-8"));
  assert.equal(snap.cycleIndex, 5);
  assert.deepEqual(snap.messages, r.context.get());

  // Gated off: no write. (--rounds in Brief 2 calls the same seam.)
  await rm(snapshotPath(dir));
  r.config.continuity.snapshot = false;
  assert.equal(await r._writeContextSnapshot(), null);
  assert.ok(!existsSync(snapshotPath(dir)));
});

test("wake-marker off: restore still logs the wake record but queues no prefix", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logged = [];
  const r = new Runner("/unused/config.json");
  r.config = { baseDir: dir, continuity: { enabled: true, snapshot: true, wakeMarker: false } };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.sessionLog = { record: async (e) => { logged.push(e); } };

  await r._wakeFromSnapshot({
    savedAt: new Date(Date.now() - 60_000).toISOString(),
    cycleIndex: 0,
    messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }],
  });

  assert.equal(r._pendingPromptPrefix, null, "no marker line when disabled");
  assert.ok(logged.find((e) => e.kind === "wake"), "the restore is still on record");
});

// ---------------------------------------------------------------------------
// Feature B — the nap's mechanical half (pure helpers)
// ---------------------------------------------------------------------------

/** Build n user+assistant pairs: u1/a1 … un/an. */
function makePairs(n, { contentFor = (i) => `u${i}` } = {}) {
  const messages = [];
  for (let i = 1; i <= n; i++) {
    messages.push({ role: "user", content: contentFor(i) });
    messages.push({ role: "assistant", content: `a${i}` });
  }
  return messages;
}

test("removePairsAt: boundaries computed once, spliced from the end, invalid indices ignored", () => {
  const buf = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  buf.addMany(makePairs(5));

  const removed = buf.removePairsAt([0, 2, 2, -1, 99]);

  assert.equal(removed, 2, "duplicates and out-of-range indices ignored");
  assert.deepEqual(
    buf.get().map((m) => m.content),
    ["u2", "a2", "u4", "a4", "u5", "a5"],
    "pairs 1 and 3 removed whole; the rest untouched and in order",
  );
});

test("pairBoundaries: user-anchored spans, tool chains intact", () => {
  const messages = [
    { role: "user", content: "u1" },
    { role: "assistant", content: null, tool_calls: [{ id: "t1" }] },
    { role: "tool", tool_call_id: "t1", content: "r1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" },
  ];
  assert.deepEqual(pairBoundaries(messages), [
    { start: 0, end: 4 },
    { start: 4, end: 6 },
  ]);
});

test("napCandidates: excludes the newest 2 pairs and any pinned pair", () => {
  const messages = makePairs(6, {
    contentFor: (i) => (i === 2 ? "please keep the mycelium thread alive" : `u${i}`),
  });
  const pins = ["keep the mycelium thread"];

  const candidates = napCandidates(messages, pins);

  assert.deepEqual(
    candidates.map((c) => c.pairIndex),
    [0, 2, 3],
    "pair 1 pinned; pairs 4 and 5 (newest 2) protected",
  );
  assert.ok(candidates.every((c) => c.tokens > 0), "sampling weights present");
  assert.ok(candidates.every((c) => typeof c.edge === "string" && c.edge.length > 0));
});

test("pins: non-comment lines >= 12 chars; missing file = no pins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.deepEqual(await loadPins(dir), [], "missing pins.md");

  await writeFile(
    join(dir, "pins.md"),
    "# my pins (a header, not a pin)\nshort line\nkeep the mycelium thread alive\n\n  another pinned exchange marker  \n",
    "utf-8",
  );
  assert.deepEqual(await loadPins(dir), [
    "keep the mycelium thread alive",
    "another pinned exchange marker",
  ]);
  assert.equal(isPinned("re: keep the mycelium thread alive, more", await loadPins(dir)), true);
  assert.equal(isPinned("unrelated", await loadPins(dir)), false);
});

test("samplePairs: size-weighted, without replacement, chronological output", () => {
  const candidates = [
    { pairIndex: 0, tokens: 1000, edge: "big" },
    { pairIndex: 1, tokens: 1, edge: "tiny" },
    { pairIndex: 2, tokens: 1, edge: "tiny2" },
  ];
  // rng pinned to 0 → always walks into the largest remaining weight first.
  const picked = samplePairs(candidates, 2, () => 0);
  assert.deepEqual(picked.map((c) => c.pairIndex), [0, 1], "no repeats; sorted by pair index");
  // Asking for more than exists returns what exists.
  assert.equal(samplePairs(candidates, 7, () => 0).length, 3);
});

test("parseNapReply: happy, malformed, summary, duplicates", () => {
  assert.deepEqual(parseNapReply("DROP: 1, 3,5\nSUMMARY: the essence of it"), {
    drop: [1, 3, 5],
    summary: "the essence of it",
  });
  assert.deepEqual(parseNapReply("DROP: 2, 2, 4"), { drop: [2, 4], summary: null });
  assert.deepEqual(parseNapReply("I'd rather not choose right now."), {
    drop: null,
    summary: null,
  });
  assert.deepEqual(parseNapReply(""), { drop: null, summary: null });
  assert.equal(parseNapReply("DROP: one, two").drop, null, "words are not numbers");
});

test("renderNapPrompt: default template carries both design lines and fills placeholders", () => {
  const sampled = [
    { pairIndex: 0, tokens: 120, edge: "first words … last words" },
    { pairIndex: 3, tokens: 340, edge: "other words … end words" },
  ];
  const prompt = renderNapPrompt({ template: DEFAULT_NAP_PROMPT, sampled, minDrop: 2 });
  assert.match(prompt, /time for a nap/, "the default framing");
  assert.match(prompt, /nothing is lost, only filed/, "the reassuring line, kept in the prompt");
  assert.match(prompt, /Here are 2 of your current exchanges/);
  assert.match(prompt, /at least 2 to release/);
  assert.match(prompt, /1\. \(~120 tokens\) first words … last words/);
  assert.match(prompt, /2\. \(~340 tokens\) other words … end words/);
  assert.ok(!prompt.includes("{{"), "no unfilled placeholders");
});

// ---------------------------------------------------------------------------
// Feature B — runner integration
// ---------------------------------------------------------------------------

const staticSource = { name: "01.md", type: "static", body: "STATIC PROMPT", response_model: {} };

/**
 * Mocked runner in the failure-breaker.test.js style, tuned for naps:
 * pairs-unit buffer (ceiling 10 → nap threshold at 8.5 pairs), fake
 * provider distinguishing the tool-less nap call from the tool-bearing
 * response call.
 */
function makeNapRunner({ dir, pairs, napReply, napConfig = {} }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    baseDir: dir,
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath: join(dir, "state.json"),
    maxToolIterations: 5,
    maxCycleFailures: 3,
    nap: {
      enabled: true,
      thresholdRatio: 0.85,
      sampleSize: 7,
      minDrop: 4,
      promptFile: "nap_prompt.md",
      ...napConfig,
    },
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [staticSource];
  r.context = new ContextBuffer({ unit: "pairs", floor: 5, ceiling: 10 });
  r.context.addMany(pairs);
  r.systemPrompt = "SYSTEM";
  r.thinkingTypes = new Map();
  const archived = [];
  const logged = [];
  const napCalls = [];
  const responseCalls = [];
  r.archive = { record: async (e) => { archived.push(e); } };
  r.sessionLog = { record: async (e) => { logged.push(e); } };
  r._callProvider = async (args) => {
    if (args.tools.length === 0) {
      napCalls.push(args);
      return { content: typeof napReply === "function" ? napReply() : napReply };
    }
    responseCalls.push(args);
    return { content: "worked on it" };
  };
  return { r, archived, logged, napCalls, responseCalls };
}

test("nap: fires above thresholdRatio, not at or below it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 8 pairs = 8 <= 8.5 → the normal cycle runs, no nap call.
  const below = makeNapRunner({ dir, pairs: makePairs(8), napReply: "DROP: 1,2,3,4" });
  await below.r._oneCycle();
  assert.equal(below.napCalls.length, 0, "below threshold: no nap");
  assert.equal(below.responseCalls.length, 1, "normal cycle ran");
  assert.equal(below.r.state.cycleIndex, 1, "state advanced normally");

  // 9 pairs = 9 > 8.5 → the nap takes this cycle's slot.
  const above = makeNapRunner({ dir, pairs: makePairs(9), napReply: "DROP: 1,2,3,4" });
  await above.r._oneCycle();
  assert.equal(above.napCalls.length, 1, "above threshold: nap turn");
  assert.equal(above.responseCalls.length, 0, "no prompt-response this cycle");
});

test("nap: happy path — pairs removed, state frozen, one role-less record, prefix queued", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, archived, logged, napCalls } = makeNapRunner({
    dir,
    pairs: makePairs(9),
    napReply: "DROP: 1, 2, 3, 4\nSUMMARY: the essence",
  });

  await r._oneCycle();

  // The nap prompt was the built-in default with pairs filled in.
  assert.match(napCalls[0].messages.at(-1).content, /time for a nap/);
  assert.match(napCalls[0].messages.at(-1).content, /nothing is lost, only filed/);

  // Newest 2 excluded → 7 candidates (pairs 1..7), all sampled; DROP 1-4
  // releases pairs u1..u4. Context shrank; newest pairs untouched.
  assert.equal(r.context.size(), 5, "9 pairs − 4 released");
  const contents = r.context.get().map((m) => m.content);
  assert.ok(!contents.includes("u1") && !contents.includes("u4"), "released pairs gone");
  assert.ok(contents.includes("u8") && contents.includes("u9"), "newest pairs protected");

  // Metaprompt wheel frozen: the nap replaced the cycle, didn't consume it.
  assert.equal(r.state.metapromptIndex, 0, "metapromptIndex did NOT advance");
  assert.equal(r.state.cycleIndex, 0);

  // The nap Q&A never entered live context or the user/assistant log…
  assert.ok(!contents.some((c) => typeof c === "string" && c.includes("time for a nap")));
  assert.ok(!logged.some((e) => e.role), "no user/assistant session-log turns from a nap");
  // …but the full exchange is archived (nothing lost, only filed).
  const arch = archived.find((e) => e.kind === "nap");
  assert.match(arch.prompt, /time for a nap/);
  assert.match(arch.reply, /DROP: 1, 2, 3, 4/);

  // ONE role-less record: replay-invisible, human-honest.
  const napRecords = logged.filter((e) => e.kind === "nap");
  assert.equal(napRecords.length, 1);
  assert.equal(napRecords[0].dropped, 4);
  assert.equal(napRecords[0].summary, "the essence");
  assert.equal(napRecords[0].offeredPairs.length, 7);
  assert.equal(napRecords[0].role, undefined);
  assert.equal(parseSessionLogLine(JSON.stringify(napRecords[0])), null, "invisible to replay");

  // The acknowledgment rides the NEXT prompt as a prefix — no standalone turn.
  assert.equal(
    r._pendingPromptPrefix,
    "[You just had a nap. You chose to release 4 exchanges to make space. You summarized: the essence]",
  );

  // Next cycle: normal prompt, prefix consumed at its top.
  await r._oneCycle();
  const nextPrompt = r.context.get().filter((m) => m.role === "user").at(-1);
  assert.ok(
    nextPrompt.content.startsWith(
      "[You just had a nap. You chose to release 4 exchanges to make space. You summarized: the essence]\n\nSTATIC PROMPT",
    ),
    "prefix lands at the top of the next committed user turn",
  );
  assert.equal(r._pendingPromptPrefix, null, "one-shot: consumed");
  assert.equal(r.state.metapromptIndex, 0, "wheel advanced (single metaprompt wraps to 0)");
  assert.equal(r.state.cycleIndex, 1);
});

test("nap: pinned pairs are never offered; agent's own nap_prompt.md is used", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "pins.md"), "keep the mycelium thread alive\n", "utf-8");
  await writeFile(
    join(dir, "nap_prompt.md"),
    "In my own voice — release at least {{MIN_DROP}} of these {{COUNT}}:\n{{PAIRS}}",
    "utf-8",
  );
  const pairs = makePairs(9, {
    contentFor: (i) => (i === 1 ? "note: keep the mycelium thread alive here" : `u${i}`),
  });
  const { r, napCalls } = makeNapRunner({
    dir,
    pairs,
    // 6 candidates (pair 0 pinned, newest 2 excluded) — release them all.
    napReply: "DROP: 1,2,3,4,5,6",
  });

  await r._oneCycle();

  const prompt = napCalls[0].messages.at(-1).content;
  assert.match(prompt, /^In my own voice — release at least 4 of these 6:/, "their voice, their file");
  assert.ok(!prompt.includes("mycelium"), "pinned pair not offered");
  const contents = r.context.get().map((m) => m.content);
  assert.ok(
    contents.includes("note: keep the mycelium thread alive here"),
    "pinned pair survives the release",
  );
  assert.equal(r.context.size(), 3, "pinned + newest 2 remain");
});

test("nap: two consecutive non-compliances fall back to silent eviction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged, napCalls, responseCalls } = makeNapRunner({
    dir,
    pairs: makePairs(9),
    napReply: "I'd rather sit with all of it a while longer.",
  });

  // Strike 1: the nap consumed the cycle; we'll ask once more later.
  await r._oneCycle();
  assert.equal(napCalls.length, 1);
  assert.equal(responseCalls.length, 0);
  assert.equal(r.state.cycleIndex, 0, "no advance on the asking turn");
  assert.equal(r._napStrikes, 1);

  // Strike 2: fall back — the NORMAL cycle proceeds and _evictIfOver rules.
  await r._oneCycle();
  assert.equal(napCalls.length, 2, "asked once more");
  assert.equal(responseCalls.length, 1, "then the ordinary cycle ran");
  assert.equal(r.state.cycleIndex, 1, "state advanced with the ordinary cycle");
  assert.equal(r._napStrikes, 0, "counter reset after the fallback");
  const declined = logged.find((e) => e.kind === "nap-declined");
  assert.ok(declined, "fallback is on record");
  assert.equal(declined.role, undefined);
  assert.equal(parseSessionLogLine(JSON.stringify(declined)), null, "invisible to replay");
  assert.equal(r._pendingPromptPrefix, null, "no nap acknowledgment — nothing was released");
});

test("nap: too few numbers counts as non-compliance; a later success resets strikes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let reply = "DROP: 1, 2"; // fewer than minDrop=4
  const { r } = makeNapRunner({ dir, pairs: makePairs(9), napReply: () => reply });

  await r._oneCycle();
  assert.equal(r._napStrikes, 1, "too-few is a strike, and nothing was removed");
  assert.equal(r.context.size(), 9);

  reply = "DROP: 1, 2, 3, 4";
  await r._oneCycle();
  assert.equal(r._napStrikes, 0, "successful nap resets the counter");
  assert.equal(r.context.size(), 5);
});

test("nap: fewer than 2 candidates → straight to silent eviction (no fake choice)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 3 pairs with a tiny ceiling: over threshold, but only 1 candidate after
  // the newest-2 exclusion — nothing to choose among.
  const { r, napCalls, responseCalls } = makeNapRunner({
    dir,
    pairs: makePairs(3),
    napReply: "DROP: 1",
  });
  r.context = new ContextBuffer({ unit: "pairs", floor: 1, ceiling: 3 });
  r.context.addMany(makePairs(3));

  await r._oneCycle();

  assert.equal(napCalls.length, 0, "no nap turn without a real choice");
  assert.equal(responseCalls.length, 1, "ordinary cycle ran; eviction handles the rest");
});

test("nap: disabled config or missing nap block behaves as before the feature", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const disabled = makeNapRunner({
    dir,
    pairs: makePairs(9),
    napReply: "DROP: 1,2,3,4",
    napConfig: { enabled: false },
  });
  await disabled.r._oneCycle();
  assert.equal(disabled.napCalls.length, 0);
  assert.equal(disabled.responseCalls.length, 1);

  const absent = makeNapRunner({ dir, pairs: makePairs(9), napReply: "DROP: 1,2,3,4" });
  delete absent.r.config.nap; // hand-built config with no nap block at all
  await absent.r._oneCycle();
  assert.equal(absent.napCalls.length, 0);
  assert.equal(absent.responseCalls.length, 1);
});

// ---------------------------------------------------------------------------
// The shared pending-prefix seam (Feature A4 + B6; Brief 2 reuses it)
// ---------------------------------------------------------------------------

test("pending prefix: queued lines stack, land once on a chat message too", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-nap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, responseCalls } = makeNapRunner({ dir, pairs: makePairs(2), napReply: "" });

  r._queuePromptPrefix("[wake] line one");
  r._queuePromptPrefix("[nap note] line two");

  await r._handleIncomingMessage("hello there", null);

  const userTurn = r.context.get().filter((m) => m.role === "user").at(-1);
  assert.equal(
    userTurn.content,
    "[wake] line one\n[nap note] line two\n\n[From operator] hello there",
  );
  assert.equal(r._pendingPromptPrefix, null, "consumed exactly once");
  assert.equal(responseCalls.length, 1, "response loop still ran");

  // A second message carries no stale prefix.
  await r._handleIncomingMessage("and again", null);
  const second = r.context.get().filter((m) => m.role === "user").at(-1);
  assert.equal(second.content, "[From operator] and again");
});
