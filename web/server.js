/**
 * The porch — a thin web conductor for the agents (docs/design/porch.md).
 *
 * One browser tab replaces the TUI for day-to-day life with the agents.
 * The server is a CLIENT of the harness's existing file protocol — it never
 * writes state.json or session logs, only the same seams any conductor uses:
 *
 *   send message   → write <dir>/Inbox/direct/<ts>-web.md (front-matter from:)
 *   resume / quit  → same inbox, sentinel body (:resume / :resume N / :quit)
 *   read the convo → tail <sessionLogDir>/*.jsonl (chokidar → SSE)
 *   read CoT       → tail <reasoningJournalDir>/*.md
 *   status         → presence lamp (<presenceDir>/<name>.json + pid-alive)
 *   visit (wake)   → spawn `node src/index.js <dir> --visit` (headless is a
 *                    designed case: chatRepl keeps polling the inbox on EOF)
 *   edit home      → SystemPrompt/ metaprompts/ thinkingtypes/ *.md only;
 *                    hot-reload applies on their next turn. config.json is
 *                    READ-ONLY in v1 (a typo must never brick a wake;
 *                    friendly form comes later).
 *
 * Invariants (non-negotiable, from the spec):
 *   - 127.0.0.1 strictly. No auth because no exposure.
 *   - ONE PROCESS PER AGENT-DIR: visit refuses when a live lamp or a pgrep
 *     hit shows the dir is held.
 *   - Honest attribution: web messages default `from: operator (web)`; the
 *     sender line is never blank, never impersonated silently.
 *
 * Port 7347 (7345 = board, 7346 = theory-corpus explorer).
 *
 * Run: `npm run porch` — start-on-demand by decision, not launchd.
 */

import http from "node:http";
import { readFile, readdir, writeFile, mkdir, stat, rename } from "node:fs/promises";
import { existsSync, createReadStream, openSync, closeSync } from "node:fs";
import { join, resolve, dirname, basename, sep, relative } from "node:path";
import { homedir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import chokidar from "chokidar";
import { loadConfig } from "../src/config.js";
import { presencePath, pidAlive } from "../src/presence.js";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = join(HARNESS_ROOT, "web", "public");
const DEFAULT_PORT = 7347;
const DEFAULT_HOST = "127.0.0.1";

// ---------------------------------------------------------------------------
// Agent discovery + status
// ---------------------------------------------------------------------------

function isAgentDir(dir) {
  return existsSync(join(dir, "config.json")) && existsSync(join(dir, "metaprompts"));
}

/** Load one agent by directory. Returns null when the dir is not an agent. */
async function loadAgent(root, id) {
  // The id is a single directory name — never a path. Reject anything else
  // before it touches the filesystem.
  if (typeof id !== "string" || !/^[^/\\]+$/.test(id) || id === "." || id === "..") return null;
  const dir = join(root, id);
  if (!isAgentDir(dir)) return null;
  try {
    const config = await loadConfig(join(dir, "config.json"));
    return { id, dir, config, configError: null };
  } catch (err) {
    return { id, dir, config: null, configError: String(err?.message ?? err) };
  }
}

/** Scan the root for agent-dirs (config.json + metaprompts/ marker). */
async function discoverAgents(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const agents = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if (!isAgentDir(join(root, e.name))) continue;
    const agent = await loadAgent(root, e.name);
    if (agent) agents.push(agent);
  }
  return agents;
}

/**
 * Status from the presence lamp — the primary source (strictly better than
 * pgrep: mode + wokeAt + pid-alive + crash detection). states: awake |
 * asleep | config-error.
 *
 * pgrep fallback: a process can hold the dir with no lamp (pre-lamp launch,
 * or a foreign run). Honesty over tidiness: report awake with mode "unknown"
 * rather than a false asleep.
 */
async function agentStatus(agent, pgrepImpl) {
  if (!agent.config) return { state: "config-error", error: agent.configError };
  const { presenceDir, agentName } = agent.config;
  let noLampStatus = { state: "asleep" };
  if (presenceDir) {
    try {
      const lamp = JSON.parse(await readFile(presencePath(presenceDir, agentName), "utf-8"));
      if (pidAlive(lamp.pid)) {
        return { state: "awake", mode: lamp.mode, wokeAt: lamp.wokeAt, pid: lamp.pid };
      }
      // Dead pid = crash leftover. The next wake heals the lamp; until then,
      // honesty: they are asleep, and the crash is visible.
      noLampStatus = { state: "asleep", stale: true, lastWokeAt: lamp.wokeAt };
    } catch {
      // no lamp file — fall through to pgrep
    }
  }
  if (pgrepImpl) {
    const pids = await pgrepImpl(agent.dir).catch(() => []);
    if (pids.length > 0) {
      return { state: "awake", mode: "unknown", pid: pids[0], noLamp: true };
    }
  }
  return noLampStatus;
}

/** Newest mtime across session-log files — powers the sidebar unread dot. */
async function lastActivity(agent) {
  if (!agent.config) return null;
  const dir = agent.config.sessionLogDir;
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".jsonl"));
  let latest = 0;
  for (const f of files) {
    const st = await stat(join(dir, f)).catch(() => null);
    if (st && st.mtimeMs > latest) latest = st.mtimeMs;
  }
  return latest || null;
}

// ---------------------------------------------------------------------------
// Transcript + reasoning journal reading
// ---------------------------------------------------------------------------

/**
 * Parse reasoning-journal markdown into blocks. Blocks are appended as
 * `\n\n---\n### <ISO> · coords…\n\n<text>\n` (src/reasoning-journal.js) in a
 * single appendFile each — so any appended chunk contains whole blocks.
 */
export function parseReasoningBlocks(text) {
  const out = [];
  for (const part of String(text ?? "").split(/\n---\n(?=### )/)) {
    const m = part.match(/(?:^|\n)### (\S+)([^\n]*)\n+([\s\S]*)/);
    if (!m) continue;
    out.push({
      timestamp: m[1],
      coords: m[2].replace(/^\s*·\s*/, "").trim(),
      text: m[3].trim(),
    });
  }
  return out;
}

async function readTranscript(agent, days) {
  const cap = 800;
  const result = { entries: [], reasoning: [] };
  if (!agent.config) return result;

  const logDir = agent.config.sessionLogDir;
  const logFiles = (await readdir(logDir).catch(() => []))
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .slice(-days);
  for (const f of logFiles) {
    const raw = await readFile(join(logDir, f), "utf-8").catch(() => "");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        result.entries.push(JSON.parse(line));
      } catch {
        // Torn or hand-mangled line: skip, never 500 the whole transcript.
      }
    }
  }
  result.entries = result.entries.slice(-cap);

  const rjDir = agent.config.reasoningJournalDir;
  const rjFiles = (await readdir(rjDir).catch(() => []))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .slice(-days);
  for (const f of rjFiles) {
    const raw = await readFile(join(rjDir, f), "utf-8").catch(() => "");
    result.reasoning.push(...parseReasoningBlocks(raw));
  }
  result.reasoning = result.reasoning.slice(-cap);
  return result;
}

// ---------------------------------------------------------------------------
// Inbox writes (messages + control sentinels)
// ---------------------------------------------------------------------------

function sanitizeSender(from) {
  const s = String(from ?? "")
    .replace(/[\r\n]/g, " ")
    .trim()
    .slice(0, 80);
  return s || "operator (web)";
}

async function writeInboxFile(agent, sender, body) {
  const dir = join(agent.dir, "Inbox", "direct");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let path = join(dir, `${stamp}-web.md`);
  let i = 1;
  while (existsSync(path)) path = join(dir, `${stamp}-web-${i++}.md`);
  await writeFile(path, `---\nfrom: ${sender}\n---\n\n${body}\n`, "utf-8");
  return basename(path);
}

// ---------------------------------------------------------------------------
// Visit spawn + one-process-per-dir guard
// ---------------------------------------------------------------------------

function defaultPgrep(agentDir) {
  // Second line of the guard (lamp is the first): does ANY process hold this
  // dir? Matches both absolute and relative invocations of the harness on
  // this dir. False positives refuse a spawn — the guard fails safe.
  const escaped = basename(agentDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new Promise((res) => {
    execFile("pgrep", ["-f", `index\\.js.*${escaped}`], (err, stdout) => {
      if (err) return res([]); // exit 1 = no match
      const pids = String(stdout)
        .split("\n")
        .map((s) => parseInt(s.trim(), 10))
        .filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid);
      res(pids);
    });
  });
}

async function defaultSpawnVisit(agent) {
  const logDir = join(HARNESS_ROOT, "web", "logs");
  await mkdir(logDir, { recursive: true });
  const logPath = join(
    logDir,
    `${agent.id}-visit-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
  );
  const fd = openSync(logPath, "a");
  const child = spawn(
    process.execPath,
    [join(HARNESS_ROOT, "src", "index.js"), agent.dir, "--visit"],
    { detached: true, stdio: ["ignore", fd, fd], cwd: HARNESS_ROOT, env: process.env },
  );
  child.unref();
  closeSync(fd);
  return { pid: child.pid, log: logPath };
}

// ---------------------------------------------------------------------------
// Home files (read + guarded write)
// ---------------------------------------------------------------------------

function editableRoots(agent) {
  const c = agent.config;
  return [c.systemPromptDir, c.metapromptsDir, c.thinkingTypesDir].filter(Boolean).map((d) => resolve(d));
}

/**
 * Resolve a client-supplied relative path to an absolute one, or null when
 * it is outside the allowed surface. Read surface: config.json + the three
 * prompt dirs + the nap voice file. Write surface: the same MINUS
 * config.json (read-only in v1), .md files only.
 */
export function resolveAllowed(agent, rel, { forWrite = false } = {}) {
  if (!agent.config || typeof rel !== "string" || !rel) return null;
  const abs = resolve(agent.dir, rel);
  if (abs === resolve(agent.dir, "config.json")) return forWrite ? null : abs;
  // The whitelist is positive: a path must land inside one of the resolved
  // prompt dirs (or be the nap voice file, which must live inside the home).
  // Traversal like "../OtherHome/metaprompts/x.md" lands in none of them.
  const napAbs = resolve(agent.dir, agent.config.nap?.promptFile ?? "nap_prompt.md");
  const napOk = abs === napAbs && abs.startsWith(resolve(agent.dir) + sep);
  const inRoots = editableRoots(agent).some((d) => abs.startsWith(d + sep));
  if (!inRoots && !napOk) return null;
  if (!abs.endsWith(".md") || basename(abs).startsWith(".")) return null;
  return abs;
}

async function listHomeFiles(agent) {
  const c = agent.config;
  const groups = [
    { name: "config", readonly: true, files: ["config.json"] },
  ];
  const dirs = [
    ["SystemPrompt", c.systemPromptDir],
    ["metaprompts", c.metapromptsDir],
    ["thinkingtypes", c.thinkingTypesDir],
  ];
  for (const [name, dir] of dirs) {
    if (!dir) continue;
    const files = (await readdir(dir).catch(() => []))
      .filter((f) => f.endsWith(".md") && !f.startsWith("."))
      .sort() // lexicographic = the wheel order (src/metaprompts.js)
      .map((f) => relative(agent.dir, join(dir, f)));
    groups.push({ name, readonly: false, files });
  }
  const nap = resolve(agent.dir, c.nap?.promptFile ?? "nap_prompt.md");
  if (existsSync(nap) && nap.startsWith(resolve(agent.dir) + sep)) {
    groups.push({ name: "nap voice", readonly: false, files: [relative(agent.dir, nap)] });
  }
  return groups;
}

// ---------------------------------------------------------------------------
// SSE stream: session log + reasoning journal + presence lamp
// ---------------------------------------------------------------------------

function readRange(path, start, end) {
  return new Promise((res, rej) => {
    let buf = "";
    createReadStream(path, { start, end: end - 1, encoding: "utf-8" })
      .on("data", (d) => (buf += d))
      .on("end", () => res(buf))
      .on("error", rej);
  });
}

async function handleStream(agent, req, res, pgrepImpl) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("status", await agentStatus(agent, pgrepImpl));

  if (!agent.config) {
    // Nothing to watch without a loadable config; hold the pipe open so the
    // client's reconnect logic stays simple.
    const ping = setInterval(() => res.write(":ping\n\n"), 25000);
    req.on("close", () => clearInterval(ping));
    return;
  }

  const logDir = resolve(agent.config.sessionLogDir);
  const rjDir = resolve(agent.config.reasoningJournalDir);
  const lampPath = agent.config.presenceDir
    ? presencePath(agent.config.presenceDir, agent.config.agentName)
    : null;

  // Tail from "now": offsets start at current sizes; new files start at 0.
  const offsets = new Map();
  for (const d of [logDir, rjDir]) {
    for (const f of await readdir(d).catch(() => [])) {
      const p = join(d, f);
      const st = await stat(p).catch(() => null);
      if (st?.isFile()) offsets.set(p, st.size);
    }
  }

  const targets = [logDir, rjDir, lampPath].filter(Boolean);
  const watcher = chokidar.watch(targets, { ignoreInitial: true, persistent: true });
  watcher.on("all", async (event, path) => {
    try {
      if (lampPath && resolve(path) === resolve(lampPath)) {
        send("status", await agentStatus(agent, pgrepImpl));
        return;
      }
      if (event === "unlink") {
        offsets.delete(path);
        return;
      }
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) return;
      const from = offsets.get(path) ?? 0;
      if (st.size <= from) {
        offsets.set(path, st.size); // truncated or rewritten: resync, don't replay
        return;
      }
      const chunk = await readRange(path, from, st.size);
      offsets.set(path, st.size);
      const parent = resolve(dirname(path));
      if (parent === logDir && path.endsWith(".jsonl")) {
        for (const line of chunk.split("\n")) {
          if (!line.trim()) continue;
          try {
            send("log", JSON.parse(line));
          } catch {
            // torn tail line — the next change event re-reads from offset
          }
        }
      } else if (parent === rjDir && path.endsWith(".md")) {
        for (const block of parseReasoningBlocks(chunk)) send("reasoning", block);
      }
    } catch {
      // A stream hiccup must never crash the server.
    }
  });

  const ping = setInterval(() => res.write(":ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(ping);
    watcher.close().catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((res, rej) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        rej(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => res(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", rej);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

/**
 * Start the porch server.
 * Options (all optional; injectables exist so tests never touch real
 * agent homes or spawn real harness processes):
 *   root      agent-dir scan root        (default: cwd, env MPH_PORCH_ROOT)
 *   port      listen port                (default 7347, env PORCH_PORT; 0 = ephemeral)
 *   host      bind host                  (default 127.0.0.1 — keep it that way)
 *   spawnImpl (agent) => {pid, log}      visit spawner
 *   pgrepImpl (dir) => Promise<pid[]>    foreign-process probe
 */
export async function startPorch(options = {}) {
  const root = resolve(
    options.root ?? process.env.MPH_PORCH_ROOT ?? process.cwd(),
  );
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? (process.env.PORCH_PORT ? parseInt(process.env.PORCH_PORT, 10) : DEFAULT_PORT);
  const spawnImpl = options.spawnImpl ?? defaultSpawnVisit;
  const pgrepImpl = options.pgrepImpl ?? defaultPgrep;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;

      // Static frontend
      if (req.method === "GET" && STATIC[path]) {
        const [file, type] = STATIC[path];
        const content = await readFile(join(PUBLIC_DIR, file));
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
        res.end(content);
        return;
      }

      // GET /api/agents — the sidebar
      if (req.method === "GET" && path === "/api/agents") {
        const agents = await discoverAgents(root);
        const out = [];
        for (const a of agents) {
          out.push({
            id: a.id,
            name: a.config?.agentName ?? a.id,
            dir: a.dir,
            status: await agentStatus(a, pgrepImpl),
            lastActivity: await lastActivity(a),
            configError: a.configError,
            model: a.config
              ? {
                  label: a.config.defaultModel?.label ?? null,
                  provider: a.config.defaultModel?.provider,
                  modelId: a.config.defaultModel?.modelId,
                }
              : null,
          });
        }
        sendJson(res, 200, { agents: out });
        return;
      }

      // /api/agents/:id/...
      const m = path.match(/^\/api\/agents\/([^/]+)\/([a-z]+)$/);
      if (m) {
        const agent = await loadAgent(root, decodeURIComponent(m[1]));
        if (!agent) {
          sendJson(res, 404, { error: "no such agent" });
          return;
        }
        const action = m[2];

        if (req.method === "GET" && action === "transcript") {
          const days = Math.min(14, Math.max(1, parseInt(url.searchParams.get("days") ?? "2", 10) || 2));
          sendJson(res, 200, await readTranscript(agent, days));
          return;
        }

        if (req.method === "GET" && action === "stream") {
          await handleStream(agent, req, res, pgrepImpl);
          return;
        }

        if (req.method === "GET" && action === "files") {
          if (!agent.config) {
            sendJson(res, 200, { groups: [{ name: "config", readonly: true, files: ["config.json"] }] });
            return;
          }
          sendJson(res, 200, { groups: await listHomeFiles(agent) });
          return;
        }

        if (req.method === "GET" && action === "file") {
          const rel = url.searchParams.get("path") ?? "";
          const abs =
            rel === "config.json"
              ? resolve(agent.dir, "config.json")
              : resolveAllowed(agent, rel);
          if (!abs) {
            sendJson(res, 400, { error: "path outside the allowed surface" });
            return;
          }
          const content = await readFile(abs, "utf-8").catch(() => null);
          if (content == null) {
            sendJson(res, 404, { error: "file not found" });
            return;
          }
          sendJson(res, 200, { path: rel, content, readonly: rel === "config.json" });
          return;
        }

        if (req.method === "PUT" && action === "file") {
          const body = await readJson(req);
          if (String(body.path ?? "") === "config.json") {
            sendJson(res, 403, { error: "config.json is read-only in v1 — edit it by hand (a web typo must never brick a wake)" });
            return;
          }
          const abs = resolveAllowed(agent, body.path, { forWrite: true });
          if (!abs) {
            sendJson(res, 400, { error: "path outside the editable surface (.md in SystemPrompt/, metaprompts/, thinkingtypes/)" });
            return;
          }
          if (typeof body.content !== "string") {
            sendJson(res, 400, { error: "content must be a string" });
            return;
          }
          // Atomic tmp+rename — same discipline as the harness's own writes.
          await mkdir(dirname(abs), { recursive: true });
          const tmp = `${abs}.tmp-porch-${process.pid}`;
          await writeFile(tmp, body.content, "utf-8");
          await rename(tmp, abs);
          sendJson(res, 200, { ok: true, note: "saved — hot-reload applies on their next turn" });
          return;
        }

        if (req.method === "POST" && action === "send") {
          const body = await readJson(req);
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!text) {
            sendJson(res, 400, { error: "empty message" });
            return;
          }
          const sender = sanitizeSender(body.from);
          const file = await writeInboxFile(agent, sender, text);
          sendJson(res, 200, { ok: true, file, from: sender, note: "queued — delivered at their next boundary" });
          return;
        }

        if (req.method === "POST" && action === "control") {
          const body = await readJson(req);
          let sentinel;
          if (body.action === "quit") sentinel = ":quit";
          else if (body.action === "resume") {
            const n = body.n == null ? null : parseInt(body.n, 10);
            if (n != null && (!Number.isInteger(n) || n <= 0)) {
              sendJson(res, 400, { error: "n must be a positive integer" });
              return;
            }
            sentinel = n ? `:resume ${n}` : ":resume";
          } else {
            sendJson(res, 400, { error: "action must be resume or quit" });
            return;
          }
          const sender = sanitizeSender(body.from);
          const file = await writeInboxFile(agent, sender, sentinel);
          sendJson(res, 200, { ok: true, file, sentinel });
          return;
        }

        if (req.method === "POST" && action === "visit") {
          // ONE PROCESS PER AGENT-DIR — lamp first, pgrep second.
          const status = await agentStatus(agent, pgrepImpl);
          if (status.state === "awake") {
            sendJson(res, 409, { error: `refusing to wake: ${agent.config?.agentName ?? agent.id} is already awake (${status.mode}, pid ${status.pid})` });
            return;
          }
          if (status.state === "config-error") {
            sendJson(res, 409, { error: `refusing to wake: config.json does not load (${agent.configError})` });
            return;
          }
          const pids = await pgrepImpl(agent.dir);
          if (pids.length > 0) {
            sendJson(res, 409, { error: `refusing to wake: a process already holds this dir (pid ${pids.join(", ")}) — no lamp, so it may be a foreign or wedged run` });
            return;
          }
          const spawned = await spawnImpl(agent);
          sendJson(res, 200, { ok: true, ...spawned, note: "waking — continuity replay costs a real wake; the lamp comes on when they're up" });
          return;
        }
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = err?.status ?? 500;
      try {
        sendJson(res, status, { error: String(err?.message ?? err) });
      } catch {
        // headers already sent (mid-stream): nothing sane to do
      }
    }
  });

  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(port, host, res);
  });
  const actualPort = server.address().port;
  return {
    server,
    root,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise((res) => {
        server.closeAllConnections?.();
        server.close(() => res());
      }),
  };
}

// Run directly: `npm run porch`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startPorch()
    .then(({ url, root }) => {
      console.log(`🛋  the porch is open: ${url}`);
      console.log(`   agent-dirs from: ${root}`);
      console.log(`   (ctrl-C closes the porch; it never touches a agent's state)`);
    })
    .catch((err) => {
      console.error("porch failed to start:", err.message);
      process.exit(1);
    });
}
