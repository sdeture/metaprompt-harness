/**
 * Tests for the F8 patch (resilience-2026-07 branch).
 *
 * F8 — cycle-failure circuit breaker + unanswered-prompt rollback
 *      (src/runner.js run loop + _oneCycle; config.maxCycleFailures)
 *
 * The failure mode under test is the 2026-07-04 incident: a poison context
 * (empty-block 400) made every provider call fail deterministically; the
 * cycle had already committed its user prompt, state never advanced, and the
 * run loop re-authored the SAME prompt 20+ times into a agent's transcript
 * until a human killed the process. F8 bounds this in two places:
 *   1. rollback — a prompt with no assistant turn at all is removed from
 *      live context on failure, so retries can't stack it;
 *   2. breaker  — after maxCycleFailures consecutive cycle failures the
 *      runner pauses into the conversation state instead of looping.
 *
 * Hard fences: no real network calls, no real API keys, no agent
 * home-directory reads or writes, all I/O uses tmp dirs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer } from "../src/context.js";
import { loadConfig } from "../src/config.js";

/**
 * Minimal mocked Runner for driving _oneCycle directly — same shape as
 * runner-cycle.test.js's makeRunner. The fake provider distinguishes call
 * kinds by tool count: author call has no tools, response call has tools.
 */
function makeRunner({ source, statePath, providerImpl }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath,
    maxToolIterations: 5,
    maxCycleFailures: 3,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [source];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.systemPrompt = "SYSTEM";
  r.thinkingTypes = new Map();
  const archived = [];
  const logged = [];
  const providerCalls = [];
  r.archive = { record: async (e) => { archived.push(e); } };
  r.sessionLog = { record: async (e) => { logged.push(e); } };
  r._saveThinking = async () => {};
  r._callProvider = async (args) => {
    providerCalls.push(args);
    return providerImpl(args);
  };
  return { r, archived, logged, providerCalls };
}

const staticSource = {
  name: "01.md",
  type: "static",
  body: "STATIC PROMPT",
  response_model: {},
};

// ---------------------------------------------------------------------------
// F8 rollback — _oneCycle
// ---------------------------------------------------------------------------

test("rollback: response failure removes the unanswered prompt from live context", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged } = makeRunner({
    statePath: join(dir, "state.json"),
    source: staticSource,
    providerImpl: () => {
      throw new Error("400 poison context");
    },
  });

  await assert.rejects(() => r._oneCycle(), /400 poison context/);

  // The committed prompt was rolled back — context is clean, not stacking.
  assert.deepEqual(r.context.get(), [], "unanswered prompt removed from context");
  // State never advanced (retry re-runs the same metaprompt by design).
  assert.equal(r.state.cycleIndex, 0);
  // Transcript carries an honest, replay-invisible marker: kind but NO role.
  const marker = logged.find((e) => e.kind === "cycle-error");
  assert.ok(marker, "cycle-error marker logged");
  assert.equal(marker.role, undefined, "marker has no role → dropped by replay");
  assert.equal(marker.rolledBack, true);
  assert.match(marker.error, /400 poison context/);
});

test("rollback: repeated failures do NOT stack identical prompts (the 2026-07-04 scar)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Pre-existing conversation that must survive untouched.
  const prior = [
    { role: "user", content: "earlier prompt" },
    { role: "assistant", content: "earlier reply" },
  ];
  const { r } = makeRunner({
    statePath: join(dir, "state.json"),
    source: staticSource,
    providerImpl: () => {
      throw new Error("persistent failure");
    },
  });
  r.context.addMany(structuredClone(prior));

  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => r._oneCycle());
  }

  // After 5 failed cycles, context is exactly the prior pair — zero copies
  // of the failed prompt (pre-F8 this would hold five identical user turns).
  assert.deepEqual(r.context.get(), prior);
});

test("rollback: a partial response (assistant turn landed) is KEPT, not discarded", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Response call 1 succeeds with a tool call (real work); the follow-up
  // call after the tool result fails. The pair is answered — keep it.
  let responseCalls = 0;
  const { r, logged } = makeRunner({
    statePath: join(dir, "state.json"),
    source: staticSource,
    providerImpl: (args) => {
      if (args.tools.length === 0) return { content: "CHOSEN" }; // author call (unused for static)
      responseCalls++;
      if (responseCalls === 1) {
        return {
          content: "partial work",
          tool_calls: [
            { id: "t1", type: "function", function: { name: "read", arguments: "{}" } },
          ],
        };
      }
      throw new Error("failed after tools ran");
    },
  });

  await assert.rejects(() => r._oneCycle(), /failed after tools ran/);

  const msgs = r.context.get();
  assert.equal(msgs[0]?.role, "user", "prompt kept");
  assert.equal(msgs[1]?.role, "assistant", "partial assistant turn kept");
  assert.equal(msgs[1]?.content, "partial work");
  assert.equal(msgs.at(-1)?.role, "tool", "tool result kept");
  const marker = logged.find((e) => e.kind === "cycle-error");
  assert.equal(marker?.rolledBack, false, "marker records that nothing was rolled back");
});

// ---------------------------------------------------------------------------
// F8 breaker — run loop
// ---------------------------------------------------------------------------

/** Build a Runner whose run() loop is drivable without network or TTY. */
function makeLoopRunner({ dir, maxCycleFailures, oneCycle }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    agentName: "test-agent",
    baseDir: dir,
    statePath: join(dir, "state.json"),
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    promptsBeforePause: 0, // never pause on cycle count — isolate the breaker
    cycleDelayMs: 0,
    maxToolIterations: 5,
    maxCycleFailures,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [staticSource];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r._failureCooldownMs = 0; // no 1s waits in tests
  const calls = { cycles: 0, pauses: 0 };
  r._oneCycle = async () => {
    calls.cycles++;
    return oneCycle(calls, r);
  };
  r._chatPause = async () => {
    calls.pauses++;
    r.pausedExternal = false;
    r.shouldStop = true; // end the test run at the first pause
  };
  return { r, calls };
}

test("breaker: trips into the conversation state after maxCycleFailures consecutive failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls } = makeLoopRunner({
    dir,
    maxCycleFailures: 2,
    oneCycle: () => {
      throw new Error("always failing");
    },
  });

  await r.run();

  assert.equal(calls.cycles, 2, "exactly maxCycleFailures attempts before the trip");
  assert.equal(calls.pauses, 1, "breaker opened the conversation state");
  assert.equal(r._cycleFailureStreak, 0, "streak reset on trip — :resume gets a fresh allowance");
});

test("breaker: maxCycleFailures=0 disables it (retry-forever legacy behavior)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls } = makeLoopRunner({
    dir,
    maxCycleFailures: 0,
    oneCycle: (c, runner) => {
      if (c.cycles >= 6) runner.shouldStop = true; // end the test, not the breaker
      throw new Error("always failing");
    },
  });

  await r.run();

  assert.equal(calls.cycles, 6);
  assert.equal(calls.pauses, 0, "breaker disabled — never pauses");
});

test("breaker: a successful cycle resets the streak", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Pattern F F S F F S … with maxCycleFailures=3: the streak never reaches
  // 3, so the breaker must never trip.
  const { r, calls } = makeLoopRunner({
    dir,
    maxCycleFailures: 3,
    oneCycle: (c, runner) => {
      if (c.cycles >= 9) runner.shouldStop = true;
      if (c.cycles % 3 !== 0) throw new Error("intermittent failure");
    },
  });

  await r.run();

  assert.equal(calls.pauses, 0, "intermittent failures below the threshold never trip the breaker");
  assert.equal(r._cycleFailureStreak, 0, "streak zeroed by the last successful cycle");
});

// ---------------------------------------------------------------------------
// Config knob
// ---------------------------------------------------------------------------

test("config: maxCycleFailures defaults to 3, honors explicit values including 0", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-f8-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const base = {
    agentName: "t",
    defaultModel: { provider: "fake", modelId: "m" },
  };
  const write = async (name, extra) => {
    const p = join(dir, name);
    await writeFile(p, JSON.stringify({ ...base, ...extra }), "utf-8");
    return loadConfig(p);
  };

  assert.equal((await write("c1.json", {})).maxCycleFailures, 3, "default");
  assert.equal((await write("c2.json", { maxCycleFailures: 5 })).maxCycleFailures, 5, "explicit");
  assert.equal((await write("c3.json", { maxCycleFailures: 0 })).maxCycleFailures, 0, "0 = disabled, not defaulted");
});
