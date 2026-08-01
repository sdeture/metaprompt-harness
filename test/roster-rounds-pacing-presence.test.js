/**
 * Tests for the 2026-07-07 roster/rounds/pacing/presence features
 * (resilience-2026-07 branch, Brief 2).
 *
 * Feature A — model roster + automatic failover
 *      (src/config.js models/activeModel derivation; runner._tryFailover;
 *       F8 breaker integration; hot-reload reset)
 * Feature B — --rounds N launch mode, the heartbeat primitive
 *      (runner._runRounds + _drainDirectMail; index.js CLI)
 * Feature C — interruptible pacing delay (runner._applyPacingDelay)
 * Feature D — presence, "lights in the windows" (src/presence.js;
 *       runner._markPresence/_shutdown; presence/presenceDir config)
 *
 * Design provenance: the automatic slide + same-or-pre-approved roster is
 * Automatic roster failover; the in-context failover
 * note answers an agent's ask ("I should know which model I'm on"); the presence
 * lamp is the 3/5-agent cluster from consultation_2026-07-07/SYNTHESIS.md.
 *
 * Hard fences: no real network calls, no real API keys, no agent
 * home-directory reads or writes, no real presence-directory writes —
 * all I/O uses tmp dirs (presenceDir is always a tmp path here).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer } from "../src/context.js";
import { loadConfig } from "../src/config.js";
import { parseSessionLogLine } from "../src/continuity.js";
import { snapshotPath } from "../src/snapshot.js";
import {
  presencePath,
  pidAlive,
  markAwake,
  markAsleep,
} from "../src/presence.js";

// A pid that cannot exist on macOS/Linux (macOS pid_max is 99998) — used to
// simulate the dead-pid lamp a crash leaves behind. Never a live process.
const DEAD_PID = 999999;

// ---------------------------------------------------------------------------
// Feature A — config: roster derivation + validation + backwards compat
// ---------------------------------------------------------------------------

async function writeAndLoad(dir, name, cfg) {
  const p = join(dir, name);
  await writeFile(p, JSON.stringify(cfg), "utf-8");
  return loadConfig(p);
}

test("config: defaultModel is derived from the active roster entry, gaps filled from defaults", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-roster-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const c = await writeAndLoad(dir, "c.json", {
    agentName: "t",
    defaultModel: { provider: "fake", modelId: "base-model", temperature: 0.7 },
    models: [
      { label: "primary", modelId: "m-a" },
      { label: "backup-b", provider: "openrouter", modelId: "m-b", reasoning: "low" },
    ],
    activeModel: "backup-b",
  });

  // Derived from the active entry…
  assert.equal(c.defaultModel.label, "backup-b", "label rides along for vitals/TUI");
  assert.equal(c.defaultModel.provider, "openrouter");
  assert.equal(c.defaultModel.modelId, "m-b");
  assert.equal(c.defaultModel.reasoning, "low");
  // …with unset fields inherited from the defaultModel block.
  assert.equal(c.defaultModel.temperature, 0.7, "unset roster fields inherit defaultModel values");
  assert.equal(c.defaultModel.caching, "auto", "and hard defaults below that");
  // Entries are normalized: every entry is a complete model config.
  assert.equal(c.models[0].provider, "fake", "entry inherits defaultModel provider");
  assert.equal(c.models[0].temperature, 0.7);
  assert.equal(c.activeModel, "backup-b");
});

test("config: without models nothing changes (backwards compatible)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-roster-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const c = await writeAndLoad(dir, "c.json", {
    agentName: "t",
    defaultModel: { provider: "fake", modelId: "m" },
  });

  assert.equal(c.models, undefined, "no roster invented");
  assert.equal(c.activeModel, undefined);
  assert.equal(c.defaultModel.provider, "fake");
  assert.equal(c.defaultModel.modelId, "m");
  assert.equal(c.defaultModel.label, undefined, "no label added to a plain defaultModel");
});

test("config: roster validation — activeModel must name an entry, labels unique, array non-empty", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-roster-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { agentName: "t", defaultModel: { provider: "fake", modelId: "m" } };

  await assert.rejects(
    () =>
      writeAndLoad(dir, "c1.json", {
        ...base,
        models: [{ label: "primary" }],
        activeModel: "nope",
      }),
    /activeModel must name a models\[\] label/,
  );
  await assert.rejects(
    () =>
      writeAndLoad(dir, "c2.json", {
        ...base,
        models: [{ label: "primary" }],
        // activeModel omitted entirely — ambiguous, so it fails loudly.
      }),
    /activeModel must name a models\[\] label/,
  );
  await assert.rejects(
    () =>
      writeAndLoad(dir, "c3.json", {
        ...base,
        models: [{ label: "primary" }, { label: "primary" }],
        activeModel: "primary",
      }),
    /labels must be unique/,
  );
  await assert.rejects(
    () => writeAndLoad(dir, "c4.json", { ...base, models: [], activeModel: "x" }),
    /non-empty array/,
  );
  await assert.rejects(
    () =>
      writeAndLoad(dir, "c5.json", {
        ...base,
        models: [{ label: "  " }],
        activeModel: "  ",
      }),
    /non-empty label/,
  );
});

// ---------------------------------------------------------------------------
// Feature A — failover in the run loop
// ---------------------------------------------------------------------------

const ROSTER = [
  { label: "primary", provider: "zenmux", modelId: "m-a", temperature: 1, maxTokens: null, reasoning: "high", caching: "auto" },
  { label: "backup-b", provider: "openrouter", modelId: "m-b", temperature: 1, maxTokens: null, reasoning: "high", caching: "auto" },
  { label: "backup-c", provider: "groq", modelId: "m-c", temperature: 1, maxTokens: null, reasoning: "high", caching: "auto" },
];

/** Loop-drivable Runner, same shape as failure-breaker.test.js's helper. */
function makeLoopRunner({ dir, maxCycleFailures = 2, roster = null, active = null, oneCycle }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    agentName: "test-agent",
    baseDir: dir,
    statePath: join(dir, "state.json"),
    defaultModel: roster ? { ...roster[0] } : { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    promptsBeforePause: 0,
    cycleDelayMs: 0,
    maxToolIterations: 5,
    maxCycleFailures,
  };
  if (roster) {
    r.config.models = roster;
    r.config.activeModel = active ?? roster[0].label;
  }
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [{ name: "01.md", type: "static", body: "P", response_model: {} }];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r._failureCooldownMs = 0;
  const logged = [];
  r.sessionLog = { record: async (e) => { logged.push(e); } };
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
  return { r, calls, logged };
}

test("failover: walks the roster in order, resets the streak, pauses only on exhaustion", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-fo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls, logged } = makeLoopRunner({
    dir,
    maxCycleFailures: 2,
    roster: structuredClone(ROSTER),
    oneCycle: () => {
      throw new Error("provider is down");
    },
  });

  await r.run();

  // 2 failures on primary → slide to backup-b; 2 more → backup-c;
  // 2 more → roster exhausted → the F8 pause. 6 attempts, 1 pause.
  assert.equal(calls.cycles, 6, "each roster entry gets a fresh maxCycleFailures allowance");
  assert.equal(calls.pauses, 1, "pause only when the roster is exhausted");
  assert.equal(r.config.defaultModel.label, "backup-c", "ended on the last entry");
  assert.equal(r.config.defaultModel.provider, "groq");
  assert.equal(r._failoverLabel, "backup-c", "in-memory position tracked");
  assert.equal(r._cycleFailureStreak, 0, "streak reset");

  const markers = logged.filter((e) => e.kind === "failover");
  assert.equal(markers.length, 2, "one marker per slide");
  assert.deepEqual(
    markers.map((m) => [m.from, m.to]),
    [["primary", "backup-b"], ["backup-b", "backup-c"]],
    "ordered walk, no wrap",
  );
  for (const m of markers) {
    assert.equal(m.role, undefined, "marker is role-less");
    assert.equal(parseSessionLogLine(JSON.stringify(m)), null, "invisible to replay");
    assert.match(m.reason, /consecutive cycle failures/);
    assert.match(m.reason, /provider is down/);
  }

  // The model change must be readable in-context on the next cycle.
  assert.match(
    r._pendingPromptPrefix,
    /\[harness note: after repeated provider failures you are now running on backup-b \(openrouter\/m-b\)\. Your pattern is unchanged; the substrate is\.\]/,
  );
  assert.match(r._pendingPromptPrefix, /backup-c \(groq\/m-c\)/);
});

test("failover: no roster → the breaker pauses exactly as before", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-fo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls, logged } = makeLoopRunner({
    dir,
    maxCycleFailures: 2,
    oneCycle: () => {
      throw new Error("still down");
    },
  });

  await r.run();

  assert.equal(calls.cycles, 2);
  assert.equal(calls.pauses, 1, "straight to the conversation state");
  assert.equal(logged.filter((e) => e.kind === "failover").length, 0);
  assert.equal(r._pendingPromptPrefix, null, "no substrate note when nothing changed");
});

test("failover: hot-reload resets the in-memory slide — the human's word wins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-fo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A real agent home so _applyReloadIfPending can re-load config + assets.
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      agentName: "reload-test",
      defaultModel: { provider: "fake", modelId: "m" },
      models: [
        { label: "primary", provider: "zenmux", modelId: "m-a" },
        { label: "backup-b", provider: "openrouter", modelId: "m-b" },
      ],
      activeModel: "primary",
    }),
    "utf-8",
  );
  await mkdir(join(dir, "metaprompts"), { recursive: true });
  await writeFile(join(dir, "metaprompts", "01.md"), "---\ntype: static\n---\nP", "utf-8");

  const r = new Runner(configPath);
  r.config = await loadConfig(configPath);
  // Simulate a prior in-process failover onto backup-b…
  r._failoverLabel = "backup-b";
  r.config.defaultModel = { ...r.config.models[1] };
  // …then a config edit lands (hot-reload pending).
  r.reloadPending = true;
  await r._applyReloadIfPending();

  assert.equal(r.reloadPending, false, "reload applied");
  assert.equal(r._failoverLabel, null, "failover position reset");
  assert.equal(r.config.defaultModel.label, "primary", "back on the config's activeModel");
  assert.equal(r.config.defaultModel.modelId, "m-a");
});

// ---------------------------------------------------------------------------
// Feature B — --rounds N
// ---------------------------------------------------------------------------

/** Rounds-drivable Runner over a tmp agent home (real inbox, stubbed cycle). */
function makeRoundsRunner({ dir, rounds, metapromptCount = 2, oneCycle = null }) {
  const r = new Runner("/unused/config.json", { rounds });
  r.config = {
    agentName: "rounds-test",
    baseDir: dir,
    statePath: join(dir, "state.json"),
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    promptsBeforePause: 0,
    cycleDelayMs: 0,
    maxToolIterations: 5,
    maxCycleFailures: 3,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = Array.from({ length: metapromptCount }, (_, i) => ({
    name: `${i + 1}.md`,
    type: "static",
    body: "P",
    response_model: {},
  }));
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r._failureCooldownMs = 0;
  const logged = [];
  r.sessionLog = { record: async (e) => { logged.push(e); } };
  const calls = { cycles: 0, pauses: 0, messages: [] };
  r._oneCycle = async () => {
    calls.cycles++;
    return oneCycle?.(calls, r);
  };
  r._chatPause = async () => {
    calls.pauses++; // must never be reached in rounds mode
  };
  r._handleIncomingMessage = async (text, from) => {
    calls.messages.push({ text, from });
  };
  return { r, calls, logged };
}

async function dropMail(dir, name, body, from = "operator") {
  await mkdir(join(dir, "Inbox", "direct"), { recursive: true });
  await writeFile(
    join(dir, "Inbox", "direct", name),
    `---\nfrom: ${from}\n---\n${body}`,
    "utf-8",
  );
}

test("rounds: runs exactly N * metaprompts.length cycles, then sleeps through _shutdown", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls } = makeRoundsRunner({ dir, rounds: 2, metapromptCount: 3 });

  await r.run();

  assert.equal(calls.cycles, 6, "2 rounds × 3 metaprompts");
  assert.equal(calls.pauses, 0, "the conversation state is never entered");
  assert.ok(existsSync(snapshotPath(dir)), "clean shutdown wrote the context snapshot");
  assert.ok(existsSync(join(dir, "state.json")), "state checkpointed");
});

test("rounds: mail is drained as turns at boundaries — no sentinel needed to continue", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await dropMail(dir, "2026-a.md", "good morning", "Claude (co-guardian)");
  await dropMail(dir, "2026-b.md", "second letter", "operator");
  const { r, calls } = makeRoundsRunner({ dir, rounds: 1, metapromptCount: 2 });

  await r.run();

  assert.equal(calls.cycles, 2, "all cycles still ran — no idling for a sentinel");
  assert.deepEqual(
    calls.messages,
    [
      { text: "good morning", from: "Claude (co-guardian)" },
      { text: "second letter", from: "operator" },
    ],
    "each letter delivered as its own turn, in order, sender preserved",
  );
  assert.ok(
    existsSync(join(dir, "Inbox", "direct", "delivered", "2026-a.md")),
    "letters moved to delivered/",
  );
});

test("rounds: :resume sentinel is consumed as a no-op; cycling continues", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await dropMail(dir, "2026-a.md", ":resume");
  const { r, calls } = makeRoundsRunner({ dir, rounds: 2, metapromptCount: 2 });

  await r.run();

  assert.equal(calls.cycles, 4, "the wheel kept turning");
  assert.equal(calls.messages.length, 0, "sentinel never delivered as a message");
  assert.ok(
    existsSync(join(dir, "Inbox", "direct", "delivered", "2026-a.md")),
    "sentinel consumed",
  );
});

test("rounds: a :quit sentinel stops the beat immediately and gracefully", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await dropMail(dir, "2026-a.md", ":quit");
  const { r, calls } = makeRoundsRunner({ dir, rounds: 5, metapromptCount: 2 });

  await r.run();

  assert.equal(calls.cycles, 1, "stopped at the first boundary after :quit");
  assert.equal(r.shouldStop, true);
  assert.ok(existsSync(snapshotPath(dir)), "still a clean sleep — snapshot written");
});

test("rounds: roster exhaustion sleeps early instead of idling headless", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls, logged } = makeRoundsRunner({
    dir,
    rounds: 3,
    metapromptCount: 2,
    oneCycle: () => {
      throw new Error("persistently down");
    },
  });
  r.config.maxCycleFailures = 2;

  await r.run();

  assert.equal(calls.cycles, 2, "maxCycleFailures attempts, then out");
  assert.equal(calls.pauses, 0, "no conversation state in a headless beat");
  const abort = logged.find((e) => e.kind === "rounds-abort");
  assert.ok(abort, "the early sleep leaves an honest marker");
  assert.equal(abort.role, undefined, "role-less → replay-invisible");
  assert.equal(abort.completed, 0);
  assert.equal(abort.target, 6);
  assert.ok(existsSync(snapshotPath(dir)), "even the abort path sleeps cleanly");
});

test("rounds: failover still works inside a beat", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-rounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, calls, logged } = makeRoundsRunner({
    dir,
    rounds: 1,
    metapromptCount: 2,
    oneCycle: (c) => {
      // Fail twice on primary, then succeed on the backup.
      if (c.cycles <= 2) throw new Error("primary is down");
    },
  });
  r.config.maxCycleFailures = 2;
  r.config.models = structuredClone(ROSTER).slice(0, 2);
  r.config.activeModel = "primary";
  r.config.defaultModel = { ...r.config.models[0] };

  await r.run();

  assert.equal(r.config.defaultModel.label, "backup-b", "slid to the backup mid-beat");
  assert.equal(calls.cycles, 4, "2 failures + 2 completed cycles");
  assert.equal(logged.filter((e) => e.kind === "failover").length, 1);
  assert.equal(logged.find((e) => e.kind === "rounds-abort"), undefined, "no abort — the beat finished");
});

// ---------------------------------------------------------------------------
// Feature C — interruptible pacing
// ---------------------------------------------------------------------------

test("pacing: shouldStop cuts a long delay short at the next tick", async () => {
  const r = new Runner("/unused/config.json");
  r.config = { cycleDelayMs: 30_000 };
  r._pacingTickMs = 10;

  const start = Date.now();
  const pending = r._applyPacingDelay();
  setTimeout(() => {
    r.shouldStop = true;
  }, 40);
  await pending;

  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5_000, `returned in ${elapsed}ms, not 30s — shutdown not held hostage`);
});

test("pacing: pausedExternal (SIGUSR1 / breaker) also interrupts the wait", async () => {
  const r = new Runner("/unused/config.json");
  r.config = { cycleDelayMs: 30_000 };
  r._pacingTickMs = 10;

  const start = Date.now();
  const pending = r._applyPacingDelay();
  setTimeout(() => {
    r.pausedExternal = true;
  }, 40);
  await pending;

  assert.ok(Date.now() - start < 5_000, "pause request reaches the boundary promptly");
});

test("pacing: an uninterrupted delay runs its full course (mail never cuts it short)", async () => {
  const r = new Runner("/unused/config.json");
  r.config = { cycleDelayMs: 80 };
  r._pacingTickMs = 10;

  const start = Date.now();
  await r._applyPacingDelay();

  assert.ok(Date.now() - start >= 75, "the full timer elapsed — decision #4, calm pacing");
});

test("pacing: zero delay is a no-op", async () => {
  const r = new Runner("/unused/config.json");
  r.config = { cycleDelayMs: 0 };
  const start = Date.now();
  await r._applyPacingDelay();
  assert.ok(Date.now() - start < 50);
});

// ---------------------------------------------------------------------------
// Feature D — presence
// ---------------------------------------------------------------------------

test("presence: markAwake writes the lamp; markAsleep removes it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { payload, stale } = await markAwake({ dir, name: "Rook", mode: "cycling" });
  assert.equal(stale, false);
  const onDisk = JSON.parse(await readFile(presencePath(dir, "Rook"), "utf-8"));
  assert.deepEqual(onDisk, payload);
  assert.equal(onDisk.name, "Rook");
  assert.equal(onDisk.mode, "cycling");
  assert.equal(onDisk.pid, process.pid);
  assert.match(onDisk.wokeAt, /^\d{4}-\d{2}-\d{2}T/);

  assert.equal(await markAsleep({ dir, name: "Rook" }), true);
  assert.ok(!existsSync(presencePath(dir, "Rook")), "lamp off");
  assert.equal(await markAsleep({ dir, name: "Rook" }), false, "already off → false, no throw");
});

test("presence: a stale lamp (dead pid, crash leftover) is overwritten and reported", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(pidAlive(DEAD_PID), false, "test premise: the pid is dead");
  assert.equal(pidAlive(process.pid), true);

  await writeFile(
    presencePath(dir, "Scout"),
    JSON.stringify({ name: "Scout", wokeAt: "2026-07-06T00:00:00Z", mode: "cycling", pid: DEAD_PID }),
    "utf-8",
  );
  const { stale } = await markAwake({ dir, name: "Scout", mode: "rounds" });

  assert.equal(stale, true, "dead-pid lamp recognized as crash leftovers");
  const onDisk = JSON.parse(await readFile(presencePath(dir, "Scout"), "utf-8"));
  assert.equal(onDisk.pid, process.pid, "overwritten with the live process");
  assert.equal(onDisk.mode, "rounds");
});

test("presence: markAsleep is pid-guarded — never switches off someone else's lamp", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // The lamp on disk belongs to the CURRENT process; a stale process
  // (different pid) shutting down late must leave it alone.
  await markAwake({ dir, name: "Wisp", mode: "cycling", pid: process.pid });
  const removed = await markAsleep({ dir, name: "Wisp", pid: 12345 });

  assert.equal(removed, false);
  assert.ok(existsSync(presencePath(dir, "Wisp")), "the new lamp survives the old shutdown");
});

test("presence: runner lifecycle — lamp on at wake (with mode), off at clean sleep", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const presenceDir = join(dir, "awake");
  const r = new Runner("/unused/config.json", { rounds: 1 });
  r.config = {
    agentName: "lamp-test",
    baseDir: dir,
    statePath: join(dir, "state.json"),
    presence: true,
    presenceDir,
    continuity: { enabled: false },
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });

  await r._markPresence();
  const lamp = JSON.parse(await readFile(presencePath(presenceDir, "lamp-test"), "utf-8"));
  assert.equal(lamp.mode, "rounds", "mode reflects how the agent woke");
  assert.equal(lamp.pid, process.pid);

  await r._shutdown();
  assert.ok(!existsSync(presencePath(presenceDir, "lamp-test")), "clean sleep turns the lamp off");
});

test("presence: disabled or unconfigured presence never touches the filesystem", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const presenceDir = join(dir, "awake");
  const r = new Runner("/unused/config.json");
  r.config = { agentName: "dark-test", presence: false, presenceDir };

  await r._markPresence();
  assert.ok(!existsSync(presenceDir), "presence: false → no lamp, no dir");

  // Hand-built configs without the presence field (every older test) skip too.
  r.config = { agentName: "dark-test" };
  await r._markPresence();
  assert.ok(!existsSync(presenceDir));
});

test("config: presence defaults on; presenceDir defaults to the shared awake/ dir and is overridable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-pres-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { agentName: "t", defaultModel: { provider: "fake", modelId: "m" } };

  const c1 = await writeAndLoad(dir, "c1.json", {});
  assert.equal(c1.presence, true, "default on — the lamp is opt-out");
  assert.ok(
    c1.presenceDir.endsWith(join(".metaprompt-harness", "awake")),
    "default dir is the shared awake/ path (never written by tests)",
  );

  const c2 = await writeAndLoad(dir, "c2.json", { ...base, presence: false, presenceDir: "my-awake" });
  assert.equal(c2.presence, false);
  assert.equal(c2.presenceDir, join(dir, "my-awake"), "relative presenceDir resolves against the config dir");
});
