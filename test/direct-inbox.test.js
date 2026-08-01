/**
 * Tests for src/direct-inbox.js — file-based direct messaging — and the
 * chatRepl external-poller path in src/tui.js.
 *
 * Covers: frontmatter parsing, command sentinels, filename-ordered
 * consumption, delivered/ moves (collision-safe), and chatRepl consuming
 * external messages + sentinels without any stdin.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, readdir } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  parseMessage,
  parseCommand,
  listPending,
  hasPending,
  takeNext,
  markDelivered,
  directInboxDir,
} from "../src/direct-inbox.js";
import { chatRepl } from "../src/tui.js";

async function makeAgentDir() {
  const base = await mkdtemp(join(tmpdir(), "direct-inbox-"));
  await mkdir(join(base, "Inbox", "direct"), { recursive: true });
  return base;
}

// -- parseMessage -------------------------------------------------------------

test("parseMessage extracts from: frontmatter and body", () => {
  const raw = "---\nfrom: Scout (agent)\n---\nHey Rook, it's Scout.";
  const m = parseMessage(raw);
  assert.equal(m.from, "Scout (agent)");
  assert.equal(m.body, "Hey Rook, it's Scout.");
  assert.equal(m.command, null);
});

test("parseMessage without frontmatter is unsigned", () => {
  const m = parseMessage("just a bare note");
  assert.equal(m.from, "unsigned");
  assert.equal(m.body, "just a bare note");
});

test("parseMessage handles multi-line bodies and extra frontmatter keys", () => {
  const raw = "---\nfrom: operator\nsubject: ignored\n---\nline one\n\nline two";
  const m = parseMessage(raw);
  assert.equal(m.from, "operator");
  assert.equal(m.body, "line one\n\nline two");
});

test("parseMessage detects a :quit sentinel body", () => {
  const m = parseMessage("---\nfrom: Claude\n---\n:quit\n");
  assert.deepEqual(m.command, { action: "quit" });
});

test("parseMessage detects :resume N sentinel body", () => {
  const m = parseMessage("---\nfrom: Claude\n---\n:resume 3");
  assert.deepEqual(m.command, { action: "resume", n: 3 });
});

// -- parseCommand -------------------------------------------------------------

test("parseCommand grammar mirrors the REPL", () => {
  assert.deepEqual(parseCommand(":resume"), { action: "resume" });
  assert.deepEqual(parseCommand(":r"), { action: "resume" });
  assert.deepEqual(parseCommand(":resume 2"), { action: "resume", n: 2 });
  assert.deepEqual(parseCommand(":quit"), { action: "quit" });
  assert.deepEqual(parseCommand(":q"), { action: "quit" });
  assert.equal(parseCommand(":resume 0"), null);
  assert.equal(parseCommand("hello :resume"), null);
  assert.equal(parseCommand(""), null);
});

// -- listing + consumption ----------------------------------------------------

test("listPending returns [] for missing inbox dir", async () => {
  const base = await mkdtemp(join(tmpdir(), "no-inbox-"));
  assert.deepEqual(await listPending(base), []);
  assert.equal(await hasPending(base), false);
});

test("listPending sorts by filename and ignores non-md/dotfiles", async () => {
  const base = await makeAgentDir();
  const dir = directInboxDir(base);
  await writeFile(join(dir, "20260610-1202-b.md"), "second");
  await writeFile(join(dir, "20260610-1201-a.md"), "first");
  await writeFile(join(dir, ".hidden.md"), "nope");
  await writeFile(join(dir, "notes.txt"), "nope");
  const files = await listPending(base);
  assert.equal(files.length, 2);
  assert.ok(files[0].endsWith("20260610-1201-a.md"));
  assert.ok(files[1].endsWith("20260610-1202-b.md"));
});

test("takeNext consumes oldest first and moves it to delivered/", async () => {
  const base = await makeAgentDir();
  const dir = directInboxDir(base);
  await writeFile(join(dir, "01.md"), "---\nfrom: Claude\n---\nfirst");
  await writeFile(join(dir, "02.md"), "---\nfrom: Claude\n---\nsecond");

  const m1 = await takeNext(base);
  assert.equal(m1.body, "first");
  assert.equal(m1.from, "Claude");
  assert.ok(existsSync(join(dir, "delivered", "01.md")));
  assert.ok(!existsSync(join(dir, "01.md")));

  const m2 = await takeNext(base);
  assert.equal(m2.body, "second");

  assert.equal(await takeNext(base), null);
});

test("markDelivered is collision-safe", async () => {
  const base = await makeAgentDir();
  const dir = directInboxDir(base);
  await writeFile(join(dir, "x.md"), "one");
  await markDelivered(base, join(dir, "x.md"));
  await writeFile(join(dir, "x.md"), "two");
  await markDelivered(base, join(dir, "x.md"));
  const delivered = await readdir(join(dir, "delivered"));
  assert.equal(delivered.length, 2);
});

// -- chatRepl external-poller path ---------------------------------------------

test("chatRepl delivers external messages then honors a sentinel", async () => {
  const queue = [
    { from: "Claude", body: "hello there", command: null },
    { from: "Claude", body: "second note", command: null },
    { from: "Claude", body: ":resume", command: { action: "resume" } },
  ];
  const received = [];
  const result = await chatRepl({
    onMessage: async (text, from) => {
      received.push({ text, from });
    },
    pollExternal: async () => queue.shift() ?? null,
    pollIntervalMs: 10,
  });
  assert.deepEqual(result, { action: "resume", n: undefined });
  assert.deepEqual(received, [
    { text: "hello there", from: "Claude" },
    { text: "second note", from: "Claude" },
  ]);
});

test("chatRepl returns quit with n on :resume N sentinel", async () => {
  const queue = [{ from: "operator", body: ":resume 2", command: { action: "resume", n: 2 } }];
  const result = await chatRepl({
    onMessage: async () => {},
    pollExternal: async () => queue.shift() ?? null,
    pollIntervalMs: 10,
  });
  assert.equal(result.action, "resume");
  assert.equal(result.n, 2);
});

test("chatRepl quit sentinel ends the conversation state", async () => {
  const queue = [{ from: "Claude", body: ":quit", command: { action: "quit" } }];
  const result = await chatRepl({
    onMessage: async () => {},
    pollExternal: async () => queue.shift() ?? null,
    pollIntervalMs: 10,
  });
  assert.equal(result.action, "quit");
});
