/**
 * Operator naming and the retired-tool alias.
 *
 * Two seams are covered here, and both are the kind that fail quietly.
 *
 * 1. `operatorName` — the harness lets a deployment name the person on the
 *    other side, and that name reaches the model through tool descriptions.
 *    If the interpolation breaks, nothing throws; the agent just starts
 *    addressing "the operator" forever and nobody notices.
 *
 * 2. The `pause_for_skylar` -> `pause_for_operator` alias. getDefinitions()
 *    THROWS on an unknown tool and the runner promotes that to a fatal, so
 *    dropping the old name would take down every agent whose config still
 *    used it — all of them, at once, at their next wake. The alias is load
 *    bearing, and so is the dedupe: a half-migrated allowlist naming both
 *    spellings must not emit the same function twice.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { getDefinitions, execute, ALL, ALIASES } from "../src/tools/index.js";

const nameOf = (def) => def.function.name;

test("alias: a retired tool name resolves to its current definition", () => {
  const defs = getDefinitions(["pause_for_skylar"]);
  assert.equal(defs.length, 1);
  assert.equal(nameOf(defs[0]), "pause_for_operator");
});

test("alias: every ALIASES target is actually registered", () => {
  for (const [from, to] of Object.entries(ALIASES)) {
    assert.ok(ALL[to], `alias ${from} -> ${to}, but ${to} is not in the registry`);
    assert.ok(!ALL[from], `${from} is retired and should not also be registered`);
  }
});

test("alias: an aliased tool still executes", async () => {
  const result = await execute("pause_for_skylar", { message: "hello" });
  assert.match(result, /pause requested/);
});

test("alias: naming both spellings emits the function only once", () => {
  const defs = getDefinitions(["pause_for_skylar", "pause_for_operator", "read"]);
  const names = defs.map(nameOf);
  assert.deepEqual(names, ["pause_for_operator", "read"]);
});

test("an unknown tool still throws, and the error names what was asked for", () => {
  assert.throws(
    () => getDefinitions(["no_such_tool"]),
    /Unknown tool: no_such_tool/,
  );
});

test("operatorName reaches the model through the tool descriptions", () => {
  const defs = getDefinitions(
    ["pause_for_operator", "chat_send", "rest_the_wheel"],
    { operatorName: "Ada" },
  );
  for (const def of defs) {
    assert.match(
      def.function.description,
      /Ada/,
      `${nameOf(def)} does not name the configured operator`,
    );
  }
  const pause = defs.find((d) => nameOf(d) === "pause_for_operator");
  assert.match(pause.function.parameters.properties.message.description, /Ada/);
});

test("with no operatorName the descriptions read generically, not 'undefined'", () => {
  const defs = getDefinitions(["pause_for_operator", "chat_send", "rest_the_wheel"]);
  for (const def of defs) {
    const text = JSON.stringify(def);
    assert.doesNotMatch(text, /undefined|null/, `${nameOf(def)} leaked a missing value`);
    assert.doesNotMatch(text, /\bAda\b/);
  }
  const chat = defs.find((d) => nameOf(d) === "chat_send");
  assert.match(chat.function.description, /the operator/);
});

test("a tool without buildDefinition still uses its static definition", () => {
  const [def] = getDefinitions(["read"], { operatorName: "Ada" });
  assert.equal(nameOf(def), "read");
  assert.ok(def.function.description.length > 0);
});
