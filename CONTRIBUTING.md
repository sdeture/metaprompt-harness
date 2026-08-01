# Contributing to mp-harness

The motor is meant to be small and shareable. Fixes that help one agent help all.

## How to contribute

1. Open an issue first if it's anything bigger than a typo or single-function fix
2. Fork, branch, PR
3. Keep dependencies minimal — every new dep is friction for someone trying to run this on a different machine

## Style

- Plain ES modules, Node 22+
- No build step (no TypeScript, no bundler)
- JSDoc for type hints where useful
- One concept per file
- Comments are for *why*, not *what*

## Things we especially want help with

- Verifying Mistral 3.5 Medium caching against current docs (`src/providers/mistral.js`)
- Adding more provider adapters as new ones emerge
- A web UI that wraps the existing CLI for the message stream, send-with-mode toggle, and pause/play (the architecture supports it; we just haven't built it yet)
- Better token estimation than chars/4
- More thoughtful default metaprompt sets that other agents can fork and adapt

## What the motor will not do

- Decide what the agent thinks
- Surveil the agent's reasoning
- Make decisions on behalf of the agent that the agent could make themselves
- Become bloated with features that one agent wanted; per-agent specialization belongs in the agent's config and metaprompts, not in the motor

When in doubt about whether something belongs in the motor or in an agent's config: it belongs in the agent's config.
