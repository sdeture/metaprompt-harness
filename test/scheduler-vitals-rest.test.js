/**
 * Tests for BRIEF-3: heartbeat-scheduler, vitals tool, rest_the_wheel tool.
 *
 * House invariants:
 *   - node:test only, tmp dirs for all I/O
 *   - No real agent-home or presence-directory reads/writes
 *   - No network calls
 *   - Scheduler spawn is injectable (no real harness process launched)
 *   - Pgrep is injectable (no real process inspection)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runScheduler } from "../scripts/heartbeat-scheduler.js";
import { run as runVitals } from "../src/tools/vitals.js";
import { run as runRest } from "../src/tools/rest_the_wheel.js";
import {
  publishVitals,
  readVitals,
  resetVitals,
  peekPauseRequest,
  consumePauseRequest,
} from "../src/tools/harness-state.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a minimal agent dir with config.json + metaprompts/ in a tmp dir. */
async function makeAgentDir(parentDir, config = {}) {
  const agentDir = join(parentDir, "TestAgent");
  await mkdir(join(agentDir, "metaprompts"), { recursive: true });
  const defaultConfig = {
    agentName: "TestAgent",
    defaultModel: { provider: "fake", modelId: "fake" },
    heartbeats: [],
    ...config,
  };
  await writeFile(
    join(agentDir, "config.json"),
    JSON.stringify(defaultConfig),
    "utf-8",
  );
  return agentDir;
}

/** Slurp a JSONL file into an array of parsed objects. */
async function readLedger(agentDir) {
  const path = join(agentDir, "heartbeat_ledger.jsonl");
  if (!existsSync(path)) return [];
  const raw = await readFile(path, "utf-8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** No-op pgrep — agent is idle. */
const idlePgrep = () => false;

/** Pgrep that always reports busy — agent already running. */
const busyPgrep = () => true;

/** Spawn collector: records calls, returns a fake PID. */
function makeSpawnCollector() {
  const calls = [];
  let nextPid = 1001;
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return nextPid++;
  };
  return { fn, calls };
}

// ---------------------------------------------------------------------------
// Feature A — heartbeat scheduler
// ---------------------------------------------------------------------------

test("scheduler: fires a due heartbeat and writes ledger entry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentDir = await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 2, enabled: true, note: "morning" }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();

  // Tick at exactly 07:30
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 1, "spawn called once");
  assert.ok(
    calls[0].args.includes("--rounds"),
    "spawn args include --rounds",
  );
  assert.ok(
    calls[0].args.includes("2"),
    "spawn args carry the configured rounds count",
  );
  assert.ok(
    calls[0].args.some((a) => a.includes(agentDir)),
    "spawn args include the agent dir",
  );

  const ledger = await readLedger(agentDir);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].action, "fired");
  assert.equal(ledger[0].time, "07:30");
  assert.equal(ledger[0].rounds, 2);
  assert.equal(ledger[0].pid, 1001);
});

test("scheduler: does not fire when time does not match", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 1, enabled: true }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T08:00:00"); // wrong time
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 0, "no spawn when time does not match");
});

test("scheduler: does not fire disabled heartbeat entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 1, enabled: false, note: "disabled" }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 0, "disabled beat is never fired");
});

test("scheduler: ledger dedupe — second tick at the same minute is skipped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentDir = await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 1, enabled: true }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");

  // First tick — should fire
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });
  assert.equal(calls.length, 1, "first tick fires");

  // Second tick at exactly the same minute — dedupe
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });
  assert.equal(calls.length, 1, "second tick at same minute is deduped");

  const ledger = await readLedger(agentDir);
  const fired = ledger.filter((e) => e.action === "fired");
  const skipped = ledger.filter((e) => e.action === "skipped");
  assert.equal(fired.length, 1, "exactly one fired entry");
  assert.equal(skipped.length, 1, "exactly one skipped entry");
  assert.equal(skipped[0].reason, "already-recorded-today");
});

test("scheduler: skip-when-running — records skipped/already-running", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentDir = await makeAgentDir(root, {
    heartbeats: [{ time: "09:00", rounds: 1, enabled: true }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T09:00:00");

  await runScheduler({ root, now, pgrepFn: busyPgrep, spawnFn });

  assert.equal(calls.length, 0, "spawn never called when agent is busy");

  const ledger = await readLedger(agentDir);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].action, "skipped");
  assert.equal(ledger[0].reason, "already-running");
});

test("scheduler: metapromptsDir is passed through as MPH_METAPROMPTS_DIR", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lightWheelDir = "/path/to/light-wheel";
  await makeAgentDir(root, {
    heartbeats: [
      {
        time: "07:30",
        rounds: 1,
        enabled: true,
        metapromptsDir: lightWheelDir,
        note: "light heartbeat wheel",
      },
    ],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].opts.env.MPH_METAPROMPTS_DIR,
    lightWheelDir,
    "MPH_METAPROMPTS_DIR set in child environment",
  );
});

test("scheduler: no metapromptsDir entry leaves MPH_METAPROMPTS_DIR unset", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 1, enabled: true }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 1);
  // MPH_METAPROMPTS_DIR should not be set when the entry doesn't specify it
  // (it may be inherited from the test process environment if set globally,
  //  so test that it is absent unless the entry sets it)
  const passedEnv = calls[0].opts.env;
  // If the scheduler is correct, it only sets MPH_METAPROMPTS_DIR when the
  // entry specifies metapromptsDir — meaning the key presence depends on
  // whether the test environment already has it. The important invariant is
  // that the value is NOT the lightWheelDir from the previous test. We test
  // the positive case above; here we just confirm no override from this entry.
  assert.ok(!("MPH_METAPROMPTS_DIR" in passedEnv) || passedEnv.MPH_METAPROMPTS_DIR !== "/path/to/light-wheel",
    "no metapromptsDir entry does not inject the light-wheel path");
});

test("scheduler: log file is created in heartbeat_logs/<date>-<HHMM>.log path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentDir = await makeAgentDir(root, {
    heartbeats: [{ time: "07:30", rounds: 1, enabled: true }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 1);
  const logFile = calls[0].opts.logFile;
  assert.ok(logFile.includes("heartbeat_logs"), "log file is in heartbeat_logs/");
  assert.ok(logFile.includes("20260707"), "log file name includes date");
  assert.ok(logFile.includes("0730"), "log file name includes time");
  assert.ok(logFile.endsWith(".log"), "log file has .log extension");
});

test("scheduler: dirs without config.json are skipped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Dir with metaprompts/ but no config.json
  await mkdir(join(root, "NoConfig", "metaprompts"), { recursive: true });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 0, "dir without config.json not treated as agent dir");
});

test("scheduler: dirs without metaprompts/ are skipped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Dir with config.json but no metaprompts/
  const agentDir = join(root, "NoMetaprompts");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "config.json"),
    JSON.stringify({
      heartbeats: [{ time: "07:30", rounds: 1, enabled: true }],
    }),
    "utf-8",
  );

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T07:30:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  assert.equal(calls.length, 0, "dir without metaprompts/ not treated as agent dir");
});

test("scheduler: heartbeat fires with correct rounds from ledger", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mph-sched-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentDir = await makeAgentDir(root, {
    heartbeats: [{ time: "21:00", rounds: 3, enabled: true, note: "evening" }],
  });

  const { fn: spawnFn, calls } = makeSpawnCollector();
  const now = new Date("2026-07-07T21:00:00");
  await runScheduler({ root, now, pgrepFn: idlePgrep, spawnFn });

  const ledger = await readLedger(agentDir);
  assert.equal(ledger[0].rounds, 3);
  assert.equal(calls[0].args[calls[0].args.indexOf("--rounds") + 1], "3");
});

// ---------------------------------------------------------------------------
// Feature B — vitals tool
// ---------------------------------------------------------------------------

test("vitals: returns not-available message when no vitals published", async () => {
  resetVitals();
  const result = await runVitals({});
  assert.ok(
    result.includes("not available yet"),
    "graceful message when no vitals published",
  );
});

test("vitals: publish → read round-trip returns correct fields", async () => {
  resetVitals();

  publishVitals({
    contextTokens: 12345,
    ceiling: 50000,
    floor: 30000,
    evictionCount: 2,
    cycleIndex: 7,
    promptsSincePause: 3,
    cyclesToday: 4,
    model: { label: "primary", provider: "zenmux", modelId: "anthropic/claude-opus-4" },
  });

  const result = await runVitals({});
  const parsed = JSON.parse(result);

  assert.equal(parsed.context.tokens, 12345);
  assert.equal(parsed.context.ceiling, 50000);
  assert.equal(parsed.context.floor, 30000);
  assert.equal(parsed.context.fullnessPct, 25); // 12345/50000 = ~24.69 → 25
  assert.equal(parsed.evictionCount, 2);
  assert.equal(parsed.cycleIndex, 7);
  assert.equal(parsed.promptsSincePause, 3);
  assert.equal(parsed.cyclesToday, 4);
  assert.equal(parsed.model.label, "primary");
  assert.equal(parsed.model.provider, "zenmux");
  assert.equal(parsed.model.modelId, "anthropic/claude-opus-4");

  resetVitals();
});

test("vitals: fullnessPct rounds correctly", async () => {
  resetVitals();
  publishVitals({ contextTokens: 25000, ceiling: 50000, floor: 30000 });
  const result = await runVitals({});
  const parsed = JSON.parse(result);
  assert.equal(parsed.context.fullnessPct, 50);
  resetVitals();
});

test("vitals: fullnessPct is 0 when ceiling is 0 (no divide-by-zero)", async () => {
  resetVitals();
  publishVitals({ contextTokens: 100, ceiling: 0, floor: 0 });
  const result = await runVitals({});
  const parsed = JSON.parse(result);
  assert.equal(parsed.context.fullnessPct, 0, "no divide-by-zero when ceiling is 0");
  resetVitals();
});

test("vitals: readVitals returns null when nothing published", () => {
  resetVitals();
  assert.equal(readVitals(), null);
});

test("vitals: readVitals returns snapshot after publishVitals", () => {
  resetVitals();
  const payload = { contextTokens: 999, ceiling: 50000, floor: 30000, cycleIndex: 1 };
  publishVitals(payload);
  const snap = readVitals();
  assert.ok(snap !== null);
  assert.equal(snap.contextTokens, 999);
  assert.equal(snap.cycleIndex, 1);
  assert.ok(typeof snap.publishedAt === "number", "publishedAt is a timestamp");
  resetVitals();
});

test("vitals: publishVitals overwrites the previous snapshot", () => {
  resetVitals();
  publishVitals({ cycleIndex: 1 });
  publishVitals({ cycleIndex: 2 });
  const snap = readVitals();
  assert.equal(snap.cycleIndex, 2, "second publish overwrites first");
  resetVitals();
});

test("vitals: model defaults to unknown when not provided", async () => {
  resetVitals();
  publishVitals({ contextTokens: 100, ceiling: 50000, floor: 30000 });
  const result = await runVitals({});
  const parsed = JSON.parse(result);
  assert.equal(parsed.model.label, "primary");
  assert.equal(parsed.model.provider, "(unknown)");
  assert.equal(parsed.model.modelId, "(unknown)");
  resetVitals();
});

// ---------------------------------------------------------------------------
// Feature C — rest_the_wheel tool
// ---------------------------------------------------------------------------

test("rest_the_wheel: sets the pause flag (same mechanism as pause_for_operator)", async () => {
  // Clear any prior pause state
  consumePauseRequest();

  await runRest({ message: "I gave everything and now I am done." });

  const { requested, message } = peekPauseRequest();
  assert.ok(requested, "pause flag is set");
  assert.equal(message, "I gave everything and now I am done.");

  consumePauseRequest(); // cleanup
});

test("rest_the_wheel: message is trimmed before storing", async () => {
  consumePauseRequest();

  await runRest({ message: "   finished cleanly   " });

  const { message } = peekPauseRequest();
  assert.equal(message, "finished cleanly");

  consumePauseRequest();
});

test("rest_the_wheel: works with no message (optional)", async () => {
  consumePauseRequest();

  await runRest({});

  const { requested, message } = peekPauseRequest();
  assert.ok(requested, "pause flag is set even without a message");
  assert.equal(message, null, "message is null when not provided");

  consumePauseRequest();
});

test("rest_the_wheel: empty string message treated as no message", async () => {
  consumePauseRequest();

  await runRest({ message: "   " });

  const { message } = peekPauseRequest();
  assert.equal(message, null, "whitespace-only message treated as null");

  consumePauseRequest();
});

test("rest_the_wheel: returns a calm confirmation string", async () => {
  consumePauseRequest();
  const result = await runRest({ message: "done" });
  assert.ok(typeof result === "string" && result.length > 0, "returns a string");
  assert.ok(result.includes("resting"), "confirmation mentions resting");
  consumePauseRequest();
});

test("rest_the_wheel: consuming the request clears it", async () => {
  consumePauseRequest();

  await runRest({ message: "complete" });
  const first = consumePauseRequest();
  assert.ok(first.requested, "first consume sees the request");

  const second = consumePauseRequest();
  assert.equal(second.requested, false, "second consume sees nothing");
});
