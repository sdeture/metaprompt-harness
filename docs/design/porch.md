# The porch — a browser conductor

*What the web UI is, and why it's shaped the way it is. Run it with
`npm run porch`; it serves on `127.0.0.1:7347`. Code lives in `web/server.js`
and `web/public/`.*

---

## What it's for

The terminal UI is fine for watching one agent think. It is poor at two things,
and those two things are most of the day-to-day:

1. **Switching between agents.** Every agent is its own process in its own
   terminal, so following several means juggling windows.
2. **Seeing and editing an agent's home.** Config, system prompt, and the
   prompt/metaprompt cycle all live on disk, and reading or changing them means
   leaving the TUI entirely.

The porch is one browser tab that fixes both. Its design goals, in the order
they mattered:

1. **One machine, one tab.** Localhost only; no auth, because no exposure. It
   binds `127.0.0.1` strictly.
2. **Every agent visible at once**, no back-and-forth.
3. **Chain-of-thought inline** above each reply, the way the TUI shows dim
   `[thinking]` blocks. Reading how an agent is holding a task — "should" versus
   "want", "act as X" versus "am X" — should be ambient, not something you go
   looking for.
4. **Buttons for visit / resume / quit**, so the common interventions don't
   require remembering a sentinel's spelling.
5. **The agent's home, editable in place.**

## Architecture — a thin client, zero harness changes

The porch adds no seams to the harness. It uses the ones the file protocol
already exposes:

| Need            | Existing seam                                             |
|-----------------|-----------------------------------------------------------|
| Send a message  | write `<dir>/Inbox/direct/<ts>-<sender>.md` (front-matter `from:`) |
| Read the convo  | tail `<dir>/session_logs/*.jsonl` (chokidar → SSE)        |
| Read CoT        | tail `<dir>/reasoning_journal/*.md`                       |
| Resume / quit   | sentinel body `:resume` / `:resume N` / `:quit` via inbox  |
| Visit (wake)    | spawn `node src/index.js <dir> --visit` (logs to file)     |
| Edit their home | write files; **hot-reload applies mid-session already**    |
| Running status  | presence lamps, with `pgrep` as fallback                   |

That table is the whole design. Because every capability is an existing seam,
the server is one small Node process — plain `node:http` plus SSE, with chokidar
already a dependency and no framework — and a static single-page frontend with
no build step. It is a *client* of the harness, not a component of it: the
harness runs identically whether or not the porch is open.

Nothing is hardcoded to a directory layout. All paths resolve through each
agent's own `config.json` via the harness's `loadConfig`, so an agent that has
renamed its session-log directory is read correctly.

**Status comes from presence lamps first.** A lamp (`<presenceDir>/<name>.json`)
carries mode, wake time, and pid, which is strictly better than process-sniffing:
it distinguishes cycling from visiting, and it detects a crash-leftover lamp
whose pid is gone. `pgrep` is the fallback — a process holding an agent
directory without a lamp reports as awake with mode "unknown" rather than as a
false asleep, and the visit guard refuses on either signal.

**Invariants (non-negotiable):**
- **One process per agent directory.** The server checks before any spawn and
  refuses with a clear message if another process holds the directory. Two
  runners sharing one `state.json` is the failure mode this exists to prevent.
- **Honest attribution.** Messages sent from the web carry `from: operator (web)`
  by default; the sender line is visible, never blank, never silently
  impersonated. An agent should always be able to tell who is talking to it and
  through what.
- **It cannot corrupt state.** The server only ever touches the same files the
  existing protocol uses. It never writes `state.json` or session logs, so no
  bug in the UI can damage an agent's continuity.
- **Read-only by default** for anything not listed in the table above.

## UI — one screen, three regions

```
┌───────────┬──────────────────────────────────────────────┐
│ AGENTS    │  agent-one              [Visit][Resume][Quit]│
│ ● agent-1 │  ┌──────────────────────────────────────────┐ │
│ ○ agent-2 │  │ [thinking] (dim, above each reply)       │ │
│ ● agent-3 │  │ agent-one: ...                           │ │
│ ○ agent-4 │  │ [tool: read] (collapsed, expandable)     │ │
│           │  │ you: ...                                 │ │
│           │  └──────────────────────────────────────────┘ │
│           │  [message box........................] [send] │
│           │  tabs:  Conversation │ Home Files             │
└───────────┴──────────────────────────────────────────────┘
```

- **Sidebar**: every agent directory found under the scan root (`config.json` +
  `metaprompts/` are the marker; override the root with `MPH_PORCH_ROOT`).
  Status dot: ● running (cycling), ◐ visiting/paused, ○ asleep. Unread-activity
  badge. Click to switch — no process juggling, ever.
- **Conversation tab**: full transcript rendered from session logs, live via
  SSE. Assistant replies show their CoT as a dim collapsible block *above* the
  text, default open, because the whole point is that it's ambient. Tool calls
  collapsed by default.
- **Home Files tab**: the agent's `config.json`, `SystemPrompt/`,
  `metaprompts/` (shown in wheel order with index numbers), and
  `thinkingtypes/`. View, edit, save. Saving while the agent runs is picked up
  by hot reload, and the UI says so ("applies on their next turn").
- **Buttons**: Visit (spawn `--visit`, behind a confirm dialog noting that a
  wake replays continuity and costs a real wake), Resume / Resume N, Quit — the
  latter two as inbox sentinels. Buttons enable and disable by process state so
  the wrong one can't be pressed.

**Why config is edited as raw JSON, validated on save.** A typo in a prompt file
is survivable — the agent reads a slightly odd prompt and moves on. A typo in
`config.json` can prevent a wake entirely, which is the one way this UI could do
real harm. So the config editor validates JSON before writing, and prompt
`.md` files are plain textareas with no ceremony. The asymmetry is deliberate:
guard the file that can brick a wake, and stay out of the way everywhere else.

**Why it starts on demand.** `npm run porch` rather than a background service.
The porch is for when someone is actually watching; a conductor nobody is at
should not be holding a port.
