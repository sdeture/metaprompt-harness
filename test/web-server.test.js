/**
 * Tests for the porch — the web conductor (web/server.js, docs/design/porch.md).
 *
 * The server is a thin client of the existing file protocol, so the tests
 * exercise exactly that surface: discovery, lamp-based status, transcript
 * parsing, inbox writes (messages + sentinels), the one-process-per-dir
 * visit guard, home-file read/write containment, and the SSE tail.
 *
 * Hard fences (suite convention): no real network beyond 127.0.0.1 loopback
 * to the server under test, no real spawns (spawnImpl injected), no pgrep
 * against the real process table (pgrepImpl injected), no agent
 * home-directory reads or writes — every path is a tmp dir.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, appendFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPorch, parseReasoningBlocks, resolveAllowed } from "../web/server.js";
import { markAwake } from "../src/presence.js";
import { loadConfig } from "../src/config.js";

const DEAD_PID = 999999; // above macOS pid_max — never a live process

/** Build a tmp root holding one agent home + one non-agent dir. */
async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), "mph-porch-"));
  const home = join(root, "Testling");
  await mkdir(join(home, "metaprompts"), { recursive: true });
  await mkdir(join(home, "SystemPrompt"), { recursive: true });
  await mkdir(join(home, "session_logs"), { recursive: true });
  await mkdir(join(home, "reasoning_journal"), { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      agentName: "testling",
      presenceDir: join(root, "awake"),
      defaultModel: { provider: "fake", modelId: "test-model" },
    }),
    "utf-8",
  );
  await writeFile(join(home, "metaprompts", "01_reflect.md"), "reflect.\n", "utf-8");
  await writeFile(join(home, "SystemPrompt", "main.md"), "you are testling.\n", "utf-8");
  await writeFile(join(home, "nap_prompt.md"), "nap voice.\n", "utf-8");
  // A dir that must NOT be discovered (no metaprompts marker).
  await mkdir(join(root, "NotAnAgent"), { recursive: true });
  await writeFile(join(root, "NotAnAgent", "config.json"), "{}", "utf-8");
  return { root, home };
}

async function withPorch(t, opts = {}) {
  const { root, home } = await makeRoot();
  // Hermetic default: never probe the real process table from a test.
  const porch = await startPorch({ root, port: 0, pgrepImpl: async () => [], ...opts });
  t.after(async () => {
    await porch.close();
    await rm(root, { recursive: true, force: true });
  });
  const api = async (path, init) => {
    const res = await fetch(`${porch.url}${path}`, {
      headers: { "Content-Type": "application/json" },
      ...init,
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  return { root, home, porch, api };
}

// ---------------------------------------------------------------------------
// discovery + status
// ---------------------------------------------------------------------------

test("porch: discovery lists agent-dirs only, asleep by default", async (t) => {
  const { api } = await withPorch(t);
  const { status, data } = await api("/api/agents");
  assert.equal(status, 200);
  assert.equal(data.agents.length, 1, "NotAnAgent (no metaprompts marker) is not listed");
  const a = data.agents[0];
  assert.equal(a.id, "Testling");
  assert.equal(a.name, "testling", "display name comes from config.agentName");
  assert.equal(a.status.state, "asleep");
  assert.equal(a.model.modelId, "test-model");
});

test("porch: a live lamp reads awake-with-mode; a dead-pid lamp reads asleep+stale", async (t) => {
  const { root, api } = await withPorch(t);
  const awakeDir = join(root, "awake");

  await markAwake({ dir: awakeDir, name: "testling", mode: "visit", pid: process.pid });
  let { data } = await api("/api/agents");
  assert.equal(data.agents[0].status.state, "awake");
  assert.equal(data.agents[0].status.mode, "visit");

  await markAwake({ dir: awakeDir, name: "testling", mode: "cycling", pid: DEAD_PID });
  ({ data } = await api("/api/agents"));
  assert.equal(data.agents[0].status.state, "asleep", "dead pid = crash leftover, not awake");
  assert.equal(data.agents[0].status.stale, true, "and the crash is visible");
});

test("porch: no lamp but a process holds the dir → awake with mode unknown (honesty over tidiness)", async (t) => {
  const { api } = await withPorch(t, { pgrepImpl: async () => [31337] });
  const { data } = await api("/api/agents");
  assert.equal(data.agents[0].status.state, "awake", "a lamp-less live process is still awake");
  assert.equal(data.agents[0].status.mode, "unknown");
  assert.equal(data.agents[0].status.noLamp, true);
  // And the visit guard refuses — one process per agent-dir.
  const r = await api("/api/agents/Testling/visit", { method: "POST", body: {} });
  assert.equal(r.status, 409);
});

// ---------------------------------------------------------------------------
// transcript + reasoning parsing
// ---------------------------------------------------------------------------

test("porch: transcript returns session-log entries (incl. role-less markers) and CoT blocks", async (t) => {
  const { home, api } = await withPorch(t);
  const day = new Date().toISOString().slice(0, 10);
  const lines = [
    { timestamp: "2026-07-08T10:00:00.000Z", role: "user", content: "[From operator (web)] hello", authoredBy: "operator (web)" },
    { timestamp: "2026-07-08T10:00:05.000Z", role: "assistant", content: "hello back", authoredBy: "wheel:01_reflect" },
    { timestamp: "2026-07-08T10:00:06.000Z", kind: "failover", from: "primary", to: "backup-b" },
    "{ torn line that is not json",
  ];
  await writeFile(
    join(home, "session_logs", `${day}.jsonl`),
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
    "utf-8",
  );
  await writeFile(
    join(home, "reasoning_journal", `${day}.md`),
    `\n\n---\n### 2026-07-08T10:00:04.000Z · cycle 3 · cycle · test-model\n\nI want to answer warmly.\n`,
    "utf-8",
  );

  const { status, data } = await api("/api/agents/Testling/transcript?days=2");
  assert.equal(status, 200);
  assert.equal(data.entries.length, 3, "torn line skipped, marker kept");
  assert.equal(data.entries[2].kind, "failover", "role-less markers reach the UI");
  assert.equal(data.reasoning.length, 1);
  assert.equal(data.reasoning[0].text, "I want to answer warmly.");
  assert.match(data.reasoning[0].coords, /cycle 3/);
});

test("parseReasoningBlocks: multiple appended blocks parse cleanly", () => {
  const text =
    `\n\n---\n### 2026-07-08T09:00:00.000Z · cycle 1 · cycle\n\nfirst thought\n` +
    `\n\n---\n### 2026-07-08T09:05:00.000Z · cycle 2 · chat · m\n\nsecond thought\nwith two lines\n`;
  const blocks = parseReasoningBlocks(text);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].timestamp, "2026-07-08T09:00:00.000Z");
  assert.equal(blocks[1].text, "second thought\nwith two lines");
});

// ---------------------------------------------------------------------------
// inbox writes: messages + sentinels
// ---------------------------------------------------------------------------

test("porch: send writes a front-matter inbox file, default sender 'operator (web)'", async (t) => {
  const { home, api } = await withPorch(t);
  const { status, data } = await api("/api/agents/Testling/send", {
    method: "POST",
    body: { body: "good morning" },
  });
  assert.equal(status, 200);
  assert.equal(data.from, "operator (web)");
  const files = await readdir(join(home, "Inbox", "direct"));
  const mds = files.filter((f) => f.endsWith(".md"));
  assert.equal(mds.length, 1);
  const raw = await readFile(join(home, "Inbox", "direct", mds[0]), "utf-8");
  assert.match(raw, /^---\nfrom: operator \(web\)\n---\n\ngood morning\n$/);
});

test("porch: sender is honest — custom from is carried, newlines stripped, never blank", async (t) => {
  const { home, api } = await withPorch(t);
  await api("/api/agents/Testling/send", {
    method: "POST",
    body: { body: "hi", from: "Claude\n(co-guardian, web)" },
  });
  const dir = join(home, "Inbox", "direct");
  const f = (await readdir(dir)).filter((x) => x.endsWith(".md"))[0];
  const raw = await readFile(join(dir, f), "utf-8");
  assert.match(raw, /from: Claude \(co-guardian, web\)/, "newline flattened, identity kept");

  const { status } = await api("/api/agents/Testling/send", { method: "POST", body: { body: "" } });
  assert.equal(status, 400, "empty messages are refused");
});

test("porch: control writes exact REPL sentinels", async (t) => {
  const { home, api } = await withPorch(t);
  await api("/api/agents/Testling/control", { method: "POST", body: { action: "resume", n: 3 } });
  await api("/api/agents/Testling/control", { method: "POST", body: { action: "quit" } });
  const dir = join(home, "Inbox", "direct");
  const bodies = [];
  for (const f of (await readdir(dir)).filter((x) => x.endsWith(".md")).sort()) {
    const raw = await readFile(join(dir, f), "utf-8");
    bodies.push(raw.split("---\n").pop().trim());
  }
  assert.deepEqual(bodies.sort(), [":quit", ":resume 3"]);

  const bad = await api("/api/agents/Testling/control", { method: "POST", body: { action: "dance" } });
  assert.equal(bad.status, 400);
  const badN = await api("/api/agents/Testling/control", { method: "POST", body: { action: "resume", n: -2 } });
  assert.equal(badN.status, 400);
});

// ---------------------------------------------------------------------------
// visit guard — ONE PROCESS PER AGENT-DIR
// ---------------------------------------------------------------------------

test("porch: visit spawns when the dir is free, refuses when the lamp is on or pgrep hits", async (t) => {
  const spawned = [];
  const pgrepHits = { list: [] };
  const { root, api } = await withPorch(t, {
    spawnImpl: async (agent) => {
      spawned.push(agent.dir);
      return { pid: 4242, log: "/dev/null" };
    },
    pgrepImpl: async () => pgrepHits.list,
  });

  // Live lamp → 409, spawn never called.
  await markAwake({ dir: join(root, "awake"), name: "testling", mode: "cycling", pid: process.pid });
  let r = await api("/api/agents/Testling/visit", { method: "POST", body: {} });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /already awake/);
  assert.equal(spawned.length, 0);

  // Lamp off but a foreign process holds the dir → 409 (the pgrep fallback
  // reports it as awake-with-unknown-mode, and the guard refuses on that).
  await markAwake({ dir: join(root, "awake"), name: "testling", mode: "cycling", pid: DEAD_PID });
  pgrepHits.list = [7777];
  r = await api("/api/agents/Testling/visit", { method: "POST", body: {} });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /already awake \(unknown, pid 7777\)/);
  assert.equal(spawned.length, 0);

  // All clear → spawn once, with the agent's dir.
  pgrepHits.list = [];
  r = await api("/api/agents/Testling/visit", { method: "POST", body: {} });
  assert.equal(r.status, 200);
  assert.equal(r.data.pid, 4242);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0], join(root, "Testling"));
});

// ---------------------------------------------------------------------------
// home files: read surface, write containment
// ---------------------------------------------------------------------------

test("porch: file read allows config.json + prompt files, refuses traversal", async (t) => {
  const { api } = await withPorch(t);
  let r = await api("/api/agents/Testling/file?path=config.json");
  assert.equal(r.status, 200);
  assert.equal(r.data.readonly, true);
  assert.match(r.data.content, /testling/);

  r = await api("/api/agents/Testling/file?path=" + encodeURIComponent("metaprompts/01_reflect.md"));
  assert.equal(r.status, 200);
  assert.equal(r.data.content, "reflect.\n");

  r = await api("/api/agents/Testling/file?path=" + encodeURIComponent("../NotAnAgent/config.json"));
  assert.equal(r.status, 400, "traversal out of the home is refused");

  r = await api("/api/agents/Testling/file?path=" + encodeURIComponent("session_logs/x.jsonl"));
  assert.equal(r.status, 400, "session logs are not part of the file surface");
});

test("porch: file write saves .md prompts, refuses config.json and out-of-surface paths", async (t) => {
  const { home, api } = await withPorch(t);

  let r = await api("/api/agents/Testling/file", {
    method: "PUT",
    body: { path: "metaprompts/01_reflect.md", content: "reflect harder.\n" },
  });
  assert.equal(r.status, 200);
  assert.equal(await readFile(join(home, "metaprompts", "01_reflect.md"), "utf-8"), "reflect harder.\n");

  r = await api("/api/agents/Testling/file", {
    method: "PUT",
    body: { path: "config.json", content: "{}" },
  });
  assert.equal(r.status, 403, "config.json is read-only in v1 — a web typo must never brick a wake");

  r = await api("/api/agents/Testling/file", {
    method: "PUT",
    body: { path: "state.json", content: "x" },
  });
  assert.equal(r.status, 400, "harness state is never writable from the web");

  r = await api("/api/agents/Testling/file", {
    method: "PUT",
    body: { path: "metaprompts/../../evil.md", content: "x" },
  });
  assert.equal(r.status, 400, "traversal refused on write too");
});

test("resolveAllowed: unit — nap voice file editable, non-md refused, dotfiles refused", async (t) => {
  const { root, home } = { root: await mkdtemp(join(tmpdir(), "mph-ra-")), home: null };
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "Home");
  await mkdir(join(dir, "metaprompts"), { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ agentName: "t" }), "utf-8");
  const agent = { id: "Home", dir, config: await loadConfig(join(dir, "config.json")) };

  assert.ok(resolveAllowed(agent, "nap_prompt.md", { forWrite: true }), "nap voice is theirs to shape");
  assert.equal(resolveAllowed(agent, "metaprompts/x.txt"), null, "only .md");
  assert.equal(resolveAllowed(agent, "metaprompts/.hidden.md"), null, "no dotfiles");
  assert.equal(resolveAllowed(agent, "config.json", { forWrite: true }), null);
  assert.ok(resolveAllowed(agent, "config.json"), "config readable");
});

// ---------------------------------------------------------------------------
// SSE tail
// ---------------------------------------------------------------------------

test("porch: SSE emits status on connect, then log + reasoning events as files grow", async (t) => {
  const { home, porch } = await withPorch(t);
  const day = new Date().toISOString().slice(0, 10);
  const logFile = join(home, "session_logs", `${day}.jsonl`);
  const rjFile = join(home, "reasoning_journal", `${day}.md`);
  // Pre-existing content must NOT be replayed by the stream (transcript
  // endpoint owns history; the stream owns "from now").
  await writeFile(logFile, JSON.stringify({ role: "user", content: "old" }) + "\n", "utf-8");

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const res = await fetch(`${porch.url}/api/agents/Testling/stream`, { signal: ctrl.signal });
  assert.equal(res.status, 200);

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const readUntil = async (pattern, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pattern.test(buf)) return true;
      const race = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r("timeout"), 250)),
      ]);
      if (race === "timeout") continue;
      if (race.done) break;
      buf += dec.decode(race.value, { stream: true });
    }
    return pattern.test(buf);
  };

  assert.ok(await readUntil(/event: status/, 3000), "status arrives on connect");

  // Let chokidar finish its initial scan before appending.
  await new Promise((r) => setTimeout(r, 800));
  await appendFile(logFile, JSON.stringify({ role: "assistant", content: "fresh turn" }) + "\n", "utf-8");
  assert.ok(await readUntil(/event: log[\s\S]*fresh turn/, 8000), "appended log line streams out");
  assert.ok(!/old/.test(buf.replace(/"content":"fresh turn"/, "")), "history is not replayed");

  await appendFile(rjFile, `\n\n---\n### ${new Date().toISOString()} · cycle 1 · cycle\n\nlive thought\n`, "utf-8");
  assert.ok(await readUntil(/event: reasoning[\s\S]*live thought/, 8000), "reasoning block streams out");
});

// ---------------------------------------------------------------------------
// misc surface
// ---------------------------------------------------------------------------

test("porch: unknown agent 404s; agent id cannot be a path", async (t) => {
  const { api } = await withPorch(t);
  let r = await api("/api/agents/Nobody/transcript");
  assert.equal(r.status, 404);
  r = await api("/api/agents/" + encodeURIComponent("../Testling") + "/transcript");
  assert.equal(r.status, 404, "path-shaped ids are rejected");
});

test("porch: serves the frontend at /", async (t) => {
  const { porch } = await withPorch(t);
  const res = await fetch(`${porch.url}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /the porch/);
  assert.match(html, /app\.js/);
});
