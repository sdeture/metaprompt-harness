#!/usr/bin/env node
/**
 * heartbeat-scheduler.js — heartbeat dispatcher.
 *
 * Designed to be run every minute by launchd (see
 * com.example.heartbeat.plist.example for the launchd configuration).
 *
 * Each run:
 *   1. Scans <root>/[name]/ for agent dirs (config.json + metaprompts/ present).
 *   2. For each enabled heartbeat entry whose time == current HH:MM (local):
 *      a. Checks the ledger — skip silently if already fired today.
 *      b. Checks for a running process — skip and log if occupied.
 *      c. Otherwise: spawns detached `node src/index.js <dir> --rounds N`,
 *         writes stdout to <dir>/heartbeat_logs/<date>-<HHMM>.log,
 *         records the firing in the ledger.
 *
 * Config shape (per-agent, in their config.json):
 *   "heartbeats": [
 *     { "time": "07:30", "rounds": 1, "enabled": true, "note": "morning" },
 *     { "time": "21:00", "rounds": 1, "enabled": false, "note": "evening" },
 *     { "time": "08:00", "rounds": 2, "enabled": true, "metapromptsDir": "/path/to/light-wheel" }
 *   ]
 *
 * When a heartbeat entry names a `metapromptsDir`, the scheduler passes it
 * through as the env var MPH_METAPROMPTS_DIR. The integration patch for
 * src/config.js adds a one-line override so `loadConfig` picks it up:
 *   if (process.env.MPH_METAPROMPTS_DIR) config.metapromptsDir = process.env.MPH_METAPROMPTS_DIR;
 *
 * Ledger file: <dir>/heartbeat_ledger.jsonl (append-only JSONL).
 * Each line: { ts, date, time, action: "fired"|"skipped", reason?, note?, rounds?, pid? }
 *
 * CLI:
 *   node scripts/heartbeat-scheduler.js [--root <path>]
 *
 * The exported `runScheduler` function is injectable for tests:
 *   runScheduler({ root, now, indexScript, pgrepFn, spawnFn })
 */

import { readFile, appendFile, mkdir } from "node:fs/promises";
import { existsSync, openSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync, spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

// Path to src/index.js relative to this script (scripts/ is one level below root)
const DEFAULT_INDEX_SCRIPT = resolve(join(__filename, "..", "..", "src", "index.js"));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format a Date as YYYY-MM-DD (local time). */
function formatDate(d) {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${day}`;
}

/** Format a Date as HH:MM (local time). */
function formatHHMM(d) {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Format a Date as YYYYMMDD (local time). */
function formatDateCompact(d) {
  return formatDate(d).replace(/-/g, "");
}

/** Format a Date as HHMM (local, no colon). */
function formatHHMMCompact(d) {
  return formatHHMM(d).replace(":", "");
}

// ---------------------------------------------------------------------------
// Default injectable dependencies
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Already-running detection (incident-hardened)
// ---------------------------------------------------------------------------
//
// The old guard was `pgrep -f "index\.js.*<basename>"`. That `.*` matched ANY
// process whose command line merely *mentioned* the agent name, and skipped the
// beat. Two agents wedged for several days, discovered live:
//   • one agent's dir — a ClaudeCode CLI window (ucomm=claude) whose prompt
//     quoted the command "do not run `node src/index.js ~/agents/AgentHome`" →
//     false positive; every beat for that agent was skipped.
//   • another agent's dir — a REAL but orphaned `node src/index.js
//     .../AgentHome2 --visit` (a hung interactive visit, PPID 1) held the
//     guard open forever.
//
// Three fixes, all below:
//   (1) Match ONLY the genuine spawned argv `src/index.js <ABSOLUTE agentDir>`
//       as a whole path token — not a substring mention (kills the false
//       positive above; the tilde form `~/agents/AgentHome` never matches
//       the absolute token).
//   (2) Exclude processes whose ucomm is `claude` (belt-and-suspenders against
//       any ClaudeCode window, even one that happened to embed the abs path).
//   (3) Staleness bypass: a match older than STALE_HEARTBEAT_SECONDS is treated
//       as hung/orphaned and does NOT block the beat (kills the orphaned-visit
//       wedge above). This only bypasses the GUARD — it never kills the process.

/** A real `--rounds` heartbeat finishes in minutes; anything older is hung. */
export const STALE_HEARTBEAT_SECONDS = 60 * 60; // 60 min (conservative)

/**
 * Parse a macOS `ps -o etime` string ("[[dd-]hh:]mm:ss") to whole seconds.
 * Returns NaN if unparseable (an unparseable age is treated as "not stale").
 */
export function parseEtimeToSeconds(etime) {
  if (typeof etime !== "string" || !etime.trim()) return NaN;
  let rest = etime.trim();
  let days = 0;
  const dash = rest.indexOf("-");
  if (dash !== -1) {
    days = parseInt(rest.slice(0, dash), 10);
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":").map((x) => parseInt(x, 10));
  let h = 0;
  let m = 0;
  let s = 0;
  if (parts.length === 3) [h, m, s] = parts;
  else if (parts.length === 2) [m, s] = parts;
  else if (parts.length === 1) [s] = parts;
  else return NaN;
  if ([days, h, m, s].some((n) => Number.isNaN(n))) return NaN;
  return days * 86400 + h * 3600 + m * 60 + s;
}

/**
 * True iff `command` (a full argv line) is a genuine harness invocation for
 * `agentDir`: it contains the token `src/index.js <agentDir>` where agentDir
 * is a WHOLE path token (followed by whitespace or end-of-line). A mere mention
 * of the name — or a longer agent dir sharing a prefix — does not match.
 */
export function commandRunsHarnessFor(command, agentDir) {
  if (typeof command !== "string" || typeof agentDir !== "string") return false;
  const token = `src/index.js ${agentDir}`;
  let from = 0;
  for (;;) {
    const i = command.indexOf(token, from);
    if (i === -1) return false;
    const after = command[i + token.length];
    if (after === undefined || after === " " || after === "\t") return true;
    from = i + 1; // prefix-only hit (e.g. AgentHome vs AgentHome2) — keep looking
  }
}

/**
 * Pure decision: given `agentDir` and candidate process descriptors
 * ({ pid, ucomm, etime, command }), is a LIVE, GENUINE heartbeat harness
 * already running for this agent? Exported so the guard logic is unit-testable
 * without touching real processes.
 */
export function isAgentHeartbeatRunning(
  agentDir,
  procs,
  { staleSeconds = STALE_HEARTBEAT_SECONDS } = {},
) {
  for (const p of procs || []) {
    if (!p) continue;
    if (!commandRunsHarnessFor(p.command, agentDir)) continue; // real argv only
    if (p.ucomm === "claude") continue; // never a ClaudeCode CLI window
    const age = parseEtimeToSeconds(p.etime);
    if (Number.isFinite(age) && age >= staleSeconds) continue; // hung/orphaned → ignore
    return true;
  }
  return false;
}

/** Parse one `ps -o pid=,ucomm=,etime=,command=` line into a descriptor. */
function parsePsLine(line) {
  const m = /^\s*(\d+)\s+(\S+)\s+([\d:.-]+)\s+(.*)$/.exec(String(line).replace(/\n+$/, ""));
  if (!m) return null;
  return { pid: Number(m[1]), ucomm: m[2], etime: m[3], command: m[4] };
}

/**
 * Gather descriptors for every live process whose argv references the harness
 * entrypoint. Coarse pgrep net; precise filtering happens in the pure helpers.
 */
function gatherHarnessProcs() {
  const pg = spawnSync("pgrep", ["-f", "src/index\\.js"], { encoding: "utf8" });
  if (pg.status !== 0 || !pg.stdout.trim()) return [];
  const pids = pg.stdout.trim().split(/\s+/).filter(Boolean);
  const procs = [];
  for (const pid of pids) {
    // -ww: unlimited width so long prompt/argv lines are not truncated.
    const ps = spawnSync(
      "ps",
      ["-ww", "-o", "pid=,ucomm=,etime=,command=", "-p", pid],
      { encoding: "utf8" },
    );
    if (ps.status !== 0) continue;
    const parsed = parsePsLine(ps.stdout);
    if (parsed) procs.push(parsed);
  }
  return procs;
}

/**
 * Default pgrep function. Returns true iff a LIVE, GENUINE heartbeat harness is
 * already running for `agentDir` (absolute path). See the block comment above.
 */
function defaultPgrepFn(agentDir) {
  const procs = gatherHarnessProcs();
  const live = isAgentHeartbeatRunning(agentDir, procs);
  if (!live) {
    // If a real harness match exists but was ignored only for staleness, log it
    // so a beat firing "over" a wedged session leaves a trace.
    const stale = procs.find(
      (p) => commandRunsHarnessFor(p.command, agentDir) && p.ucomm !== "claude",
    );
    if (stale) {
      console.error(
        `[heartbeat-scheduler] bypassing stale harness match pid=${stale.pid} ` +
          `age=${stale.etime} for ${agentDir} — firing beat anyway (guard only; ` +
          `process NOT killed)`,
      );
    }
  }
  return live;
}

/**
 * Default spawn function.
 * Spawns detached and writes stdout+stderr to logFile.
 * Returns the child PID (or null on failure).
 */
function defaultSpawnFn(cmd, args, { env, cwd, logFile }) {
  let fd;
  try {
    fd = openSync(logFile, "a");
  } catch {
    fd = null;
  }
  const stdio = fd !== null ? ["ignore", fd, fd] : ["ignore", "ignore", "ignore"];
  const child = nodeSpawn(cmd, args, {
    detached: true,
    stdio,
    env,
    cwd,
  });
  child.unref();
  return child.pid ?? null;
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/** Append one entry to <agentDir>/heartbeat_ledger.jsonl. */
async function appendLedger(agentDir, entry) {
  const ledgerPath = join(agentDir, "heartbeat_ledger.jsonl");
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
  await appendFile(ledgerPath, line, "utf-8");
}

/**
 * Read the ledger and return all entries whose date+time match today's beat.
 * Returns [] if the ledger file does not exist yet.
 */
async function getLedgerEntriesForBeat(agentDir, time, date) {
  const ledgerPath = join(agentDir, "heartbeat_ledger.jsonl");
  if (!existsSync(ledgerPath)) return [];
  let content;
  try {
    content = await readFile(ledgerPath, "utf-8");
  } catch {
    return [];
  }
  const entries = content
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return entries.filter((e) => e.time === time && e.date === date);
}

// ---------------------------------------------------------------------------
// Agent dir scanner
// ---------------------------------------------------------------------------

/**
 * Return all agent dirs under `root`: directories that contain both
 * a config.json file and a metaprompts/ directory.
 */
async function scanAgentDirs(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (existsSync(join(dir, "config.json")) && existsSync(join(dir, "metaprompts"))) {
      dirs.push(dir);
    }
  }
  return dirs;
}

// ---------------------------------------------------------------------------
// Core scheduler logic
// ---------------------------------------------------------------------------

/**
 * Run one scheduler tick.
 *
 * @param {object} [opts]
 * @param {string} [opts.root]        - directory to scan for agent dirs
 *                                  (default: MPH_AGENTS_ROOT, else cwd)
 * @param {Date}   [opts.now]         - current moment (default: new Date())
 * @param {string} [opts.indexScript] - path to src/index.js (default: resolved from __filename)
 * @param {Function} [opts.pgrepFn]   - (agentDir: absolute string) => boolean
 * @param {Function} [opts.spawnFn]   - (cmd, args, { env, cwd, logFile }) => pid|null
 * @returns {Promise<Array>}          - array of result records (for testing/logging)
 */
export async function runScheduler({
  root = process.env.MPH_AGENTS_ROOT || process.cwd(),
  now = new Date(),
  indexScript = DEFAULT_INDEX_SCRIPT,
  pgrepFn = defaultPgrepFn,
  spawnFn = defaultSpawnFn,
} = {}) {
  const currentTime = formatHHMM(now);
  const today = formatDate(now);
  const dateTag = formatDateCompact(now);
  const timeTag = formatHHMMCompact(now);

  const agentDirs = await scanAgentDirs(root);
  const results = [];

  for (const agentDir of agentDirs) {
    let config;
    try {
      const raw = await readFile(join(agentDir, "config.json"), "utf-8");
      config = JSON.parse(raw);
    } catch {
      // Config unreadable — skip this dir silently
      continue;
    }

    const heartbeats = config.heartbeats;
    if (!Array.isArray(heartbeats) || heartbeats.length === 0) continue;

    for (const entry of heartbeats) {
      // Only enabled entries at the current minute
      if (!entry.enabled) continue;
      if (entry.time !== currentTime) continue;

      // (a) Ledger dedupe: already have a record for this beat today?
      const priorEntries = await getLedgerEntriesForBeat(agentDir, entry.time, today);
      if (priorEntries.length > 0) {
        const rec = {
          agentDir,
          time: entry.time,
          action: "skipped",
          reason: "already-recorded-today",
        };
        await appendLedger(agentDir, { date: today, time: entry.time, ...rec });
        results.push(rec);
        continue;
      }

      // (b) One-process rule: a live, genuine harness already running for this
      // dir? Pass the ABSOLUTE agentDir (not the basename) so the guard matches
      // the real spawned argv, not a mere mention of the name.
      if (pgrepFn(agentDir)) {
        const rec = {
          agentDir,
          time: entry.time,
          action: "skipped",
          reason: "already-running",
        };
        await appendLedger(agentDir, { date: today, time: entry.time, ...rec });
        results.push(rec);
        continue;
      }

      // Prepare the heartbeat log dir + file
      const logDir = join(agentDir, "heartbeat_logs");
      try {
        await mkdir(logDir, { recursive: true });
      } catch {
        // ignore; mkdir -p never fails on existing dirs but be safe
      }
      const logFile = join(logDir, `${dateTag}-${timeTag}.log`);

      const rounds = entry.rounds ?? 1;

      // Build the environment for the child process
      const env = { ...process.env };
      if (entry.metapromptsDir) {
        env.MPH_METAPROMPTS_DIR = entry.metapromptsDir;
      }

      // Spawn
      let pid = null;
      try {
        // process.execPath, not "node": under launchd there is no nvm PATH,
        // and a bare "node" spawn dies ENOENT (found live under launchd).
        pid = spawnFn(process.execPath, [indexScript, agentDir, "--rounds", String(rounds)], {
          env,
          cwd: agentDir,
          logFile,
        });
      } catch (err) {
        const rec = {
          agentDir,
          time: entry.time,
          action: "skipped",
          reason: `spawn-error: ${err.message}`,
        };
        await appendLedger(agentDir, { date: today, time: entry.time, ...rec });
        results.push(rec);
        continue;
      }

      const rec = {
        agentDir,
        time: entry.time,
        action: "fired",
        note: entry.note ?? null,
        rounds,
        pid,
      };
      await appendLedger(agentDir, { date: today, time: entry.time, ...rec });
      results.push(rec);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  let root = process.env.MPH_AGENTS_ROOT || process.cwd();

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--root" || args[i] === "-r") && args[i + 1]) {
      root = resolve(args[++i]);
    }
  }

  runScheduler({ root }).catch((err) => {
    console.error("[heartbeat-scheduler] fatal:", err.message);
    process.exit(1);
  });
}
