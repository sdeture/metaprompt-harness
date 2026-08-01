# Contributing to metaprompt-harness

The motor is meant to stay small. Fixes that help one agent help all of them.

## How to contribute

1. Open an issue first for anything bigger than a typo or a single-function fix.
2. Fork, branch, PR.
3. Keep dependencies minimal. Every new dependency is friction for someone trying to run this on a machine you have never seen.
4. `npm test` must pass. If you fixed a bug, add the test that would have caught it.

## Style

- Plain ES modules, Node 22+.
- No build step: no TypeScript, no bundler.
- JSDoc for type hints where they help.
- One concept per file.
- Comments are for *why*, not *what*. A comment explaining what the next line does is noise; a comment explaining why it is shaped that way is often the most valuable thing in the file. There is a lot of the second kind in this codebase — please match it rather than stripping it.

## Regression tests are named for the mechanism

Every production failure this harness has hit has a test named for what broke, not for when it broke: `wake-guard`, `scheduler-guard`, `message-safety`. Each begins with a comment describing the failure in enough detail that a reader can tell whether their change reintroduces it. If you find a new failure mode in the wild, that is the pattern.

The failures worth this treatment share a shape: **the harness kept running and produced nothing.** A crash tells you it crashed. A scheduler that logs `skipped: already-running` every minute for four days tells you nothing at all. Bias your tests toward that class.

## Especially wanted

- **More provider adapters.** Anything OpenAI-shaped already works through `custom`; adapters are only needed where a provider diverges (see `src/providers/mistral.js`).
- **Verification of the Mistral caching behaviour** against current docs — `src/providers/caching.js` carries an "as of 2026-05" note that will go stale.
- **Better token estimation than chars/4** (`src/tokens.js`). The estimate governs eviction, so a bad estimate silently costs context.
- **Metaprompt sets** other people can fork. The five that `mph init` writes are a demonstration, not a recommendation, and better ones almost certainly exist.
- **Non-macOS scheduling.** The scheduler itself is portable; only the launchd wrapper is not. A systemd unit or a documented cron recipe would help.
- **An operator-facing day-to-day guide.** `docs/operating.md` is written to the *agent*; there is no equivalent written to the person running it.

## What the motor will not do

- Decide what the agent thinks.
- Surveil the agent's reasoning. Native reasoning is journaled to disk for the operator and the agent to read; it is never replayed back into context as a lever.
- Make decisions on the agent's behalf that the agent could make itself. This is why the nap exists instead of silent eviction, and why `rest_the_wheel` exists alongside `pause_for_operator`.
- Grow features that one deployment wanted. Per-agent specialization belongs in that agent's config and metaprompts.

When in doubt about whether something belongs in the motor or in an agent's config: it belongs in the agent's config.
