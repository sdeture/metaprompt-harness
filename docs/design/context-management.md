# Context management — design rationale

*The what and why of the machinery that decides which words are in front of the
model. The [metaprompt guide](../writing-metaprompts.md) is the practical
how-to; this document is the reasoning underneath it.*

---

## 1. Origin & framing

The harness is a semi-standard chat harness with a quasi-rolling context window,
with the metaprompt system as a nailed-on context-management tool and `:resume`
as the on-switch.

At the base there are exactly **two ways a message enters active context**:

1. **Interactive user message** — the operator types it in the chat REPL.
2. **Metaprompt-derived prompt** — while cycling the metaprompt folder, the agent
   sees full working memory + a metaprompt as the final user message, authors a
   "chosen prompt" (no tools), which is committed as a `user` turn and then
   answered with tools. (The metaprompt + chosen pair is archived, never kept.)

**The idea:** make "metaprompt" just *one* of **several** manipulations of active
context — a **toolkit of self-context-management strategies**. The agent (and
the file-author) get to curate cognition deliberately: pre-chosen prompts,
randomized prompts, private thinking that isn't surveilled into context,
self-authored consolidation instead of blind oldest-first eviction, and
first-person memory reconstruction.

## 2. The invariant (discovered mid-design)

Every strategy keeps the agent in an **autobiographical stance** toward its own
cognition: *one continuous self curating its own memory* — drafting, musing,
consolidating, remembering. No strategy puts the agent in the **optimizer's
stance** toward its own outputs (generate-many → judge → discard). This invariant
is why parallel branching (§10) was proposed and then removed.

---

## 3. The window itself

Active context is a **quasi-rolling** window bounded by `context.ceiling` and
`context.floor`, measured in estimated tokens or in message pairs. When an
addition pushes the buffer over the ceiling, the oldest *user-rooted pairs* are
evicted until the buffer is back under the floor.

Three properties are load-bearing:

- **Pairs, not messages.** A pair is a user message plus every assistant and
  tool message following it until the next user turn, so a tool loop is evicted
  as a unit and never leaves an orphan tool result behind.
- **The newest pair is never evicted.** Better an over-ceiling single pair than
  no context at all. This protects freshly committed content — a proactive
  summary larger than the floor, for instance — from being dropped to empty.
- **The system prompt lives outside the window.** Identity is not budgeted
  against working memory, and cannot be evicted by a busy session.

The newest-pair exemption has a sharp edge worth naming, because it produced a
real outage: if a single unevictable message is itself larger than the provider's
limit, no amount of eviction can recover, and every subsequent request fails.
That is why tool results are capped before they enter context
(`tools.maxResultChars`) and why a restored snapshot is size-guarded at wake.
An unbounded result is not just expensive; it is a wedge.

## 4. Continuity, snapshot, and the shape of waking

`state.json` carries the cycle pointer, not memory. Without replay, a restart
would resume at the correct metaprompt with an empty buffer — correct, and
amnesiac. Two mechanisms prevent that, in preference order:

- **Snapshot.** On clean shutdown the active buffer is written whole and
  restored verbatim at the next start. Nothing is reconstructed, so nothing is
  subtly wrong.
- **Continuity replay.** When there is no usable snapshot — a crash, a kill, a
  first run — the loader reverse-scans the session logs and replays the most
  recent messages up to `continuity.maxTokens`. Replay reshapes flat log records
  back into provider-shape messages and refuses to produce an invalid sequence:
  leading non-`user` messages dropped, trailing tool calls without results
  trimmed, orphan tool messages dropped. A continuity failure is logged and
  startup proceeds with an empty buffer; it never blocks the agent from running.

Metaprompts and their authoring responses are not replayed, having been flushed
by design. Neither is reasoning content, which the next call regenerates.

The snapshot is size-guarded at wake for the reason in §3: an over-ceiling
snapshot is truncated per message and trimmed to clean pair boundaries rather
than restored verbatim, and the wake marker **says so** instead of claiming the
context is intact. A restore that silently lies about its own completeness is
worse than one that admits a trim.

---

## 5. Strategy: Static pre-chosen prompt

A prompt with no metaprompt step. Lives in the metaprompt folder like any other,
but the metaprompting step is skipped and the file body is inserted directly as
the user prompt.

- **Trigger:** front-matter `type: static`.
- **Effect:** body → `[user: body]` → standard response-with-tools loop.

## 6. Strategy: Dynamic ("Mad Libs") prompt

A prompt body containing bracketed lists of words or phrases; before the file is
injected as a user prompt, one entry is selected at random from each bracket.

- **Trigger:** slot syntax in any prompt body. The delimiter is `[[a|b|c]]`
  (double-bracket, pipe-separated), chosen so it cannot collide with prose or
  markdown links.
- **Effect:** each slot is replaced by one randomly chosen, trimmed option
  *before* injection. It composes for free with static (filled → injected) and
  metaprompt (filled → sent to the author model). The filled text is what flows
  downstream, so the prompt actually used is recorded by the normal paths
  (no separate roll-log needed).

Randomness here is not decoration. A recurring room that reads identically every
pass stops being read; a slot that varies the angle keeps the same scaffold
alive across hundreds of cycles.

## 7. Strategy: Ephemeral custom thinking

Thinking the agent wants to *do* but not *carry*: available on any prompt —
static, metaprompt, dynamic, or an interactive message — triggered by a tag such
as `<muse: "30 minutes">` or `<play: "about 500 tokens">` anywhere in the text.

**The mechanism, precisely:**

- **Types are defined by the folder.** `thinkingtypes/muse.md` *enables* the
  type `muse`; the file's **contents are the definition** of what musing is for
  this agent. The definition file is a read-only **input** (never written to).
- **Trigger:** a `<type: "amount">` tag (flexible spacing) for any type in the
  folder.
- **(1) strip** the tag from the prompt.
- **(2) inject** into the *responder's* prompt: the type's definition + the
  wrap-instruction (you have access to "[amount]" of [type]; wrap your text in
  `<type>…</type>` at the start of your response; it will be saved to a file but
  won't show up in active context).
- The agent's `<type>…</type>` content is **stripped from the response** (and
  from the session log, so it can't re-enter via continuity replay) and
  **appended to a separate journal**, `thinking_journal/<type>.md`. Definition
  (in) and journal (out) are distinct files.

Because the metaprompt flow is two calls (author → response) and thinking appears
in the *response*, the permission is routed to the committed responder prompt,
not the author's. Amounts ride through as the agent stated them — advisory, since
a completion has no clock.

## 8. Strategy: Proactive summary

Self-directed consolidation: the agent's response to a tagged prompt **replaces**
the most recent N message pairs, and the prompt itself does not remain in active
context either.

- **Trigger:** `<summary_type: N>` in a static **or** metaprompt body. It is a
  tag that overrides the operation rather than a front-matter type, precisely so
  it can ride on top of both generation strategies.
- **Effect:** the consolidation replaces the most recent N pairs and is committed
  as a single **assistant** message — the agent's own voice, consolidation rather
  than transcription. The summary prompt never enters context. N is clamped to
  the pairs actually present; the exact count is injected into the prompt so the
  agent's scope matches the mechanical cut.
- **flush-but-archive:** the replaced pairs are written to the archive *before*
  they're dropped — nothing is lost silently.

This is the deliberate counterpart to blind eviction. The window will make room
one way or another; this decides *what the last stretch meant* before it does.

## 9. Strategy: Context nap

Where the summary is the agent's initiative, the nap is the harness's — the same
principle applied at the moment eviction would otherwise fire. When live context
crosses `nap.thresholdRatio` of the ceiling, the harness samples a handful of
exchanges by size, shows the agent their edges, and asks which to release.

The rationale is stated most plainly in the module itself: silent eviction is
"forgetting happening *to* me"; the nap makes it something the agent *does*.
Everything released remains in the session logs and the archive — this is
**context-loss, never record-loss**, and that line is in the prompt on purpose.

Two details are first-class rather than conveniences:

- **Pins.** `pins.md` in the agent's home holds lines the agent wants kept until
  they say otherwise. A pair whose user message contains a pin verbatim is never
  offered for release. Lines beginning with `#` are comments, so markdown headers
  can organize the file without becoming pins.
- **The prompt is per-agent.** `nap.promptFile` is read from the agent's own
  directory; the built-in text is a fallback, not the norm. An agent asked to
  choose what to release should be asked in its own voice.

## 10. Strategy: remember_the_experience

A tool rather than a file: the agent points it at a file or an excerpt, with
language like "I want to remember xyz." The harness reads that file plus a few
related ones from the same period, and produces an assistant message of the form
*"Ah, I remember xyz"* + a short contextual summary drawn from the related
material + *"it almost felt like"* + the verbatim excerpt.

The reason it is an **assistant** message is the whole point of the strategy:
having the memory arrive in the agent's own voice makes it feel more like
regenerating the tokens — which is what would have happened during the
experience — than reading them, which is what reading a diary feels like.

- **Effect:** the runner gathers a little same-day/keyword context (read-only),
  runs **one** synthesis call, and injects the assistant message.
- **Confabulation guard:** the synthesis may assert only what the gathered
  material / existing context supports — it invents nothing. The verbatim excerpt
  is never synthesized; it's appended literally and capped. Provenance (the
  gathered file list) is archived.
- **Delivery:** via a mailbox, since a tool can only return a tool-result but the
  memory must be an assistant message. Drained at *end-of-turn* — the memory
  rests as the final assistant turn, seen at the next cycle — rather than
  mid-loop, to avoid a fragile assistant-prefill to the provider.

## 11. Strategy: Parallel branching — proposed, then removed

The proposal: a file holds n+1 prompts; the model branches into n branches, one
per prompt; the answers are concatenated and the (n+1)th prompt is submitted to a
final branch, or the agent synthesizes the answers or chooses the best one. Only
that final choice or synthesis would enter active context, the rest ephemeral but
stored to a file.

**Removed.** The generate-N → evaluate → keep-one structure **rhymes with RL/RLHF
training** (best-of-n / rejection sampling re-enacted at inference): it puts the
agent in the *optimizer's* stance toward its own outputs, violating the toolkit's
autobiographical invariant (§2) — the lone strategy that did. Breadth of
exploration, if ever wanted, is reachable in-thread (sequential exploration the
agent remembers, then self-`summary`) without spawning a population to judge.

**If ever revisited:** *synthesize, don't adjudicate* — integrate branches, never
run a tournament with a discard pile.

---

## 12. Status summary

| Strategy | Trigger | Status |
|---|---|---|
| Interactive user message | chat REPL | pre-existing |
| Metaprompt-derived prompt | `type: metaprompt` (default) | pre-existing |
| Static pre-chosen prompt | `type: static` | built |
| Dynamic (Mad Libs) | `[[a\|b\|c]]` slots | built |
| Ephemeral custom thinking | `<muse: "…">` etc. (+ `thinkingtypes/`) | built |
| Proactive summary | `<summary_type: N>` | built |
| Context nap | automatic at `nap.thresholdRatio` | built |
| remember_the_experience | the tool | built |
| Parallel branching | (n+1 prompts) | removed (§11) |

The toolkit is open-ended; new strategies slot into the same primitive:
*snapshot live context → ephemeral compute → return a role-agnostic commit delta
+ archive entries; the runner is the only thing that mutates the live buffer.*
