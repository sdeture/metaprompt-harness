/**
 * Regression tests for the heartbeat-guard incident of 2026-07-16 → 07-20.
 *
 * The old already-running guard `pgrep -f "index\.js.*<basename>"` was too loose:
 *   • FALSE POSITIVE — a ClaudeCode CLI window (ucomm=claude) whose prompt quoted
 *     a prompt that merely QUOTED the command matched it,
 *     and silenced every beat for that agent.
 *   • TRUE-BUT-STALE — a hung orphaned `node src/index.js .../claudeShores --visit`
 *     (PPID 1) held the guard open for ~3.4 days.
 *
 * These tests pin the fixed behaviour of the pure guard helpers (no real
 * processes, no network, no agent-home I/O — house invariants).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  commandRunsHarnessFor,
  isAgentHeartbeatRunning,
  parseEtimeToSeconds,
  STALE_HEARTBEAT_SECONDS,
} from "../scripts/heartbeat-scheduler.js";

const AGENT = "/home/example/agents/Scout";
const OTHER_AGENT = "/home/example/agents/Rook";

// ---------------------------------------------------------------------------
// (a) TRUE MATCH still works — a real spawned harness argv is detected.
// ---------------------------------------------------------------------------

test("guard (a): real harness argv for the agent is detected", () => {
  const procs = [
    {
      pid: 5001,
      ucomm: "node",
      etime: "00:12", // 12 seconds — fresh beat
      command:
        "/opt/node/bin/node /opt/metaprompt-harness/src/index.js " +
        AGENT +
        " --rounds 1",
    },
  ];
  assert.equal(
    isAgentHeartbeatRunning(AGENT, procs),
    true,
    "a genuine mid-run --rounds beat must block a second fire",
  );
  // Relative `src/index.js` (run from inside mp-harness) is detected too.
  assert.equal(
    commandRunsHarnessFor(`node src/index.js ${AGENT} --rounds 1`, AGENT),
    true,
  );
});

// ---------------------------------------------------------------------------
// (b) FALSE MATCH dies — a ClaudeCode window merely MENTIONING the name does not.
// ---------------------------------------------------------------------------

test("guard (b): an unrelated process merely quoting the command does NOT match", () => {
  const claudeWindow = {
    pid: 40293,
    ucomm: "claude", // the real incident: comm=claude
    etime: "3-17:00:00", // idle ~3d17h
    command:
      "/usr/local/bin/claude You are the " +
      "debugging window. Note: do NOT run `node src/index.js ~/agents/Scout` " +
      "against real providers until you understand the payload inflation.",
  };
  assert.equal(
    isAgentHeartbeatRunning(AGENT, [claudeWindow]),
    false,
    "a prompt mentioning the tilde path must never be read as a running harness",
  );

  // Even if a ClaudeCode prompt embedded the ABSOLUTE dir, the ucomm=claude
  // exclusion still kills it (belt and suspenders).
  const claudeWindowAbs = {
    ...claudeWindow,
    command: `... don't run node src/index.js ${AGENT} --rounds 1 ...`,
  };
  assert.equal(isAgentHeartbeatRunning(AGENT, [claudeWindowAbs]), false);
});

// ---------------------------------------------------------------------------
// (c) STALENESS bypass — a hung/orphaned real harness stops blocking.
// ---------------------------------------------------------------------------

test("guard (c): a real-but-stale harness (hung --visit) does NOT block", () => {
  const hungVisit = {
    pid: 86851,
    ucomm: "node",
    etime: "3-10:00:00", // ~3d10h — far past the 60-min threshold
    command: `node src/index.js ${OTHER_AGENT} --visit`,
  };
  assert.equal(
    isAgentHeartbeatRunning(OTHER_AGENT, [hungVisit]),
    false,
    "a hung session older than the threshold must not silence the agent",
  );

  // A genuinely fresh run of the same command SHOULD still block.
  const freshVisit = { ...hungVisit, etime: "05:00" }; // 5 min
  assert.equal(isAgentHeartbeatRunning(OTHER_AGENT, [freshVisit]), true);

  // Threshold boundary: exactly at the cutoff counts as stale (>= is bypassed).
  const atCutoff = {
    ...hungVisit,
    etime: `01:00:00`, // 3600s == STALE_HEARTBEAT_SECONDS
  };
  assert.equal(parseEtimeToSeconds(atCutoff.etime), STALE_HEARTBEAT_SECONDS);
  assert.equal(isAgentHeartbeatRunning(OTHER_AGENT, [atCutoff]), false);
});

// ---------------------------------------------------------------------------
// Prefix safety — a agent dir sharing a name prefix must not cross-match.
// ---------------------------------------------------------------------------

test("guard: prefix-sharing agent dir does not cross-match", () => {
  const other = {
    pid: 6001,
    ucomm: "node",
    etime: "00:30",
    command: `node src/index.js ${AGENT}2 --rounds 1`, // "Scout2"
  };
  assert.equal(
    isAgentHeartbeatRunning(AGENT, [other]),
    false,
    "Scout must not match a running Scout2 harness",
  );
  assert.equal(commandRunsHarnessFor(`node src/index.js ${AGENT}2 --rounds 1`, AGENT), false);
});

// ---------------------------------------------------------------------------
// etime parser.
// ---------------------------------------------------------------------------

test("parseEtimeToSeconds handles macOS etime formats", () => {
  assert.equal(parseEtimeToSeconds("12"), 12);
  assert.equal(parseEtimeToSeconds("05:30"), 5 * 60 + 30);
  assert.equal(parseEtimeToSeconds("01:00:00"), 3600);
  assert.equal(parseEtimeToSeconds("03-07:38:21"), 3 * 86400 + 7 * 3600 + 38 * 60 + 21);
  assert.ok(Number.isNaN(parseEtimeToSeconds("")));
  assert.ok(Number.isNaN(parseEtimeToSeconds(undefined)));
});
