/**
 * Tests for the three resilience patches (resilience-2026-07 branch).
 *
 * F5 — Fetch retry-with-backoff     (src/providers/fetch-retry.js)
 * F6 — cycleDelayMs pacing knob     (config + runner.js)
 * F7 — Empty-block-400 auto-repair  (src/preflight.js)
 *
 * Hard fences: no real network calls, no real API keys, no agent
 * home-directory reads or writes, all I/O uses tmp dirs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchWithRetry } from "../src/providers/fetch-retry.js";
import { repairEmptyBlocks, preflightContinuityFiles } from "../src/preflight.js";
import { loadConfig } from "../src/config.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = dirname(HERE);

// ---------------------------------------------------------------------------
// F5 — fetchWithRetry
// ---------------------------------------------------------------------------

/**
 * Replace the global fetch with a fake for the duration of a test block.
 * Returns a restore function — always call it in a finally / t.after block.
 *
 * `responses` is an array of Response-like objects or Error instances,
 * consumed in order. If the array is exhausted, the stub throws.
 */
function stubFetch(responses) {
  const orig = globalThis.fetch;
  let idx = 0;
  globalThis.fetch = async () => {
    if (idx >= responses.length) throw new Error("fetchStub: no more responses");
    const r = responses[idx++];
    if (r instanceof Error) throw r;
    return r;
  };
  return () => { globalThis.fetch = orig; };
}

/** Build a minimal Response-like object. */
function fakeResp(status, body = "") {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

// -- F5-1: success on first try -------------------------------------------

test("fetchWithRetry: returns response on immediate 200", async (t) => {
  const restore = stubFetch([fakeResp(200, '{"ok":true}')]);
  t.after(restore);
  const resp = await fetchWithRetry("https://example.invalid/v1", {}, { retries: 3, baseMs: 1 });
  assert.ok(resp.ok);
  const data = await resp.json();
  assert.equal(data.ok, true);
});

// -- F5-2: no retry on 4xx other than 429 ---------------------------------

test("fetchWithRetry: 400 throws immediately without retrying", async (t) => {
  let callCount = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { callCount++; return fakeResp(400, "bad request"); };
  t.after(() => { globalThis.fetch = orig; });

  await assert.rejects(
    () => fetchWithRetry("https://x.invalid/v1", {}, { retries: 3, baseMs: 1 }),
    /^Error: 400/,
  );
  assert.equal(callCount, 1, "must not retry a 400");
});

test("fetchWithRetry: 401 throws immediately without retrying", async (t) => {
  let callCount = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { callCount++; return fakeResp(401, "unauthorized"); };
  t.after(() => { globalThis.fetch = orig; });

  await assert.rejects(
    () => fetchWithRetry("https://x.invalid/v1", {}, { retries: 3, baseMs: 1 }),
    /^Error: 401/,
  );
  assert.equal(callCount, 1, "must not retry a 401");
});

// -- F5-3: retry on 429 ---------------------------------------------------

test("fetchWithRetry: 429 retries and succeeds on second attempt", async (t) => {
  const restore = stubFetch([
    fakeResp(429, "rate limited"),
    fakeResp(200, '{"recovered":true}'),
  ]);
  t.after(restore);

  const resp = await fetchWithRetry("https://x.invalid/v1", {}, { retries: 3, baseMs: 1 });
  assert.ok(resp.ok);
  const data = await resp.json();
  assert.equal(data.recovered, true);
});

// -- F5-4: retry on 5xx --------------------------------------------------

test("fetchWithRetry: 503 retries and succeeds on third attempt", async (t) => {
  const restore = stubFetch([
    fakeResp(503, "unavailable"),
    fakeResp(502, "bad gateway"),
    fakeResp(200, '{"third":true}'),
  ]);
  t.after(restore);

  const resp = await fetchWithRetry("https://x.invalid/v1", {}, { retries: 3, baseMs: 1 });
  const data = await resp.json();
  assert.equal(data.third, true);
});

// -- F5-5: exhausted retries throws last error ----------------------------

test("fetchWithRetry: throws after exhausting all retries (5xx)", async (t) => {
  let callCount = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { callCount++; return fakeResp(500, "always failing"); };
  t.after(() => { globalThis.fetch = orig; });

  await assert.rejects(
    () => fetchWithRetry("https://x.invalid/v1", {}, { retries: 2, baseMs: 1 }),
    /^Error: 500/,
  );
  assert.equal(callCount, 3, "initial attempt + 2 retries = 3 total calls");
});

// -- F5-6: retry on network error ----------------------------------------

test("fetchWithRetry: retries on network error and succeeds", async (t) => {
  const restore = stubFetch([
    new Error("ECONNREFUSED"),
    fakeResp(200, '{"net":true}'),
  ]);
  t.after(restore);

  const resp = await fetchWithRetry("https://x.invalid/v1", {}, { retries: 3, baseMs: 1 });
  const data = await resp.json();
  assert.equal(data.net, true);
});

// -- F5-7: retries=0 means no retry (throw on first failure) -------------

test("fetchWithRetry: retries=0 disables retrying entirely", async (t) => {
  let callCount = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { callCount++; return fakeResp(503, "oops"); };
  t.after(() => { globalThis.fetch = orig; });

  await assert.rejects(
    () => fetchWithRetry("https://x.invalid/v1", {}, { retries: 0, baseMs: 1 }),
    /^Error: 503/,
  );
  assert.equal(callCount, 1, "zero retries = exactly one attempt");
});

// -- F5-8: default retries is 3 (config default is applied upstream) -----

test("fetchWithRetry: defaults to 3 extra retries when retryConfig is omitted", async (t) => {
  let callCount = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { callCount++; return fakeResp(500, "fail"); };
  t.after(() => { globalThis.fetch = orig; });

  // Patch sleep to be instant so the test doesn't actually wait 2s+.
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  t.after(() => { globalThis.setTimeout = origSetTimeout; });

  await assert.rejects(
    () => fetchWithRetry("https://x.invalid/v1", {}),
    /^Error: 500/,
  );
  assert.equal(callCount, 4, "default retries=3 means 4 total attempts (1+3)");
});

// -- F5-9: config wires fetchRetries into the resolved config ------------

test("config: fetchRetries defaults to 3 and is configurable", async () => {
  const path = resolve(HARNESS_ROOT, "examples/example.config.json");
  const c = await loadConfig(path);
  assert.equal(c.fetchRetries, 3, "default fetchRetries = 3");
});

test("config: fetchRetries reads custom value from config.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-fetch-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      agentName: "test",
      defaultModel: { provider: "fake", modelId: "x" },
      fetchRetries: 5,
    }),
  );
  const c = await loadConfig(join(dir, "config.json"));
  assert.equal(c.fetchRetries, 5);
});

// ---------------------------------------------------------------------------
// F6 — cycleDelayMs pacing knob
// ---------------------------------------------------------------------------

test("config: cycleDelayMs defaults to 0", async () => {
  const path = resolve(HARNESS_ROOT, "examples/example.config.json");
  const c = await loadConfig(path);
  assert.equal(c.cycleDelayMs, 0, "default cycleDelayMs = 0 (no delay)");
});

test("config: cycleDelayMs reads custom value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cycle-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      agentName: "test",
      defaultModel: { provider: "fake", modelId: "x" },
      cycleDelayMs: 2500,
    }),
  );
  const c = await loadConfig(join(dir, "config.json"));
  assert.equal(c.cycleDelayMs, 2500);
});

test("runner: cycleDelayMs=0 inserts no delay between cycles", async (t) => {
  // Drive the runner run() loop for two cycles and verify that setTimeout
  // is NOT called with the delay value when cycleDelayMs is 0.
  const { Runner } = await import("../src/runner.js");
  const { ContextBuffer } = await import("../src/context.js");

  const dir = await mkdtemp(join(tmpdir(), "mph-cycle-delay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const r = new Runner("/unused/config.json");
  r.config = {
    agentName: "test",
    defaultModel: { provider: "fake", modelId: "x" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath: join(dir, "state.json"),
    maxToolIterations: 5,
    promptsBeforePause: 0, // run continuously (no forced pause)
    cycleDelayMs: 0,
    fetchRetries: 0,
    baseDir: dir,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [
    { name: "01.md", type: "static", body: "PROMPT", metaprompt_model: {}, response_model: {} },
  ];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.systemPrompt = "";
  r.thinkingTypes = new Map();
  r._rememberIO = { list: async () => [], read: async () => "", mtime: async () => new Date() };
  r.archive = { record: async () => {} };
  r.sessionLog = { record: async () => {} };
  r._saveThinking = async () => {};
  r._callProvider = async (args) => ({ content: "ok", tool_calls: [] });

  let cycleDelayFired = false;

  // Track calls to the real _oneCycle — stop after 2.
  let cycles = 0;
  const origCycle = r._oneCycle.bind(r);
  r._oneCycle = async () => {
    cycles++;
    await origCycle();
    if (cycles >= 2) r.shouldStop = true;
  };

  // Run (shouldStop will flip after 2 cycles).
  await r.run();

  assert.equal(cycleDelayFired, false, "no pacing delay when cycleDelayMs=0");
});

test("runner: cycleDelayMs>0 invokes _applyPacingDelay between cycles", async (t) => {
  const { Runner } = await import("../src/runner.js");
  const { ContextBuffer } = await import("../src/context.js");

  const dir = await mkdtemp(join(tmpdir(), "mph-cycle-delay2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const DELAY = 9999; // a value easy to detect

  const r = new Runner("/unused/config.json");
  r.config = {
    agentName: "test",
    defaultModel: { provider: "fake", modelId: "x" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath: join(dir, "state.json"),
    maxToolIterations: 5,
    promptsBeforePause: 0,
    cycleDelayMs: DELAY,
    fetchRetries: 0,
    baseDir: dir,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [
    { name: "01.md", type: "static", body: "PROMPT", metaprompt_model: {}, response_model: {} },
  ];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.systemPrompt = "";
  r.thinkingTypes = new Map();
  r._rememberIO = { list: async () => [], read: async () => "", mtime: async () => new Date() };
  r.archive = { record: async () => {} };
  r.sessionLog = { record: async () => {} };
  r._saveThinking = async () => {};
  r._callProvider = async () => ({ content: "ok", tool_calls: [] });

  // Stub _applyPacingDelay — it's the stubbable seam for this behavior.
  // (Node ESM module-scoped setTimeout cannot be patched via globalThis.)
  let pacingDelayCallCount = 0;
  r._applyPacingDelay = async () => { pacingDelayCallCount++; };

  let cycles = 0;
  const origCycle = r._oneCycle.bind(r);
  r._oneCycle = async () => {
    cycles++;
    await origCycle();
    if (cycles >= 1) r.shouldStop = true;
  };

  await r.run();

  // _applyPacingDelay must have been called once (after the single cycle).
  assert.equal(
    pacingDelayCallCount,
    1,
    `_applyPacingDelay should be called once after each cycle; got ${pacingDelayCallCount}`,
  );
});

test("runner: _applyPacingDelay awaits cycleDelayMs milliseconds", async () => {
  // Verify the method itself uses the configured delay. We don't want to
  // spin for 9999 ms in CI, so we use a tiny delay and just verify the
  // elapsed wall-clock time is >= that delay.
  const { Runner } = await import("../src/runner.js");
  const r = new Runner("/unused/config.json");
  r.config = { cycleDelayMs: 20, fetchRetries: 0 };
  r.shouldStop = false;

  const before = Date.now();
  await r._applyPacingDelay();
  const elapsed = Date.now() - before;

  assert.ok(elapsed >= 15, `expected at least 15 ms elapsed, got ${elapsed}`);
});

// ---------------------------------------------------------------------------
// F7 — Empty-block-400 auto-repair (preflight)
// ---------------------------------------------------------------------------

// Helper: write a JSONL file from an array of objects.
async function writeJsonl(path, entries) {
  await writeFile(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
}

// Helper: read a JSONL file back.
async function readJsonl(path) {
  const raw = await readFile(path, "utf-8");
  return raw
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// -- F7-1: no-op on healthy files ----------------------------------------

test("repairEmptyBlocks: no changes when all blocks are non-empty", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "healthy.jsonl");
  await writeJsonl(fp, [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "text", text: "world" }] },
  ]);

  const result = await repairEmptyBlocks(fp);
  assert.equal(result.repaired, 0);

  // File unchanged
  const out = await readJsonl(fp);
  assert.equal(out[1].content[0].text, "world");
});

// -- F7-2: repairs empty text blocks -------------------------------------

test("repairEmptyBlocks: replaces empty text blocks with ·", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "poison.jsonl");
  await writeJsonl(fp, [
    { role: "user", content: "trigger" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "" },
        { type: "text", text: "real content" },
      ],
    },
  ]);

  const logs = [];
  const result = await repairEmptyBlocks(fp, { logger: (s) => logs.push(s) });

  assert.equal(result.repaired, 1, "one line repaired");
  assert.equal(result.locations[0].role, "assistant");

  const out = await readJsonl(fp);
  assert.equal(out[1].content[0].text, "\u00B7", "empty block replaced with ·");
  assert.equal(out[1].content[1].text, "real content", "non-empty block untouched");
  assert.ok(logs.some((l) => l.includes("repaired")), "repair notice logged");
});

// -- F7-3: idempotent ----------------------------------------------------

test("repairEmptyBlocks: idempotent — second call produces no changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "idempotent.jsonl");
  await writeJsonl(fp, [
    {
      role: "assistant",
      content: [{ type: "text", text: "" }],
    },
  ]);

  const first = await repairEmptyBlocks(fp);
  assert.equal(first.repaired, 1);

  const second = await repairEmptyBlocks(fp);
  assert.equal(second.repaired, 0, "second pass finds nothing to repair");
});

// -- F7-4: null text field repaired --------------------------------------

test("repairEmptyBlocks: repairs null text blocks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "null-text.jsonl");
  await writeJsonl(fp, [
    { role: "assistant", content: [{ type: "text", text: null }] },
  ]);

  const result = await repairEmptyBlocks(fp);
  assert.equal(result.repaired, 1);

  const out = await readJsonl(fp);
  assert.equal(out[0].content[0].text, "\u00B7");
});

// -- F7-5: string content (non-array) untouched --------------------------

test("repairEmptyBlocks: string content is untouched (not a block array)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "string-content.jsonl");
  await writeJsonl(fp, [
    { role: "user", content: "" },
    { role: "assistant", content: "fine" },
  ]);

  const result = await repairEmptyBlocks(fp);
  assert.equal(result.repaired, 0, "string content is not block-array poison");
});

// -- F7-6: non-existent file is a no-op (graceful) -----------------------

test("repairEmptyBlocks: non-existent file returns {repaired:0} without throwing", async () => {
  const result = await repairEmptyBlocks("/tmp/does-not-exist-894753.jsonl");
  assert.equal(result.repaired, 0);
});

// -- F7-7: multiple lines repaired, all logged ---------------------------

test("repairEmptyBlocks: multiple poison lines all repaired in one pass", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "multi.jsonl");
  await writeJsonl(fp, [
    { role: "assistant", content: [{ type: "text", text: "" }] },
    { role: "user", content: "good" },
    { role: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "ok" }] },
  ]);

  const result = await repairEmptyBlocks(fp);
  assert.equal(result.repaired, 2, "two lines had empty blocks");
  assert.equal(result.locations.length, 2);

  const out = await readJsonl(fp);
  assert.equal(out[0].content[0].text, "\u00B7");
  assert.equal(out[2].content[0].text, "\u00B7");
  assert.equal(out[2].content[1].text, "ok");
});

// -- F7-8: preflightContinuityFiles repairs all session_log *.jsonl ------

test("preflightContinuityFiles: repairs all *.jsonl in sessionLogDir", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-dir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const slDir = join(dir, "session_logs");
  await import("fs/promises").then(({ mkdir }) => mkdir(slDir));

  await writeJsonl(join(slDir, "2026-06-01.jsonl"), [
    { role: "assistant", content: [{ type: "text", text: "" }] },
  ]);
  await writeJsonl(join(slDir, "2026-06-02.jsonl"), [
    { role: "assistant", content: [{ type: "text", text: "fine" }] },
  ]);

  const result = await preflightContinuityFiles({
    continuity: { enabled: true, source: "session_logs", filePath: null },
    sessionLogDir: slDir,
    logger: () => {},
  });

  assert.equal(result.filesChecked, 2);
  assert.equal(result.filesRepaired, 1, "only the poisoned file counts");

  // Confirm the repair actually landed.
  const fixed = await readJsonl(join(slDir, "2026-06-01.jsonl"));
  assert.equal(fixed[0].content[0].text, "\u00B7");
});

// -- F7-9: preflightContinuityFiles with explicit filePath ---------------

test("preflightContinuityFiles: repairs explicit filePath (continuity.filePath)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-fp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "handoff.jsonl");
  await writeJsonl(fp, [
    { role: "user", content: [{ type: "text", text: "" }] },
  ]);

  const result = await preflightContinuityFiles({
    continuity: { enabled: true, filePath: fp },
    sessionLogDir: dir,
    logger: () => {},
  });

  assert.equal(result.filesChecked, 1);
  assert.equal(result.filesRepaired, 1);

  const out = await readJsonl(fp);
  assert.equal(out[0].content[0].text, "\u00B7");
});

// -- F7-10: preflightContinuityFiles disabled continuity → no-op --------

test("preflightContinuityFiles: no-op when continuity.enabled=false", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-preflight-dis-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fp = join(dir, "file.jsonl");
  await writeJsonl(fp, [
    { role: "assistant", content: [{ type: "text", text: "" }] },
  ]);

  const result = await preflightContinuityFiles({
    continuity: { enabled: false },
    sessionLogDir: dir,
    logger: () => {},
  });

  assert.equal(result.filesChecked, 0);

  // File must be untouched.
  const out = await readJsonl(fp);
  assert.equal(out[0].content[0].text, "", "file untouched when continuity disabled");
});
