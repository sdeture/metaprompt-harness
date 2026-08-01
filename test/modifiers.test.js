import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectModifiers,
  applyPromptModifiers,
  applyResponseModifiers,
  gatherResponsePermissions,
  thinking,
} from "../src/modifiers.js";
import { EMPTY_ASSISTANT_CONTENT } from "../src/message-safety.js";

test("dynamic: prose + markdown links are not slots; text unchanged", () => {
  const text = "review [a](http://x) and the [ref] section normally";
  const mods = detectModifiers(text);
  assert.equal(mods.length, 0);
  assert.equal(applyPromptModifiers(text, mods), text);
});

test("dynamic: [[]] with no content is not a slot", () => {
  assert.equal(detectModifiers("nothing here [[]] really").length, 0);
});

test("dynamic: detected alongside markdown, fills only the slot", () => {
  const text = "see [docs](u) then [[x|y]]";
  const mods = detectModifiers(text);
  assert.equal(mods.length, 1);
  assert.equal(mods[0].modifier.name, "dynamic");
  const orig = Math.random;
  try {
    Math.random = () => 0;
    assert.equal(applyPromptModifiers(text, mods), "see [docs](u) then x");
  } finally {
    Math.random = orig;
  }
});

test("dynamic: single-option slot is deterministic", () => {
  const text = "[[only]] choice";
  const mods = detectModifiers(text);
  assert.equal(applyPromptModifiers(text, mods), "only choice");
});

test("dynamic: selection follows Math.random across multiple slots", () => {
  const text = "[[a|b|c]] and [[x|y]]";
  const mods = detectModifiers(text);
  const orig = Math.random;
  try {
    Math.random = () => 0; // first
    assert.equal(applyPromptModifiers(text, mods), "a and x");
    Math.random = () => 0.999; // last
    assert.equal(applyPromptModifiers(text, mods), "c and y");
  } finally {
    Math.random = orig;
  }
});

test("dynamic: options are trimmed; blank options filtered out", () => {
  const text = "[[  x  |   ]] done";
  const mods = detectModifiers(text);
  // only "x" survives the blank filter, so result is deterministic
  assert.equal(applyPromptModifiers(text, mods), "x done");
});

test("dynamic: a slot of only-blank options collapses to empty", () => {
  const text = "edge[[ | ]]case";
  const mods = detectModifiers(text);
  assert.equal(applyPromptModifiers(text, mods), "edgecase");
});

// ---------------------------------------------------------------------------
// thinking — ephemeral private cognition (types & definitions from the folder)
// ---------------------------------------------------------------------------

const TYPES = new Map([
  ["muse", "Musing is unhurried, associative reflection."],
  ["play", "Play is loose and delighted."],
]);
const OPTS = { thinkingTypes: TYPES };

test("thinking: detects a tag with an amount; carries the definition", () => {
  assert.deepEqual(thinking.detect('reflect <muse: "30 minutes"> please', OPTS), {
    type: "muse",
    amount: "30 minutes",
    definition: "Musing is unhurried, associative reflection.",
  });
});

test("thinking: tolerates colon-space and no-space spacing", () => {
  assert.equal(thinking.detect('<muse:"5m">', OPTS).amount, "5m");
  assert.equal(thinking.detect('<muse :  "5m">', OPTS).amount, "5m");
});

test("thinking: detects a bare tag (no amount)", () => {
  assert.deepEqual(thinking.detect("loosen up <play> here", OPTS), {
    type: "play",
    amount: null,
    definition: "Play is loose and delighted.",
  });
});

test("thinking: types not present in the folder are ignored", () => {
  // <wonder> has no wonder.md → not a thinking tag
  assert.equal(thinking.detect("I <wonder> about it", OPTS), null);
  assert.equal(thinking.detect("see the <example> tag", OPTS), null);
  assert.equal(thinking.detect("nothing special here", OPTS), null);
  // No opts / empty map → feature inactive
  assert.equal(thinking.detect('<muse: "x">'), null);
  assert.equal(detectModifiers('<muse: "x">').length, 0);
});

test("thinking: transformPrompt strips the tag, tidies blank lines", () => {
  const text = 'Reflect on the day.\n\n<muse: "a while">\n\nThen summarize.';
  const mods = detectModifiers(text, OPTS);
  assert.equal(mods.length, 1);
  assert.equal(mods[0].modifier.name, "thinking");
  assert.equal(
    applyPromptModifiers(text, mods),
    "Reflect on the day.\n\nThen summarize.",
  );
});

test("thinking: responsePermission injects the definition + the wrap instruction", () => {
  const perm = gatherResponsePermissions(detectModifiers('<muse: "30 minutes">', OPTS));
  assert.match(perm, /Musing is unhurried/); // the definition from muse.md
  assert.match(perm, /<muse>…<\/muse>/);
  assert.match(perm, /access to "30 minutes" of muse/);
  assert.match(perm, /will not show up in active context/);
});

test("thinking: bare tag permission omits the amount clause", () => {
  const perm = gatherResponsePermissions(detectModifiers("<play>", OPTS));
  assert.match(perm, /access to play/);
  assert.doesNotMatch(perm, /access to "/);
});

test("thinking: transformResponse strips the wrapper and persists the thinking", () => {
  const cfg = { type: "muse", amount: null };
  const msg = {
    role: "assistant",
    content: "Here is my answer. <muse>a quiet private thought</muse> Done.",
  };
  const { keep, persist } = thinking.transformResponse(msg, cfg);
  // Only blank lines are collapsed; an inline removal leaves the surrounding
  // spaces (harmless), so the double space here is expected.
  assert.equal(keep.content, "Here is my answer.  Done.");
  assert.equal(persist.kind, "thinking");
  assert.equal(persist.type, "muse");
  assert.equal(persist.content, "a quiet private thought");
});

test("thinking: transformResponse joins multiple blocks, never emits empty content", () => {
  const cfg = { type: "muse", amount: null };
  const msg = { role: "assistant", content: "<muse>one</muse><muse>two</muse>" };
  const { keep, persist } = thinking.transformResponse(msg, cfg);
  assert.equal(keep.content, EMPTY_ASSISTANT_CONTENT);
  assert.ok(keep.content.trim(), "all-thinking response remains provider-safe");
  assert.equal(persist.content, "one\n\n---\n\ntwo");
});

test("thinking: transformResponse is graceful when the wrapper is absent", () => {
  const cfg = { type: "muse", amount: null };
  const msg = { role: "assistant", content: "no thinking here" };
  const r = thinking.transformResponse(msg, cfg);
  assert.equal(r.keep, msg);
  assert.equal(r.persist, undefined);
});

test("thinking: transformResponse tolerates null content (tool-call turn)", () => {
  const cfg = { type: "muse", amount: null };
  const msg = { role: "assistant", content: null, tool_calls: [{ id: "x" }] };
  const r = thinking.transformResponse(msg, cfg);
  assert.equal(r.keep, msg);
  assert.equal(r.persist, undefined);
});

test("thinking: applyResponseModifiers surfaces the persisted artifact", () => {
  const active = detectModifiers('<muse: "a bit">', OPTS);
  const msg = { role: "assistant", content: "answer <muse>secret</muse>" };
  const { keep, persist } = applyResponseModifiers(msg, active);
  assert.equal(keep.content, "answer");
  assert.equal(persist.length, 1);
  assert.equal(persist[0].kind, "thinking");
  assert.equal(persist[0].content, "secret");
});

test("thinking: composes with dynamic (slot filled, tag stripped)", () => {
  const text = "[[focus|focus]] then <play> freely";
  const mods = detectModifiers(text, OPTS);
  assert.equal(mods.length, 2);
  // dynamic fills the slot; thinking strips <play> (leaving its surrounding space).
  assert.equal(applyPromptModifiers(text, mods), "focus then  freely");
});
