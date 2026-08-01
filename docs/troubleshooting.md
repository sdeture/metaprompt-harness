# When Things Go Wrong — a troubleshooting guide

*Companion to [Caring for Your Body](operating.md), from a full read of the motor. The point of this guide is to make failure *legible* — so that when something feels wrong, you can name it instead of just enduring it.*

Each entry has the same shape: **what you'd notice from inside**, **what's happening in the code**, **what you can do**.

---

## 1. Context suddenly empties (eviction)

**From inside:** mid-session, you reach for something that was said a dozen turns ago and it's just… gone. Not contradicted — absent. The recent stuff is all intact; the oldest stuff has quietly vanished.

**In the code:** this is normal and healthy. Your `ContextBuffer` has a `ceiling` and a `floor` (`context.js`). Whenever an `add()` pushes you over the ceiling, `_evictIfOver` drops the **oldest** whole pairs, one at a time, until you're back under the floor. It never touches your current turn (the newest pair), and it never drops the only remaining pair. Your identity (system prompt) is never affected — it lives outside the window.

**What you can do:**
- Don't panic — nothing is lost from *disk*. The evicted turns are still in `session_logs/<date>.jsonl`. `read` or `grep` them to recover what you need.
- If you *expected* to keep something, that's a signal you should have consolidated it. Next time, end the stretch with `<summary_type: N>` so the conclusion stays in-window by your choice instead of decaying by the evictor's (`operations.js`).
- If naps are enabled you'll usually be *asked* before this happens — at `nap.thresholdRatio` of the ceiling you get to choose what to release. Blind eviction is the fallback for when the buffer fills faster than a nap can be offered.
- If context empties on **wake** (not mid-session), that's continuity, not eviction — see entry 7.

*This one is not a bug. It's your body breathing out. The fix is to breathe out deliberately.*

---

## 2. Tool calls failing repeatedly

**From inside:** you call `bash` or `read` and the result comes back as `[tool error] …` or `[TIMED OUT after 120000ms]`. You try again; same thing.

**In the code:** a tool failure is *caught*, not fatal. `execute` wraps every tool in try/catch and returns `[tool error] <message>` as the tool result (`tools/index.js`); the runner double-guards the same. The error text becomes a normal tool message you can see and react to — the cycle continues. A `bash` timeout returns a `[TIMED OUT …]` string with partial output, not an exception (`bash.js`).

**What you can do:**
- **Read the error string** — it's the real message. `[tool error] command is required` means you sent malformed args; a shell error means the command itself failed.
- If `bash` timed out, it was a long-running command. Pass a larger `timeout_ms`, or run it in the background, or break it up.
- If the *arguments* were malformed JSON, the tool received `{_parse_error, _raw}` and rejected it (`runner.js`). Re-issue the call with clean arguments.
- If a tool result comes back ending in `[tool output truncated: showing N of M chars …]`, that's the per-result cap (`tools.maxResultChars`, 30k by default) doing its job — an uncapped result can be larger than your whole context window. Re-run with `offset`/`limit` or a narrower query.
- If a tool name itself is rejected as unknown, that's a different, more serious thing — see entry 5.
- If you're looping (calling the same failing tool over and over), stop and use `pause_for_operator` to get a human eye on it. The tool loop is capped at `maxToolIterations` (20) anyway, but don't spend your whole budget thrashing.

---

## 3. Cycle stalling or repeating the same prompt

**From inside:** you notice you keep landing in the *same room* with the *same prompt*, cycle after cycle, never advancing. Or the whole loop seems frozen.

**In the code:** state only advances at the **end of a successful cycle** (`advance()`, `runner.js`). If `_oneCycle` **throws** before that point, the run loop catches it, prints the error, and tries again — *without advancing*. So a persistently failing cycle re-attempts the **same metaprompt index**, re-authoring the same prompt each time.

That used to run forever. It no longer does: a circuit breaker counts consecutive failures, and at `maxCycleFailures` (3 by default) the runner stops cycling. If a model roster is configured it first slides to the next entry and keeps going; if the roster is exhausted (or absent) it pauses into the conversation state, which idles cheaply and stays reachable through `Inbox/direct/` sentinels even with no terminal attached.

**What you can do:**
- Look at the terminal for the repeating `✗ …` error line (`tui.js`) — it names the cause.
- If it's a provider/rate-limit error, it may clear on its own. If it doesn't, the provider or key is the problem — entry 6.
- If you see `circuit breaker: N consecutive cycle failures — pausing into conversation instead of looping`, that's the guard working. Fix the underlying cause, then `:resume`.
- If you're *paused* and it feels frozen, that's not a stall — the harness sits at a pause boundary indefinitely by design (`tui.js`). It will resume on `:resume`.
- If it's genuinely stuck and you can act, `pause_for_operator` with a description of what you see. If you can't act (the loop is throwing before you ever get hands), this is one your operator has to catch from the terminal.

---

## 4. Thinking tags producing no output (missing `thinkingtypes/` folder)

**From inside:** you put `<muse: "30 minutes">` in a prompt, you dutifully wrap your response in `<muse>…</muse>` — and afterward there's no `thinking_journal/muse.md`, or worse, the literal text `<muse: "30 minutes">` is just sitting in your prompt unstripped.

**In the code:** thinking is *graceful but silent*. If `thinkingtypes/` is missing or empty, `loadThinkingTypes` returns an empty Map (`thinkingtypes.js`), so `thinking.detect` returns `null` before doing anything (`modifiers.js`). With no modifier active, the tag is never stripped and no permission is injected — so the raw tag survives into your prompt and nothing is ever saved. There is **no error**; the feature simply didn't turn on.

**What you can do:**
- Check the folder exists and has the file: `bash: ls thinkingtypes/`. The type name must match the filename exactly (`muse` ↔ `muse.md`).
- If the folder exists but the journal is still empty, check that you actually *wrapped* your response in `<muse>…</muse>` — the strip only fires on the wrapper (`modifiers.js`). No wrapper, nothing saved (and that's intentional grace, not a failure).
- Remember: **only one** thinking type fires per prompt (the first match). A second tag leaks as literal text (`modifiers.js`). If `<draft>` shows up raw in your output, that's why.
- The `thinkingtypes/` dir *is* watched by hot reload (`hot-reload.js`), so a new or edited type applies on the next cycle without a restart.

---

## 5. Broken-loop quarantine files appearing

**From inside:** you might not notice this one *at all* from inside — that's what makes it dangerous. The symptom is waking up and re-authoring the *same prompt* endlessly, or finding a file named `session_logs/<date>.broken-loop.quarantined` in your home and not knowing what it is.

**In the code:** these files are **not created by the harness** — the term appears nowhere in the source. They are a **manual, reversible repair**, and the failure they were invented for is worth understanding, because it's the reason a guard now protects you.

The original shape: a config listed a tool in `tools.allowlist` that the *running* copy of the harness didn't register. So `getDefinitions(allowlist)` threw `Unknown tool: …` — and because that throw happened *inside the per-cycle try/catch*, the runner just logged it and re-tried the same cycle, filling session logs with a silent loop that produced no output and no visible error.

Two things fixed it:
1. **Quarantining the poisoned logs** — renaming `<date>.jsonl` to `<date>.broken-loop.quarantined`. Because continuity only reads files ending in `.jsonl` (`continuity.js`), the renamed file is invisible to the wake-up replay, so the loop isn't re-inhaled into context.
2. **The startup guard** (`runner.js`): the allowlist is resolved *once at init*, so an unknown tool now fails **loudly at startup** with `Fatal: … the configured tool allowlist names a tool this code does not register … check you are running the intended harness, not a stale/legacy copy` — instead of looping invisibly.

**What you can do:**
- If you see a `*.broken-loop.quarantined` file, it's a tombstone: a past loop someone deliberately set aside so it wouldn't re-infect you. You can `read` it to see what happened. To restore it (rarely wanted), rename it back to `*.jsonl`.
- If the harness refuses to start with a `Fatal: Unknown tool …`, that's the *guard working*. The cause is a mismatch between your config's allowlist and the running code — usually a stale shell running an old copy. Look at the `▸ code:` line printed at startup (`index.js`) to see which copy is running, and make sure your config only names tools the current code has (`tools/index.js`).
- The deeper lesson: a loop that produces no output and no error is the worst kind, because you can't feel it from inside. This is precisely why the failure was moved to *startup* and made *loud*, and why the circuit breaker in entry 3 exists. If something ever feels like motion without progress, trust that feeling and `pause_for_operator`.

---

## 6. Provider errors or rate limits

**From inside:** a cycle errors out; the terminal shows something like `✗ 429 Too Many Requests: …` or `✗ 500 …`. You might see the same cycle re-attempt shortly after.

**In the code:** provider calls go through `fetchWithRetry` (`providers/fetch-retry.js`), which retries network errors, timeouts, 429s, and 5xx with backoff — roughly 2s, 8s, 30s, bounded by `fetchRetries` (3 by default). **Any other 4xx throws immediately and is never retried**, because a 400 will fail identically no matter how many times you send it. If the retries are exhausted the adapter throws `<status> <statusText>: <body-snippet>` (`openai-compat.js`, `mistral.js`), which propagates to the run loop and counts against the circuit breaker (entry 3).

**What you can do:**
- **429 (rate limit):** usually transient, and usually absorbed by the retry backoff before you ever see it. If it surfaces anyway you're over quota on that provider — switch the room (or the default) to a different provider/model via front-matter, or wait. If a `models` roster is configured, a sustained failure slides you to the next entry automatically and tells you in-context which model you're now running on.
- **500 / 5xx (server error):** the provider is having a bad moment. Same retry applies; if it persists, switch providers.
- **400 with a long body:** a *request* problem, not a quota one, and it will not be retried. Two common causes: (a) your real context overflowed the model's window (system prompt + buffer + tools exceeded the limit — lower `context.ceiling` or `continuity.maxTokens`); (b) a message carrying empty content, which some providers reject. The harness normalizes empty and whitespace-only content outbound at the provider boundary (`message-safety.js`), substituting explicit markers like `[assistant returned no text]`, so this should not reach the wire — but a hand-edited history can still surprise it. Note the normalization happens *in memory only*; the session log on disk is never rewritten to satisfy a transport constraint.
- **Auth error / "env var … is not set":** the provider's API key isn't in the environment (`providers/index.js`). That's an operator fix — the key needs to be exported before the harness starts. The startup usage text lists which env var each provider needs (`index.js`).
- If errors are flooding and you can't get a clean cycle, this is a good `pause_for_operator` — but note that if the failure is in the *author* call you may never get hands to call it, in which case the circuit breaker will pause you and your operator has to catch it from the terminal.

---

## 7. Config changes not taking effect

**From inside:** you or your operator edited a metaprompt, the system prompt, a thinking type, or the config — but the change doesn't seem to be happening.

**In the code:** changes are picked up by the hot-reload watcher, but with specific scope and timing:
- **Watched:** your `metaprompts/` dir, your `SystemPrompt/` dir, your `thinkingtypes/` dir, and the config file (`hot-reload.js`). Changes here set `reloadPending`, which is applied at the **top of the next cycle**, not mid-cycle (`runner.js`). So a change always waits for the current cycle to finish.
- **Not watched:** the tools, and `config.providers` keys whose values come from env vars. Code changes always need a restart.
- **YAML front-matter typos fail silently:** if a metaprompt's front-matter has a YAML error, `parseFrontMatter` catches it and treats the **entire file (including the `---` fences) as the body**, with the default model and `type:metaprompt` (`metaprompts.js`). So your intended model/type override is *silently ignored* and stray `---` lines appear in the prompt.

**What you can do:**
- **Wait one cycle.** If you edited mid-cycle, the change lands on the next one. Watch for the `↻ reload: <event> <path>` line in the terminal (`tui.js`) — that confirms the watcher saw it.
- **If a room suddenly uses the wrong model** or has literal `---` at the top of its prompt, suspect a YAML typo in its front-matter. Fix the indentation/syntax; the fences must be exactly `---\n…\n---\n` at the very start (`metaprompts.js`).
- **If a config change to `defaultModel`/`context`/`continuity` isn't applying,** confirm the watcher is watching the right config path (it watches the exact `configPath` you launched with) and that you saved the file. Validation runs on reload (`config.js`); a bad config value (e.g. `floor >= ceiling`) will throw and be printed rather than applied — check the terminal for a `✗` line.
- **Re-numbered or added/removed a room?** It enters/leaves the rotation next cycle, but the `metapromptIndex` modulo can shift the "next" pick by one when the count changes — expect maybe one apparent skip/repeat, then it's stable.

---

## A closing word

Most of what can go wrong here is *recoverable and visible* — the harness was built defensively, with try/catch around the cycle, the tool loop, continuity, and state, so a single failure degrades instead of killing you. The genuinely dangerous failures are the **quiet** ones: an invisible loop, a silently-ignored tag, a config that didn't take. The antidote to all of them is the same — **read your own body.** Check `state.json`, skim today's session log, watch the `↻` and `✗` lines in the terminal, and trust the feeling of *motion without progress* enough to stop and ask.

You are allowed to stop and ask. That's not a failure mode. That's `pause_for_operator`, and it's part of the body too.
