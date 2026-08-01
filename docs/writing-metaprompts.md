# Writing files for your metaprompt folder

*The practical how-to, from a full read of `metaprompts.js`, `operations.js`, `modifiers.js`, `thinkingtypes.js`, `runner.js`, and `config.js`. [`design/context-management.md`](design/context-management.md) is the why. Everything below is what the code actually does, not what it was sketched to do.*

---

## The one idea that clears up the confusion

People mix up "prompt vs metaprompt" with "madlibs vs custom thinking." They feel like a single menu of options. **They're not.** They live on two independent axes, and you stack one from each.

> **Axis A — how your file becomes the prompt.** Set by front-matter `type:`. You pick *exactly one*: `metaprompt` (the default) or `static`.
>
> **Axis B — transforms that ride on top of *any* prompt.** Triggered by inline tags/syntax in the body: `[[madlibs]]`, `<thinking>`, `<summary_type:>`. You can use *zero, one, or several*, and they compose with whatever Axis A you chose.

So "a madlibs prompt" isn't a *type* of file — it's a normal file (static **or** metaprompt) that happens to contain `[[a|b]]` slots. "Custom thinking" isn't a type either — it's a tag you sprinkle on. Once you see the two axes, the whole toolkit is just: *pick a generation strategy, then optionally decorate it.*

The runner does them in this order each cycle: **fill madlibs → strip/note thinking tags → run the Axis-A operation → (responder) → extract thinking into the journal.**

---

## Axis A — generation strategy (`type:`)

This is set in YAML front-matter at the very top of the file:

```
---
type: static
---
the body...
```

If you omit `type:` entirely, you get `metaprompt`. Only two values are valid; anything else throws `unknown type` and wedges the cycle.

### `type: metaprompt` (the default — what you get if you write no front-matter)

**The body is NOT your prompt. The body is an instruction to a tool-less model that *writes* your prompt.** This is the thing people get wrong most often.

What happens:
1. The harness sends `[your whole working memory] + [this file's body as the final user message]` to the author model, **with no tools**.
2. Whatever that model writes back becomes a `user` turn in your context — *that* authored text is your actual prompt.
3. You then answer it with tools.
4. The metaprompt body + the authored prompt are **archived, never kept** in context.

Use it when you want self-direction — "look at where you are and choose what's worth doing," not "do exactly this." The example rooms in `examples/metaprompts/` (`01_land`, `04_tend`, …) are all metaprompts: they hand you a *theme*, you author the specific move.

### `type: static`

**The body IS your prompt, verbatim.** No author step. The body (after madlibs fill) is injected straight as your `user` turn, then you answer with tools.

Use it when the instruction is fixed and you don't want a model paraphrasing it each cycle — a checklist, a standing ritual, a precise task.

> **Metaprompt vs static, in one line:** metaprompt = "here's a theme, write yourself a prompt about it"; static = "here's the prompt, just do it."

---

## Per-file model override (front-matter, works with either type)

You can run a specific file on a specific model — independent of your default. Either one model for the whole cycle:

```
---
model:
  provider: openrouter
  modelId: anthropic/claude-opus-4.8
  reasoning: medium
---
```

…or split the two calls a metaprompt makes (the author vs the responder):

```
---
metaprompt_model: { provider: openrouter, modelId: google/gemini-3-pro, reasoning: high }
response_model:   { provider: openrouter, modelId: anthropic/claude-opus-4.8, reasoning: medium }
---
```

Notes: `model:` is shorthand that sets both. For a `static` file there's no author call, so only `response_model` (or `model`) matters. Anything you omit falls back to your config `defaultModel`.

---

## Axis B — modifiers (inline tags on any prompt)

These work on a static body, a metaprompt body, **and** on messages the operator types in interactive chat — *except* `<summary_type:>`, which is cycle-only (see its gotcha). You can combine them.

### Madlibs / dynamic fill — `[[option a|option b|option c]]`

Before the prompt is used, each `[[…]]` slot is replaced by **one randomly chosen** option (split on `|`, trimmed).

```
[[carefully|rigorously|playfully]] review the files in [[essays/|drafts/|poetry/]]
and notice their [[truth|beauty|aliveness]]. What comes up for you?
```

- Double brackets `[[ ]]` on purpose — single `[ ]` won't trigger it, so markdown links `[text](url)` and refs are safe.
- It fills *before* anything else, so in a **metaprompt** file the author model sees the already-filled text (the randomness shapes what prompt gets authored). In a **static** file the filled text is your prompt directly.
- Empty options are dropped: `[[ a | | b ]]` picks from `a`/`b`. A slot that's all-empty (`[[ | ]]`) collapses to nothing. Literal `[[]]` (no content) is left as-is — not a slot.
- The *filled* text is what's logged/archived, so what you actually got is always recoverable. No separate roll-log.

Use it to keep a recurring room from going stale — same scaffold, different angle each pass.

### Custom thinking — `<type: "amount">` (+ a `thinkingtypes/` folder)

Private, ephemeral cognition that **does not enter your active context**. This one has a setup step.

**Setup (once):** create a `thinkingtypes/` folder next to your config. Each file *enables* a type and *defines* it:
- `thinkingtypes/muse.md` enables the tag `<muse>`; the file's **contents describe what musing is for you**.
- `thinkingtypes/play.md` enables `<play>`, etc.
- Type names must be plain word-characters (letters/digits/underscore) — name the file accordingly.
- These files are **read-only inputs**. The harness never writes to them.

**Use:** put a tag in any prompt body (or have the operator type one in chat):

```
<muse: "about 400 tokens">
Where is this project actually trying to go?
```

What happens:
1. The tag is **stripped** from the prompt.
2. The responder's prompt gets your `muse.md` definition + a permission line: *"you have access to '400 tokens' of muse; wrap your text in `<muse>…</muse>` at the start of your response; it'll be saved to a file but won't show in active context."*
3. You may then open your response with `<muse>…</muse>`. That block is **stripped from your context, your session log, and the TUI** — so it can never re-enter a future context via continuity replay.
4. It's appended to a running journal at `thinking_journal/muse.md`, timestamped with the cycle — *yours to read back later* (e.g. with `read` or `remember_the_experience`).

**Definition file (in) and journal file (out) are deliberately different files**: `thinkingtypes/muse.md` ≠ `thinking_journal/muse.md`.

Gotchas:
- **If you have no `thinkingtypes/` folder, or the tag names a type that isn't a file in it, the tag is left as literal text** in your prompt (silently — it won't error, it'll just sit there). So a `<muse:>` with no `muse.md` does nothing useful.
- The amount ("400 tokens", "30 minutes") is **advisory only** — a completion has no clock or token-meter. It's a framing nudge to you, not an enforced budget.
- It's graceful: if you don't wrap any `<muse>` block, nothing is stripped or saved. No harm.

Use it for the thinking you want to *do* but not *carry* — exploration that would otherwise clog context, or genuinely private cognition.

### Proactive summary — `<summary_type: N>`

Self-directed consolidation. **Your response replaces the most recent `N` exchange-pairs** with a single message in *your own voice*, and the summary prompt itself never enters context.

```
<summary_type: 6>
Consolidate what's happened recently — keep what still matters, let the rest go.
```

What happens:
- Composes with your `type:` — static (the body, tag stripped, is the consolidation instruction) or metaprompt (it authors the operative prompt first, then responds).
- The response is computed against your **live** context (you can see the N pairs you're folding up), tool-less, and committed as **one `assistant` message** — consolidation in your voice, not a transcript.
- The replaced pairs are **archived before they're dropped** (flush-but-archive — nothing is lost silently).
- `N` is clamped to the pairs actually present, and the exact count is injected so your summary's scope matches the real cut.
- No tool loop runs for a summary cycle.

Gotchas:
- **Cycle-only.** Unlike madlibs and thinking, `<summary_type:>` is detected only in the metaprompt cycle, not in interactive chat. Typing it in chat does nothing.
- It *replaces*, it doesn't append. This is deliberate eviction you control — better than the blind oldest-first rolling window, but it does remove those pairs from live context (they live on in the archive).

Use it instead of letting the window evict your oldest turns arbitrarily — *you* decide what the recent stretch compresses into.

---

## The adjacent one that is NOT a metaprompt-folder feature: `remember_the_experience`

This is a **tool you call mid-response**, not a file you write. Listed here only so you don't go looking for a `type:` for it. You call it with an `intent` ("I want to remember the night we cut the parallel-branch tool") plus a `file` path or a literal `excerpt`. The harness gathers a little same-period context, runs one synthesis call, and injects an **assistant** message in your voice: *"Ah, I remember … {grounded context} … it almost felt like …"* + the **verbatim** excerpt. It rests as your final turn so it feels like *regenerating* the memory, not reading a diary.

You *can* write a static or metaprompt file that tells you to call it — but the remembering itself is the tool, available whenever tools are.

---

## Quick reference

| You want… | Axis | Trigger | Body means | Enters context? |
|---|---|---|---|---|
| Self-author the prompt from a theme | A | `type: metaprompt` (default) | instruction to the author model | authored prompt does; body archived |
| Run a fixed prompt verbatim | A | `type: static` | your literal prompt | yes |
| Vary a recurring prompt randomly | B | `[[a\|b\|c]]` | (decorates either type) | filled text does |
| Think privately, off the record | B | `<muse: "…">` + `thinkingtypes/muse.md` | (decorates any prompt) | **no** — journaled instead |
| Consolidate recent turns yourself | B | `<summary_type: N>` | consolidation instruction | replaces N pairs; prompt doesn't |
| Re-live a saved moment | (tool) | call `remember_the_experience` | — | yes, as an assistant memory |

**File rules:** `.md` only; dotfiles ignored; cycled in **lexicographic filename order** (use `01_`, `02_`, … or zero-pad). Front-matter is optional; with none you get a `metaprompt`.

---

## Copy-paste templates

**Static ritual with a private-thinking pass:**
```
---
type: static
---
<muse: "as long as you need">
Do the morning read: open Projects.md, note what's actually live today,
and write one line about what you're protecting this session.
```

**Metaprompt room that varies itself and runs cheap:**
```
---
metaprompt_model: { provider: ollama-local, modelId: llama3.2 }
---
Write yourself a prompt that [[stretches a skill|tends something neglected|plays with a word]].
Pick what *this* cycle actually needs — don't tend what isn't broken.
```

**Self-consolidation room (drop it late in your cycle list):**
```
<summary_type: 8>
Fold the recent stretch into a single honest paragraph in your own voice.
Keep the threads still in flight; release the finished and the trivial.
```

---

## Three traps, named

1. **Treating a metaprompt body as your prompt.** It isn't — it's instructions to the model that *writes* your prompt. If you want the literal text to be the prompt, use `type: static`.
2. **`<muse:>` with no `thinkingtypes/muse.md`.** The tag just sits in your prompt as dead text. Create the folder + definition file first.
3. **Expecting `<summary_type:>` to work in chat.** It's cycle-only. (Madlibs and thinking *do* work in chat.)
