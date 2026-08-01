import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadThinkingTypes, appendThinkingJournal } from "../src/thinkingtypes.js";

test("loadThinkingTypes: filenames are type names, contents are definitions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const types = join(dir, "thinkingtypes");
  await mkdir(types, { recursive: true });
  await writeFile(join(types, "muse.md"), "  Musing is unhurried.  \n");
  await writeFile(join(types, "play.md"), "Play is loose.");
  await writeFile(join(types, ".hidden.md"), "ignored");
  await writeFile(join(types, "notes.txt"), "ignored too");

  const map = await loadThinkingTypes(types);
  assert.deepEqual([...map.keys()].sort(), ["muse", "play"]);
  assert.equal(map.get("muse"), "Musing is unhurried."); // trimmed
  assert.equal(map.get("play"), "Play is loose.");
});

test("loadThinkingTypes: a missing folder yields an empty map (feature inactive)", async () => {
  const map = await loadThinkingTypes(join(tmpdir(), "definitely-not-here-xyz"));
  assert.equal(map.size, 0);
});

test("appendThinkingJournal: appends to <type>.md with coordinates, accumulating", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await appendThinkingJournal(dir, { type: "muse", amount: "a bit", content: "first thought", cycleIndex: 3 });
  await appendThinkingJournal(dir, { type: "muse", amount: null, content: "second thought", cycleIndex: 4 });

  const text = await readFile(join(dir, "muse.md"), "utf-8");
  assert.match(text, /first thought/);
  assert.match(text, /second thought/);
  assert.match(text, /cycle 3 · "a bit"/);
  assert.match(text, /cycle 4/);
  // Two entries → two separators.
  assert.equal((text.match(/^---$/gm) || []).length, 2);
});
