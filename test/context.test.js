import { test } from "node:test";
import assert from "node:assert/strict";
import { ContextBuffer } from "../src/context.js";

const U = (c) => ({ role: "user", content: c });
const A = (c) => ({ role: "assistant", content: c });
const T = (c) => ({ role: "tool", tool_call_id: "x", content: c });

test("fork: detached copy — mutating the fork never touches the original", () => {
  const live = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 5 });
  live.addMany([U("u1"), A("a1")]);
  const f = live.fork();
  f.add(U("branch-only"));
  f.add(A("branch-resp"));
  assert.equal(live.get().length, 2, "live buffer unchanged by fork mutation");
  assert.equal(f.get().length, 4, "fork carries its own additions");
  // and the reverse: mutating live after fork doesn't touch the fork
  live.add(U("u2"));
  assert.equal(f.get().length, 4);
});

test("commit: add-only appends with explicit roles preserved", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 10 });
  b.addMany([U("u1"), A("a1")]);
  b.commit({ add: [A("an injected assistant memory")] });
  const msgs = b.get();
  assert.equal(msgs.length, 3);
  assert.equal(msgs[2].role, "assistant", "committed role is preserved, not coerced to user");
});

test("commit: removeRecentPairs replaces the newest pair, keeps older ones", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 100 });
  // two pairs: [u1,a1] and [u2,a2,tool]
  b.addMany([U("u1"), A("a1"), U("u2"), A("a2"), T("tool-result")]);
  assert.equal(b.size(), 2, "two user-anchored pairs");
  b.commit({ removeRecentPairs: 1, add: [U("summary of recent work")] });
  const msgs = b.get();
  // u2/a2/tool dropped, summary added; u1/a1 retained
  assert.deepEqual(
    msgs.map((m) => m.content),
    ["u1", "a1", "summary of recent work"]
  );
  assert.equal(b.size(), 2, "one old pair + the new summary pair");
});

test("_dropNewestPairs: respects tool-call chains (drops whole pair, not just last msg)", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 100 });
  b.addMany([U("u1"), A("a1"), U("u2"), A(null), T("r1"), A("a2-final")]);
  const dropped = b._dropNewestPairs(1);
  assert.equal(dropped, 1);
  assert.deepEqual(
    b.get().map((m) => m.content),
    ["u1", "a1"],
    "entire u2 pair (incl. tool chain) removed"
  );
});

test("_dropNewestPairs: stops gracefully when asked for more pairs than exist", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 1, ceiling: 100 });
  b.addMany([U("u1"), A("a1")]);
  const dropped = b._dropNewestPairs(5);
  assert.equal(dropped, 1, "only one pair existed");
  assert.equal(b.get().length, 0);
});

test("commit: no-op delta leaves buffer untouched", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 10 });
  b.addMany([U("u1"), A("a1")]);
  b.commit({});
  b.commit();
  assert.equal(b.get().length, 2);
});

test("fork: deep copy — mutating a message OBJECT in the fork does not leak to original", () => {
  const live = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 5 });
  live.addMany([U("u1"), A({ nested: "original" })]);
  const f = live.fork();
  // mutate the message object in place inside the fork
  f.get()[1].content.nested = "mutated-in-branch";
  f.get()[0].content = "also-mutated";
  assert.equal(live.get()[1].content.nested, "original", "nested object not shared");
  assert.equal(live.get()[0].content, "u1", "scalar content not shared");
});

test("fork: carries unit/floor/ceiling", () => {
  const live = new ContextBuffer({ unit: "tokens", floor: 1234, ceiling: 5678 });
  const f = live.fork();
  assert.equal(f.unit, "tokens");
  assert.equal(f.floor, 1234);
  assert.equal(f.ceiling, 5678);
});

test("commit: tool-role messages keep their role and tool_call_id", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 2, ceiling: 10 });
  b.addMany([U("u1")]);
  b.commit({ add: [A(null), { role: "tool", tool_call_id: "abc", content: "r" }] });
  const last = b.get().at(-1);
  assert.equal(last.role, "tool");
  assert.equal(last.tool_call_id, "abc", "commit does not strip/repair tool_call_id");
});

test("_dropNewestPairs: no user messages → returns 0, buffer untouched, no throw", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 1, ceiling: 100 });
  b.addMany([A("a-only"), T("t-only")]);
  const dropped = b._dropNewestPairs(1);
  assert.equal(dropped, 0);
  assert.equal(b.get().length, 2, "untouched when nothing is user-anchored");
});

test("commit/_dropNewestPairs: empty buffer is safe", () => {
  const b = new ContextBuffer({ unit: "pairs", floor: 1, ceiling: 100 });
  assert.doesNotThrow(() => b._dropNewestPairs(3));
  assert.doesNotThrow(() => b.commit({ removeRecentPairs: 2, add: [U("fresh")] }));
  assert.deepEqual(b.get().map((m) => m.content), ["fresh"]);
});

test("eviction guard: committing a large summary never drops it to empty", () => {
  // tokens unit, tiny floor so a single big message exceeds it
  const b = new ContextBuffer({ unit: "tokens", floor: 10, ceiling: 20 });
  b.addMany([U("old short"), A("old short")]);
  const big = "x".repeat(400); // ~100 token estimate, well over floor
  b.commit({ removeRecentPairs: 1, add: [{ role: "assistant", content: big }] });
  const msgs = b.get();
  assert.ok(msgs.length >= 1, "summary survived eviction");
  assert.equal(msgs.at(-1).content, big, "the committed summary is still present");
});
