import { test } from "node:test";
import assert from "node:assert/strict";
import {
  capExcerpt,
  extractKeywords,
  gatherRelated,
  buildSynthesisPrompt,
  assembleMemory,
  EXCERPT_CAP,
} from "../src/remember.js";
import {
  run as rememberRun,
  definition as rememberDef,
} from "../src/tools/remember_the_experience.js";
import {
  consumeRememberRequests,
  peekRememberRequests,
} from "../src/tools/harness-state.js";

test("capExcerpt: leaves short text, truncates long with a marker", () => {
  assert.equal(capExcerpt("short"), "short");
  const long = "x".repeat(EXCERPT_CAP + 100);
  const capped = capExcerpt(long);
  assert.ok(capped.length < long.length);
  assert.match(capped, /\[excerpt truncated\]$/);
});

test("extractKeywords: significant, de-duplicated, lowercased, bounded", () => {
  assert.deepEqual(
    extractKeywords("Remember the PARALLEL branch night, the parallel branch"),
    ["remember", "parallel", "branch", "night"],
  );
});

test("gatherRelated: same-day OR keyword files, scored, capped — injected I/O", async () => {
  const files = {
    "/logs": [
      { path: "/logs/29.jsonl", mtime: new Date("2026-05-29T10:00:00Z") },
      { path: "/logs/20.jsonl", mtime: new Date("2026-05-20T10:00:00Z") },
    ],
    "/arch": [{ path: "/arch/o.jsonl", mtime: new Date("2026-05-29T12:00:00Z") }],
  };
  const contents = {
    "/logs/29.jsonl": "we cut the parallel branch tool, NIHIL PERIT",
    "/logs/20.jsonl": "unrelated notes about cooking dinner",
    "/arch/o.jsonl": "the parallel discussion continued elsewhere",
  };
  const io = {
    list: async (d) => files[d] || [],
    read: async (p) => contents[p] || "",
    mtime: async () => new Date("2026-05-29T09:00:00Z"), // target's day = 05-29
  };

  const related = await gatherRelated(
    { intent: "remember the parallel branch night", targetPath: "/logs/target.md", dirs: ["/logs", "/arch"] },
    io,
  );

  // 29.jsonl (same-day + keyword) and o.jsonl (same-day + keyword) qualify;
  // 20.jsonl (different day, no keyword) is excluded.
  const paths = related.map((r) => r.path).sort();
  assert.deepEqual(paths, ["/arch/o.jsonl", "/logs/29.jsonl"]);
  assert.ok(related.every((r) => /parallel/.test(r.snippet)));
});

test("buildSynthesisPrompt: carries the guard, intent, excerpt, related — bans reproduction", () => {
  const p = buildSynthesisPrompt({
    intent: "the parallel night",
    excerpt: "NIHIL PERIT, NEMO LEGIT",
    related: [{ path: "/logs/29.jsonl", snippet: "we cut it" }],
  });
  assert.match(p, /Ah, I remember/);
  assert.match(p, /the parallel night/);
  assert.match(p, /NIHIL PERIT, NEMO LEGIT/);
  assert.match(p, /assert only what is supported/i);
  assert.match(p, /do NOT reproduce the verbatim excerpt/);
  assert.match(p, /\/logs\/29\.jsonl/);
});

test("assembleMemory: the assembled form — head + 'it almost felt like' + verbatim excerpt", () => {
  const m = assembleMemory("Ah, I remember the cut. It was about RL rhymes.", "VERBATIM");
  assert.equal(m, "Ah, I remember the cut. It was about RL rhymes.\n\nit almost felt like\n\nVERBATIM");
});

test("assembleMemory: empty synthesis degrades to a safe opener", () => {
  assert.match(assembleMemory("", "X"), /^Ah, I remember this\.\n\nit almost felt like\n\nX$/);
});

// --- the tool itself (queues to the mailbox; runner does the rest) ---

test("remember tool: requires intent and a file-or-excerpt; queues a request", async () => {
  consumeRememberRequests(); // clean slate
  await assert.rejects(rememberRun({ excerpt: "x" }), /'intent' is required/);
  await assert.rejects(rememberRun({ intent: "y" }), /provide a 'file' path or an 'excerpt'/);

  const out = await rememberRun({ intent: "remember X", excerpt: "the text" });
  assert.match(out, /memory queued/);
  const q = peekRememberRequests();
  assert.equal(q.length, 1);
  assert.deepEqual(q[0], { intent: "remember X", file: null, excerpt: "the text" });
  consumeRememberRequests(); // clean up for other tests in this file
});

test("remember tool: definition exposes intent/file/excerpt with intent required", () => {
  const props = rememberDef.function.parameters.properties;
  assert.deepEqual(Object.keys(props).sort(), ["excerpt", "file", "intent"]);
  assert.deepEqual(rememberDef.function.parameters.required, ["intent"]);
});
