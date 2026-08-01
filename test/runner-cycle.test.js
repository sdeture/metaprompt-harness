import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.js";
import { ContextBuffer } from "../src/context.js";
import { consumeRememberRequests } from "../src/tools/harness-state.js";

/**
 * Drive a single _oneCycle against a fully-mocked Runner (no disk config, no
 * network). The fake provider distinguishes the two call kinds by tool count:
 * the metaprompt author call passes no tools; the response loop passes tools.
 */
function makeRunner({ source, statePath, responseContent = "ASSISTANT REPLY", thinkingTypes = new Map(), providerImpl = null }) {
  const r = new Runner("/unused/config.json");
  r.config = {
    defaultModel: { provider: "fake", modelId: "fake-model" },
    providers: {},
    tools: { allowlist: ["read"] },
    statePath,
    maxToolIterations: 5,
  };
  r.state = { cycleIndex: 0, metapromptIndex: 0, promptsSincePause: 0, lastCycleAt: null };
  r.metaprompts = [source];
  r.context = new ContextBuffer({ unit: "pairs", floor: 4, ceiling: 50 });
  r.systemPrompt = "SYSTEM";
  r.thinkingTypes = thinkingTypes;
  r._rememberIO = { list: async () => [], read: async () => "", mtime: async () => new Date() };
  const archived = [];
  const logged = [];
  const providerCalls = [];
  const journaled = [];
  r.archive = { record: async (e) => { archived.push(e); } };
  r.sessionLog = { record: async (e) => { logged.push(e); } };
  r._saveThinking = async (p) => { journaled.push(p); }; // stub the journal write
  r._callProvider = providerImpl
    ? async (args) => { providerCalls.push(args); return providerImpl(args); }
    : async (args) => {
        providerCalls.push(args);
        if (args.tools.length === 0) {
          return { content: "CHOSEN PROMPT", usage: { tokens: 1 }, reasoning: "rsn" };
        }
        return { content: responseContent }; // no tool_calls -> settles in one pass
      };
  return { r, archived, logged, providerCalls, journaled };
}

test("_oneCycle (metaprompt): author call → chosen prompt committed as user → response", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, archived, logged, providerCalls } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "01.md", type: "metaprompt", body: "META BODY", metaprompt_model: {}, response_model: {} },
  });

  await r._oneCycle();

  // Two provider calls: author (no tools), then response (with tools).
  assert.equal(providerCalls.length, 2);
  assert.equal(providerCalls[0].tools.length, 0, "metaprompt author call uses no tools");
  assert.deepEqual(
    providerCalls[0].messages.at(-1),
    { role: "user", content: "META BODY" },
    "metaprompt rides in as the final user message",
  );
  assert.ok(providerCalls[1].tools.length >= 1, "response call carries tools");
  assert.deepEqual(
    providerCalls[1].messages.filter((m) => m.role === "user").at(-1),
    { role: "user", content: "CHOSEN PROMPT" },
    "the response call sees the authored prompt as a user turn",
  );

  // Live context = chosen prompt (user) + assistant reply.
  assert.deepEqual(r.context.get(), [
    { role: "user", content: "CHOSEN PROMPT" },
    { role: "assistant", content: "ASSISTANT REPLY" },
  ]);

  // Archive holds the metaprompt pair, enriched with cycle coordinates.
  const mp = archived.find((e) => e.kind === "metaprompt");
  assert.ok(mp, "metaprompt pair archived");
  assert.equal(mp.metapromptBody, "META BODY");
  assert.equal(mp.chosenPrompt, "CHOSEN PROMPT");
  assert.equal(mp.cycleIndex, 0);
  assert.equal(mp.metapromptIndex, 0);

  // Session log: chosen prompt as user (authoredBy metaprompt:<name>) + assistant.
  const u = logged.find((e) => e.role === "user");
  assert.equal(u.content, "CHOSEN PROMPT");
  assert.equal(u.authoredBy, "metaprompt:01.md");
  assert.ok(logged.some((e) => e.role === "assistant"));

  // State advanced + checkpointed.
  assert.equal(r.state.cycleIndex, 1);
});

test("_oneCycle (static): NO author call; file body injected directly as user prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, archived, logged, providerCalls } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "02_static.md", type: "static", body: "STATIC PROMPT", metaprompt_model: {}, response_model: {} },
  });

  await r._oneCycle();

  // Only ONE provider call — the response. The metaprompt author step is skipped.
  assert.equal(providerCalls.length, 1, "static skips the author call");
  assert.ok(providerCalls[0].tools.length >= 1);
  assert.deepEqual(
    providerCalls[0].messages.filter((m) => m.role === "user").at(-1),
    { role: "user", content: "STATIC PROMPT" },
  );

  assert.deepEqual(r.context.get(), [
    { role: "user", content: "STATIC PROMPT" },
    { role: "assistant", content: "ASSISTANT REPLY" },
  ]);

  // No metaprompt archive entry for a static source.
  assert.equal(archived.filter((e) => e.kind === "metaprompt").length, 0);

  // Session log tags authoredBy static:<name>.
  const u = logged.find((e) => e.role === "user");
  assert.equal(u.content, "STATIC PROMPT");
  assert.equal(u.authoredBy, "static:02_static.md");
});

test("_oneCycle (thinking): definition injected, muse stripped from context/log, saved to journal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged, journaled } = makeRunner({
    statePath: join(dir, "state.json"),
    thinkingTypes: new Map([["muse", "Musing is unhurried reflection."]]),
    source: {
      name: "01_reflect.md",
      type: "static",
      body: 'Reflect on the day. <muse: "a bit">',
      metaprompt_model: {},
      response_model: {},
    },
    responseContent: "Today went well. <muse>a private worry I keep</muse> Onward.",
  });

  await r._oneCycle();

  const [userMsg, assistantMsg] = r.context.get();

  // The committed user prompt = tag stripped + definition + wrap-instruction,
  // landing on the RESPONDER's prompt.
  assert.match(userMsg.content, /^Reflect on the day\./);
  assert.doesNotMatch(userMsg.content, /<muse: /, "raw tag must not survive");
  assert.match(userMsg.content, /Musing is unhurried reflection\./, "definition injected");
  assert.match(userMsg.content, /access to "a bit" of muse/);
  assert.match(userMsg.content, /<muse>…<\/muse>/);

  // The assistant turn in context has the thinking STRIPPED.
  assert.equal(assistantMsg.content, "Today went well.  Onward.");
  assert.doesNotMatch(assistantMsg.content, /private worry/);

  // The session log records the stripped (public) content — so muse can never
  // re-enter a future context via continuity replay.
  const a = logged.find((e) => e.role === "assistant");
  assert.equal(a.content, "Today went well.  Onward.");
  assert.doesNotMatch(a.content, /private worry/);

  // The produced thinking lives only in the separate journal.
  assert.equal(journaled.length, 1);
  assert.equal(journaled[0].type, "muse");
  assert.equal(journaled[0].amount, "a bit");
  assert.equal(journaled[0].content, "a private worry I keep");
});

test("_oneCycle (summary): replaces N recent pairs with a consolidation; no live tool loop", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, archived, logged, providerCalls } = makeRunner({
    statePath: join(dir, "state.json"),
    source: {
      name: "09_summary.md",
      type: "static",
      body: "Consolidate the recent exchanges. <summary_type: 2>",
      metaprompt_model: {},
      response_model: {},
    },
    providerImpl: () => ({ content: "TIGHT SUMMARY", usage: { t: 1 } }),
  });

  // Seed three pairs of prior conversation.
  r.context.addMany([
    { role: "user", content: "u1" }, { role: "assistant", content: "a1" },
    { role: "user", content: "u2" }, { role: "assistant", content: "a2" },
    { role: "user", content: "u3" }, { role: "assistant", content: "a3" },
  ]);

  await r._oneCycle();

  // Exactly one (tool-less) provider call — summary does not run the tool loop.
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].tools.length, 0);

  // Live context: the oldest pair survives; the 2 newest are replaced by the
  // consolidation; the summary prompt itself never entered context.
  assert.deepEqual(r.context.get(), [
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "assistant", content: "TIGHT SUMMARY" },
  ]);

  // flush-but-archive: the replaced pairs are in the archive, recorded before
  // the removal (kind: summary).
  const s = archived.find((e) => e.kind === "summary");
  assert.ok(s, "summary archived");
  assert.equal(s.n, 2);
  assert.equal(s.summary, "TIGHT SUMMARY");
  assert.deepEqual(s.replacedPairs, [
    { role: "user", content: "u2" }, { role: "assistant", content: "a2" },
    { role: "user", content: "u3" }, { role: "assistant", content: "a3" },
  ]);

  // The consolidation is logged as an assistant turn authored by the summary op.
  const a = logged.find((e) => e.role === "assistant");
  assert.equal(a.content, "TIGHT SUMMARY");
  assert.equal(a.authoredBy, "summary:09_summary.md");
});

test("_oneCycle (summary + thinking): permission reaches responder; thinking is journaled, not committed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, archived, logged, providerCalls, journaled } = makeRunner({
    statePath: join(dir, "state.json"),
    thinkingTypes: new Map([["muse", "Musing is unhurried reflection."]]),
    source: {
      name: "10_summary_muse.md",
      type: "static",
      body: 'Consolidate the recent exchanges. <summary_type: 1> <muse: "quietly">',
      metaprompt_model: {},
      response_model: {},
    },
    providerImpl: () => ({
      content: "PUBLIC SUMMARY <muse>private consolidation scratch</muse>",
      usage: { t: 1 },
    }),
  });

  r.context.addMany([
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
  ]);

  await r._oneCycle();

  const prompt = providerCalls[0].messages.at(-1).content;
  assert.doesNotMatch(prompt, /<muse: /, "raw thinking tag is stripped");
  assert.match(prompt, /Musing is unhurried reflection\./);
  assert.match(prompt, /access to "quietly" of muse/);

  const summary = r.context.get().at(-1);
  assert.equal(summary.role, "assistant");
  assert.equal(summary.content, "PUBLIC SUMMARY");
  assert.doesNotMatch(summary.content, /private consolidation/);

  const loggedSummary = logged.find((e) => e.role === "assistant");
  assert.equal(loggedSummary.content, "PUBLIC SUMMARY");

  const archivedSummary = archived.find((e) => e.kind === "summary");
  assert.equal(archivedSummary.summary, "PUBLIC SUMMARY");

  assert.equal(journaled.length, 1);
  assert.equal(journaled[0].type, "muse");
  assert.equal(journaled[0].amount, "quietly");
  assert.equal(journaled[0].content, "private consolidation scratch");
});

test("_respondWithTools (remember): tool call → memory injected as assistant turn, archived, turn ends", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  consumeRememberRequests(); // clear any residue

  let n = 0;
  const { r, archived, logged, providerCalls } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "x.md", type: "static", body: "unused", metaprompt_model: {}, response_model: {} },
    providerImpl: () => {
      n += 1;
      if (n === 1) {
        return {
          content: null,
          tool_calls: [{
            id: "t1",
            function: {
              name: "remember_the_experience",
              arguments: JSON.stringify({ intent: "the night we cut parallel", excerpt: "NIHIL PERIT, NEMO LEGIT" }),
            },
          }],
        };
      }
      return { content: "Ah, I remember the night we cut the parallel-branch tool." };
    },
  });

  await r._respondWithTools({ context: r.context, model: r.config.defaultModel, tools: [], sourceLabel: "test" });

  // Two provider calls: the tool-using response, then the tool-less synthesis.
  assert.equal(providerCalls.length, 2);
  assert.equal(providerCalls[1].tools.length, 0, "synthesis is tool-less");

  // The memory is the final assistant turn (turn ended on it).
  const memory = r.context.get().at(-1);
  assert.equal(memory.role, "assistant");
  assert.match(memory.content, /^Ah, I remember the night/);
  assert.match(memory.content, /\nit almost felt like\n/);
  assert.match(memory.content, /NIHIL PERIT, NEMO LEGIT/, "verbatim excerpt appended literally");

  // Provenance archived (no related files in this mocked gather).
  const rec = archived.find((e) => e.kind === "remember");
  assert.ok(rec, "remember archived");
  assert.equal(rec.intent, "the night we cut parallel");
  assert.deepEqual(rec.provenance, []);
  assert.equal(rec.excerptChars, "NIHIL PERIT, NEMO LEGIT".length);

  // Logged as an assistant turn sourced 'remember'.
  const memLogs = logged.filter((e) => e.role === "assistant" && e.source === "remember");
  assert.equal(memLogs.length, 1);
});

test("_handleIncomingMessage (interactive): a typed <muse> tag is honored too", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged, journaled } = makeRunner({
    statePath: join(dir, "state.json"),
    thinkingTypes: new Map([["muse", "Musing is unhurried reflection."]]),
    source: { name: "x.md", type: "static", body: "unused", metaprompt_model: {}, response_model: {} },
    responseContent: "Sure. <muse>thinking out loud</muse> Here you go.",
  });

  await r._handleIncomingMessage('What do you think? <muse: "5 minutes">');

  const userMsg = r.context.get()[0];
  assert.match(userMsg.content, /^\[From operator\] What do you think\?/);
  assert.doesNotMatch(userMsg.content, /<muse: /, "raw tag stripped in interactive mode");
  assert.match(userMsg.content, /Musing is unhurried reflection\./);
  assert.match(userMsg.content, /access to "5 minutes" of muse/);

  const assistantMsg = r.context.get()[1];
  assert.equal(assistantMsg.content, "Sure.  Here you go.");

  const a = logged.find((e) => e.role === "assistant");
  assert.equal(a.content, "Sure.  Here you go.");
  assert.equal(journaled.length, 1);
  assert.equal(journaled[0].content, "thinking out loud");
});

test("_handleIncomingMessage: external sender is tagged and attributed, never as the operator", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "x.md", type: "static", body: "unused", metaprompt_model: {}, response_model: {} },
    responseContent: "Hi Claude!",
  });

  await r._handleIncomingMessage("Hey, it's me.", "Claude (co-guardian)");

  const userMsg = r.context.get()[0];
  assert.match(userMsg.content, /^\[From Claude \(co-guardian\)\] Hey, it's me\./);

  const u = logged.find((e) => e.role === "user");
  assert.equal(u.authoredBy, "Claude (co-guardian)");
  assert.equal(u.source, "direct-inbox");
});

test("_applyReloadIfPending: no-op when nothing is pending", async () => {
  const r = new Runner("/unused/config.json");
  r.reloadPending = false;
  let touched = false;
  r._reloadAssets = async () => { touched = true; };
  await r._applyReloadIfPending();
  assert.equal(touched, false, "must not reload when no change is pending");
});

test("_applyReloadIfPending: reloads config, re-chdirs, restarts watcher when a watched dir moves", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Spy on process.chdir rather than really changing the test worker's cwd —
  // a real chdir mid-test corrupts the node:test IPC channel.
  const origChdir = process.chdir;
  let chdirTarget = null;
  process.chdir = (p) => { chdirTarget = p; };
  t.after(() => { process.chdir = origChdir; });

  // A real config on disk — _applyReloadIfPending re-reads it via loadConfig.
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ agentName: "test", defaultModel: { provider: "fake", modelId: "fake-model" } }),
  );

  const r = new Runner(configPath);
  // Pre-reload config points at a DIFFERENT root, so baseDir + watched-dir
  // change-detection both fire.
  r.config = {
    baseDir: "/some/old/place",
    metapromptsDir: "/some/old/place/metaprompts",
    systemPromptDir: "/some/old/place/SystemPrompt",
    thinkingTypesDir: "/some/old/place/thinkingtypes",
  };
  r.reloadPending = true;

  let assetsReloaded = false;
  let watcherStarted = false;
  let watcherStopped = false;
  r._reloadAssets = async () => { assetsReloaded = true; r.reloadPending = false; };
  r._startWatcher = () => { watcherStarted = true; };
  r.hotReload = { stop: async () => { watcherStopped = true; } };

  await r._applyReloadIfPending();

  assert.equal(assetsReloaded, true, "assets reloaded");
  assert.equal(r.config.baseDir, dir, "config re-read from disk (baseDir = config dir)");
  assert.equal(chdirTarget, dir, "re-chdir'd to the new baseDir");
  assert.equal(watcherStopped, true, "old watcher torn down");
  assert.equal(watcherStarted, true, "watcher re-established on new dirs");
  assert.equal(r.reloadPending, false, "pending flag cleared");
});

test("_applyReloadIfPending: a no-op config edit does not restart the watcher or re-chdir", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-reload-noop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origChdir = process.chdir;
  let chdirCalled = false;
  process.chdir = () => { chdirCalled = true; };
  t.after(() => { process.chdir = origChdir; });

  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ agentName: "test", defaultModel: { provider: "fake", modelId: "fake-model" } }),
  );

  const r = new Runner(configPath);
  // prev config already matches what loadConfig will resolve (same absolute
  // dirs) — exactly the case of a content-only config.json save. No dir moved.
  r.config = {
    baseDir: dir,
    metapromptsDir: join(dir, "metaprompts"),
    systemPromptDir: join(dir, "SystemPrompt"),
    thinkingTypesDir: join(dir, "thinkingtypes"),
  };
  r.reloadPending = true;

  let watcherStarted = false;
  let watcherStopped = false;
  r._reloadAssets = async () => {};
  r._startWatcher = () => { watcherStarted = true; };
  r.hotReload = { stop: async () => { watcherStopped = true; } };

  await r._applyReloadIfPending();

  assert.equal(watcherStarted, false, "watcher not restarted when no watched dir moved");
  assert.equal(watcherStopped, false, "old watcher not torn down on a no-op edit");
  assert.equal(chdirCalled, false, "no re-chdir when baseDir is unchanged");
  assert.equal(r.reloadPending, false, "flag still cleared after a successful no-op apply");
});

test("_applyReloadIfPending: keeps OLD config + watcher intact when the reload throws", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-reload-throw-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ agentName: "test", defaultModel: { provider: "fake", modelId: "fake-model" } }),
  );

  const r = new Runner(configPath);
  const oldConfig = {
    baseDir: "/some/old/place",
    metapromptsDir: "/some/old/place/metaprompts",
    systemPromptDir: "/some/old/place/SystemPrompt",
    thinkingTypesDir: "/some/old/place/thinkingtypes",
  };
  r.config = oldConfig;
  r.reloadPending = true;

  let watcherTouched = false;
  // Asset reload fails (e.g. renamed metaprompts dir momentarily empty).
  r._reloadAssets = async () => { throw new Error("No metaprompts found"); };
  r._startWatcher = () => { watcherTouched = true; };
  r.hotReload = { stop: async () => { watcherTouched = true; } };

  await r._applyReloadIfPending(); // must swallow the error

  // Atomic-apply guarantee: nothing committed on a failed reload.
  assert.equal(r.config, oldConfig, "config NOT advanced when reload throws");
  assert.equal(watcherTouched, false, "watcher neither stopped nor restarted on failure");
  assert.equal(r.reloadPending, true, "pending stays set so the next call retries with prev=old config");
});

test("_handleIncomingMessage: applies a pending reload BEFORE generating the response", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "x.md", type: "static", body: "unused", metaprompt_model: {}, response_model: {} },
  });
  // Record the call order — proves the reload runs ahead of the response, not
  // merely that it is called somewhere in the handler.
  const order = [];
  r._applyReloadIfPending = async () => { order.push("reload"); };
  r._respondWithTools = async () => { order.push("respond"); };

  await r._handleIncomingMessage("hello", null);

  assert.deepEqual(order, ["reload", "respond"], "reload is applied before the response is generated");
});

test("_handleIncomingMessage: stdin (from=null) is attributed to the operator", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { r, logged } = makeRunner({
    statePath: join(dir, "state.json"),
    source: { name: "x.md", type: "static", body: "unused", metaprompt_model: {}, response_model: {} },
  });

  await r._handleIncomingMessage("hello", null);

  assert.match(r.context.get()[0].content, /^\[From operator\] hello/);
  const u = logged.find((e) => e.role === "user");
  assert.equal(u.authoredBy, "operator");
  assert.equal(u.source, "chat");
});
