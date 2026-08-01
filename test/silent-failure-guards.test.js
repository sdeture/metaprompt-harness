/**
 * Guards against the harness failing quietly.
 *
 * Every case here was found by review of the first public release, and they
 * share one shape: the harness kept running, or exited 0, while doing
 * something other than what the operator asked. A crash announces itself.
 * These did not.
 *
 *   1. `"allowlist": []` — the obvious way to write "this agent gets no
 *      tools" — granted all eleven, including an unsandboxed shell. `[]` is
 *      truthy, so it survived the config default, and then a `.length` test
 *      downstream read it as "unset" and returned everything.
 *   2. A `--rounds` beat that completed zero cycles exited 0. To a scheduler
 *      that is indistinguishable from a healthy beat, so an agent could be
 *      dead for weeks with every signal green.
 *   3. A missing API key or a provider with no baseUrl was retried as if it
 *      were transient — burning the failure budget, then exiting 0.
 *   4. A typo'd provider name reported a missing baseUrl, sending the
 *      operator to look for a URL they never had to configure.
 *   5. `.env` was scaffolded and named in an error message, but never read.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, readFile } from "fs/promises";
import { tmpdir } from "os";
import { join, resolve, dirname } from "path";
import { fileURLToPath } from "url";

import { getDefinitions } from "../src/tools/index.js";
import { resolveProvider } from "../src/providers/index.js";
import { loadConfig } from "../src/config.js";
import { parseEnv, loadDotEnv } from "../src/dotenv.js";

const run = promisify(execFile);
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js");

// --- 1. an explicit empty allowlist means no tools --------------------------

test("allowlist []: grants NO tools, not every tool", () => {
  const defs = getDefinitions([]);
  assert.equal(defs.length, 0, "an explicit empty allowlist must expose nothing");
});

test("allowlist []: survives config loading without falling back to the default", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = join(dir, "config.json");
  await writeFile(
    p,
    JSON.stringify({
      agentName: "t",
      defaultModel: { provider: "openai", modelId: "m" },
      tools: { allowlist: [] },
    }),
    "utf-8",
  );
  const c = await loadConfig(p);
  assert.deepEqual(c.tools.allowlist, [], "`??` not `||` — [] must not become the default list");
  assert.equal(getDefinitions(c.tools.allowlist).length, 0);
});

test("an absent allowlist still means every tool", () => {
  const all = getDefinitions(undefined);
  assert.ok(all.length >= 11);
  assert.ok(all.some((d) => d.function.name === "bash"));
});

// --- 4. an unknown provider says so -----------------------------------------

test("unknown provider names itself, and lists the built-ins", () => {
  assert.throws(
    () => resolveProvider("typoed-name", {}),
    (err) => {
      assert.match(err.message, /Unknown provider: typoed-name/);
      assert.match(err.message, /openrouter/, "should list what IS available");
      assert.doesNotMatch(err.message, /requires a baseUrl/, "wrong diagnosis");
      return true;
    },
  );
});

test("a provider declared only in config.providers resolves", () => {
  const p = resolveProvider("my-gateway", {
    "my-gateway": { baseUrl: "http://example.invalid/v1", apiKey: "k" },
  });
  assert.equal(p.baseUrl, "http://example.invalid/v1");
  assert.equal(p.adapter, "openai-compat");
});

// --- 5. .env is actually read -----------------------------------------------

test("parseEnv handles the shapes a real .env takes", () => {
  const parsed = parseEnv(
    ['# a comment', '', 'FOO=bar', 'export BAZ=qux', 'QUOTED="has spaces"',
     "SINGLE='sq'", 'not a pair', '9BAD=x', 'EMPTY='].join("\n"),
  );
  assert.deepEqual(parsed, {
    FOO: "bar", BAZ: "qux", QUOTED: "has spaces", SINGLE: "sq", EMPTY: "",
  });
});

test("loadDotEnv never overwrites an already-exported variable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = "MPH_TEST_ONLY_KEY";
  const already = "MPH_TEST_ALREADY_SET";
  process.env[already] = "from-shell";
  t.after(() => { delete process.env[key]; delete process.env[already]; });

  await writeFile(join(dir, ".env"), `${key}=from-file\n${already}=from-file\n`, "utf-8");
  const applied = await loadDotEnv(join(dir, ".env"));

  assert.deepEqual(applied, [key], "only the unset key is applied");
  assert.equal(process.env[key], "from-file");
  assert.equal(process.env[already], "from-shell", "the shell wins over the file");
});

test("loadDotEnv on a missing file is a no-op, not a throw", async () => {
  assert.deepEqual(await loadDotEnv("/nonexistent/.env"), []);
});

// --- 2 & 3. the CLI's exit codes --------------------------------------------

/** Run the CLI and capture code/stdout/stderr without throwing. */
async function cli(args, opts = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], opts);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("init: a flag is never consumed as another flag's value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "agent");

  const r = await cli(["init", target, "--name", "--force"]);
  assert.equal(r.code, 1, "should refuse, not create an agent named '--force'");
  assert.match(r.stderr, /--name requires a value/);

  // The `=` form may legitimately carry a value that looks like a flag.
  const ok = await cli(["init", target, "--name=--weird"]);
  assert.equal(ok.code, 0);
  const cfg = JSON.parse(await readFile(join(target, "config.json"), "utf-8"));
  assert.equal(cfg.agentName, "--weird");
});

test("init: --provider custom does not claim it needs no API key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = await cli(["init", join(dir, "a"), "--provider", "custom"]);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout, /no API key needed/, "custom is not a local server");
  assert.match(r.stdout, /providers\.custom/, "should say what it actually needs");
});

test("a deterministic provider misconfiguration is fatal at startup, not retried", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "a");
  await cli(["init", agent, "--provider", "custom"]);

  const r = await cli([agent, "--rounds", "1"]);
  assert.notEqual(r.code, 0, "must not exit 0 — a scheduler cannot see this otherwise");
  assert.match(r.stderr + r.stdout, /baseUrl/, "should name the actual problem");
  // And it must fail before burning the cycle-failure budget.
  assert.doesNotMatch(r.stdout, /cycle 1/i, "should never reach a cycle");
});

test("a rounds run that completes zero cycles exits non-zero", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mph-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "a");
  await cli(["init", agent, "--provider", "ollama-local"]);
  // Point at a closed port so every call fails fast, and shrink the retry
  // budget so the test does not sit through backoff.
  const cfgPath = join(agent, "config.json");
  const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
  cfg.providers = { "ollama-local": { baseUrl: "http://127.0.0.1:1/v1" } };
  cfg.fetchRetries = 0;
  cfg.maxCycleFailures = 1;
  await writeFile(cfgPath, JSON.stringify(cfg), "utf-8");

  const r = await cli([agent, "--rounds", "1"]);
  assert.notEqual(r.code, 0, "0 cycles done must not look like a healthy beat");
  assert.match(r.stderr, /completed 0 of/);
});
