/**
 * Runner — the main loop.
 *
 * For each cycle:
 *   1. Build the metaprompt-call message list.
 *   2. Call provider to get the chosen prompt.
 *   3. Archive the metaprompt + chosen-prompt pair (flushed from active context).
 *   4. Add the chosen prompt to active context as a USER message.
 *   5. Call provider (with tools) to get the assistant response.
 *   6. Loop tool-calls until the response settles.
 *   7. Update state, save checkpoint.
 *   8. Pause if cycles-since-pause reached threshold.
 */

import { readFile, readdir, stat } from "fs/promises";
import { join } from "path";
import { callProvider, resolveProvider } from "./providers/index.js";
import { ContextBuffer } from "./context.js";
import { Archive } from "./archive.js";
import { SessionLog } from "./session-log.js";
import { loadState, saveState, advance } from "./state.js";
import { compose as composeSystemPrompt } from "./system-prompt.js";
import { load as loadMetaprompts } from "./metaprompts.js";
import { loadThinkingTypes, appendThinkingJournal } from "./thinkingtypes.js";
import { appendReasoningJournal } from "./reasoning-journal.js";
import { mergeModelConfig, loadConfig } from "./config.js";
import { getDefinitions, execute } from "./tools/index.js";
import { consumePauseRequest, consumeRememberRequests, publishVitals } from "./tools/harness-state.js";
import {
  capExcerpt,
  gatherRelated,
  buildSynthesisPrompt,
  assembleMemory,
} from "./remember.js";
import { startHotReload } from "./hot-reload.js";
import { loadInitialContext } from "./continuity.js";
import {
  hasPending as hasDirectMail,
  takeNext as takeNextDirectMail,
  listPending as listDirectMail,
} from "./direct-inbox.js";
import {
  writeContextSnapshot,
  consumeContextSnapshot,
  guardSnapshotMessages,
  buildWakeMarker,
  formatSleepDuration,
} from "./snapshot.js";
import { markAwake, markAsleep } from "./presence.js";
import {
  loadPins,
  napCandidates,
  samplePairs,
  renderNapPrompt,
  parseNapReply,
  DEFAULT_NAP_PROMPT,
} from "./nap.js";
import {
  resolveOperation,
  summaryOperation,
  detectSummary,
  stripSummaryTag,
} from "./operations.js";
import {
  detectModifiers,
  applyPromptModifiers,
  applyResponseModifiers,
  gatherResponsePermissions,
} from "./modifiers.js";
import {
  EMPTY_ASSISTANT_CONTENT,
  hasNonWhitespaceText,
} from "./message-safety.js";
import {
  bannerStart,
  cycleHeader,
  printMetapromptResponse,
  printReasoning,
  printAssistant,
  printToolCall,
  printToolResult,
  printPause,
  printResume,
  printReloadNotice,
  printContinuityNotice,
  printError,
  printAgentNotice,
  printFailoverNotice,
  printExternalMessage,
  chatRepl,
} from "./tui.js";

export class Runner {
  constructor(configPath, options = {}) {
    this.configPath = configPath;
    // Visit mode: wake into the conversation state (chat pause) BEFORE any
    // metaprompt cycle runs. Cycling starts only on an explicit :resume —
    // so a visitor — a person, or another agent — gets to say hi at the
    // door instead of the agent being launched straight into the wheel.
    this.visitMode = options.visit === true;
    // Rounds mode (the heartbeat primitive): wake, run N full
    // metaprompt passes, then fall asleep through the normal shutdown path.
    // Headless by design — mail is drained at cycle boundaries, no TTY or
    // sentinel is ever waited on. Mutually exclusive with visit mode
    // (enforced at the CLI).
    this.roundsMode =
      Number.isInteger(options.rounds) && options.rounds > 0
        ? options.rounds
        : null;
    this.shouldStop = false;
    this.pausedExternal = false;
    this.reloadPending = false;
    // When set, overrides config.promptsBeforePause for the next round only,
    // then clears. Used by `:resume N` chat command.
    this._oneShotPauseAfter = null;
    // Message queued by the pause_for_operator tool, shown at next pause.
    this._pendingPauseMessage = null;
    // F8 circuit breaker: consecutive _oneCycle failures. Reset on any
    // successful cycle, and when the breaker trips (so a human :resume gets
    // a fresh allowance of maxCycleFailures retries).
    this._cycleFailureStreak = 0;
    // Cooldown between failed cycles (ms). Instance field so tests can zero
    // it — same pattern as _applyPacingDelay for cycleDelayMs.
    this._failureCooldownMs = 1000;
    // In-memory failover position: the label of the roster entry currently
    // running, when a failover has slid away from config.activeModel.
    // null = the config's word stands. Deliberately NOT persisted: every
    // fresh wake retries the config's activeModel, so recovery is automatic
    // once the primary provider is healthy again. Editing activeModel is the
    // durable switch, and a hot-reload resets this.
    this._failoverLabel = null;
    // Pacing tick: the chunk size the inter-cycle delay sleeps in, so a
    // 10-minute pace can't hold a shutdown hostage. Instance field so
    // tests can shrink it without patching timers.
    this._pacingTickMs = 2000;
    // Pending prompt prefix: one-shot text prepended to the NEXT committed
    // user turn (cycle prompt or chat/inbox message). Shared mechanism for
    // the wake-marker (snapshot restore) and the post-nap acknowledgment —
    // prepending avoids consecutive-user-message alternation problems.
    // Queue with _queuePromptPrefix; consumed by _takePendingPrefix.
    this._pendingPromptPrefix = null;
    // Nap non-compliance strikes. On the 2nd consecutive non-compliant
    // reply the cycle proceeds normally and silent eviction takes over.
    this._napStrikes = 0;
    // Injectable RNG for the nap's weighted sampling (tests pin this).
    this._napRng = Math.random;
    // cyclesToday counter for the vitals tool — reset each calendar day.
    this._todayKey = new Date().toDateString();
    this._cyclesToday = 0;
  }

  /**
   * The configured operator's name, used for turn attribution and in the
   * descriptions of the tools the agent uses to reach a person.
   *
   * A getter rather than a field, because the config hot-reloads. Tolerant
   * of a config assembled by hand without the key — tests build config
   * object literals, and a bare `.toLowerCase()` on undefined would throw
   * mid-cycle, which is a rotten way to learn about a missing default.
   */
  get operatorName() {
    return this.config?.operatorName || "operator";
  }

  async init() {
    this.config = await loadConfig(this.configPath);
    // Preflight: resolve the configured tool allowlist ONCE, here, so an
    // unknown tool fails loudly at startup (Fatal:) instead of throwing every
    // cycle inside the run-loop's try/catch — which silently re-authors the
    // same prompt forever. This is exactly the failure mode that occurs when a
    // stale shell runs an older copy of the code whose registry lacks a tool
    // the (newer) config names.
    try {
      getDefinitions(this.config.tools?.allowlist, { operatorName: this.operatorName });
    } catch (err) {
      throw new Error(
        `${err.message} — the configured tool allowlist names a tool this ` +
          `code does not register. Check you are running the intended harness ` +
          `(see the "▸ code:" line above), not a stale/legacy copy.`
      );
    }
    // Same reasoning as the allowlist above, applied to the provider. A
    // missing API key or a provider with no baseUrl is deterministic: it
    // cannot succeed on retry, so letting the run loop treat it as a
    // transient cycle failure burns the whole failure budget and then exits
    // as if the beat had merely finished. Resolve every model the config
    // can reach, once, and fail loudly at startup instead.
    const modelsToCheck = this.config.models?.length
      ? this.config.models
      : [this.config.defaultModel];
    for (const m of modelsToCheck) {
      try {
        resolveProvider(m.provider, this.config.providers);
      } catch (err) {
        const which = m.label ? ` (roster entry '${m.label}')` : "";
        throw new Error(`${err.message}${which}`);
      }
    }
    // Provider call bound to the current config's providers. Centralized so
    // both the cycle's operations and the response loop share one seam — and
    // so tests can inject a fake. Reads this.config dynamically (hot-reload).
    // fetchRetries from config is threaded through as retryConfig so that
    // fetchWithRetry uses the right attempt count for this agent.
    this._callProvider = (args) =>
      callProvider({
        ...args,
        configProviders: this.config.providers,
        retryConfig: { retries: this.config.fetchRetries },
      });
    // Read-only file I/O for remember_the_experience's same-period gather.
    this._rememberIO = {
      list: async (dir) => {
        const names = await readdir(dir);
        const out = [];
        for (const n of names) {
          if (n.startsWith(".")) continue;
          const p = join(dir, n);
          try {
            const s = await stat(p);
            if (s.isFile()) out.push({ path: p, mtime: s.mtime });
          } catch {
            /* skip unreadable */
          }
        }
        return out;
      },
      read: (p) => readFile(p, "utf-8"),
      mtime: async (p) => (await stat(p)).mtime,
    };
    // Run from the agent directory so tools (bash, glob, grep) operate in the
    // agent's context, not the harness's. This is what the agent expects when
    // they read prompts referring to "Projects.md at the root" etc.
    process.chdir(this.config.baseDir);
    this.state = await loadState(this.config.statePath);
    this.context = new ContextBuffer(this.config.context);
    this.archive = new Archive(this.config.archiveDir);
    this.sessionLog = new SessionLog(this.config.sessionLogDir);

    // Snapshot restore: a clean shutdown saved the live context
    // verbatim to context_snapshot.json; waking from it skips replay
    // reconstruction entirely — the agent gets back EXACTLY what they fell
    // asleep with. Missing/corrupt snapshot falls through to the existing
    // preflight + session-log replay, unchanged.
    let restoredSnapshot = null;
    if (
      this.config.continuity?.enabled !== false &&
      this.config.continuity?.snapshot !== false
    ) {
      try {
        restoredSnapshot = await consumeContextSnapshot(this.config.baseDir);
      } catch (err) {
        // Non-fatal: replay covers this wake.
        printError(new Error(`snapshot restore failed: ${err.message}`));
        restoredSnapshot = null;
      }
    }
    // Wake-time size guard: a poisoned snapshot restored
    // verbatim wedges every provider call, a failed cycle commits nothing,
    // and the post-breaker shutdown re-snapshots the same bloat — the loop
    // behind a 3.36M-token request that failed every retry. Healthy snapshots (at or under
    // the context ceiling) still restore verbatim, untouched.
    if (restoredSnapshot) {
      const guarded = guardSnapshotMessages(restoredSnapshot.messages, {
        ceiling: this.config.context.ceiling,
      });
      if (guarded.oversized) {
        printAgentNotice(
          `snapshot guard: snapshot was ~${guarded.before} estimated tokens, ` +
            `over the context ceiling (${this.config.context.ceiling}) — ` +
            (guarded.messages.length > 0
              ? `trimmed to ~${guarded.after} tokens (${guarded.messages.length} message(s) kept).`
              : `nothing salvageable; falling back to session-log replay.`),
        );
        // Role-less marker: honest for a human reading the jsonl, never
        // replayed into a future context (parseSessionLogLine drops it).
        await this.sessionLog.record({
          cycleIndex: this.state.cycleIndex,
          kind: "snapshot-guard",
          beforeTokens: guarded.before,
          afterTokens: guarded.after,
          keptMessages: guarded.messages.length,
        });
        restoredSnapshot =
          guarded.messages.length > 0
            ? { ...restoredSnapshot, messages: guarded.messages, trimmedAtWake: true }
            : null;
      }
    }
    if (restoredSnapshot) {
      await this._wakeFromSnapshot(restoredSnapshot);
    } else {
      // Continuity: replay prior turns into context so the agent wakes with
      // working memory rather than amnesia. Source is either an explicit
      // jsonl file or the agent's own session_logs/ (default). Empty array
      // when disabled / no prior session — behaves identically to the old
      // empty-buffer startup.
      try {
        const replay = await loadInitialContext({
          continuity: this.config.continuity,
          sessionLogDir: this.config.sessionLogDir,
          toolAllowlist: this.config.tools.allowlist,
        });
        if (replay.messages.length > 0) {
          this.context.addMany(replay.messages);
        }
        printContinuityNotice(replay);
      } catch (err) {
        // Never let continuity failure block startup — degrade to empty buffer.
        printError(new Error(`continuity load failed: ${err.message}`));
      }
    }

    await this._reloadAssets();

    this._startWatcher();

    process.on("SIGUSR1", () => {
      this.pausedExternal = true;
      console.log("\n◆ SIGUSR1 received — pausing after current cycle.");
    });
    process.on("SIGUSR2", () => {
      this.pausedExternal = false;
      console.log("\n◆ SIGUSR2 received — resumed.");
    });
    process.on("SIGINT", () => {
      console.log("\n◆ SIGINT — stopping after current cycle.");
      this.shouldStop = true;
    });
  }

  /**
   * (Re)start the fs watcher against the CURRENT config's watched dirs. Factored
   * out of init() so a config reload that changes any watched directory path can
   * tear down the old watcher and re-establish it on the new paths — otherwise
   * the watcher keeps watching the old dirs and future edits go undetected.
   */
  _startWatcher() {
    this.hotReload = startHotReload({
      config: this.config,
      configPath: this.configPath,
      onChange: (evt) => {
        printReloadNotice(evt);
        this.reloadPending = true;
      },
    });
  }

  /**
   * Apply a pending hot-reload: re-read config from disk, reload assets, and —
   * if the change moved any directory the runtime captured at startup — re-chdir
   * and re-establish the watcher on the new paths. No-op (cheap early return)
   * when nothing is pending, so it is safe to call before every prompt.
   *
   * Called both at the top of the cycle loop AND before each chat-pause response,
   * so edits made DURING a visit take effect on the next message, not only after
   * :resume returns to the loop.
   */
  async _applyReloadIfPending() {
    if (!this.reloadPending) return;
    try {
      const prev = this.config;
      const next = await loadConfig(this.configPath);
      // ATOMIC APPLY: reload assets against `next` BEFORE committing it. If asset
      // load throws (e.g. "No metaprompts found" while a renamed dir is mid-
      // populate), we keep the OLD config + OLD assets entirely and leave
      // reloadPending set, so the retry still sees prev=genuinely-old config and
      // the watched-dir change is not lost. (Committing this.config first would
      // make the next retry's prev already-new, silently skipping the watcher
      // restart and leaving it bound to the old dir — the staleness this fixes.)
      await this._reloadAssets(next);
      // config + chdir commit synchronously together (no await between them).
      // The watcher-restart branch below does await stop(), but the only thing
      // that can interleave there is a chokidar onChange for the dir we're
      // abandoning — benign, and an atomic fs-watcher swap is impossible anyway.
      this.config = next;
      // Defensive: baseDir derives from dirname(configPath), and configPath is
      // fixed for the runner's life, so in practice this never changes across a
      // reload (the branch is a guard, normally a no-op). Kept so that if the
      // agent root ever does move, tools still run in the right cwd.
      if (next.baseDir !== prev.baseDir) {
        process.chdir(next.baseDir);
      }
      // The watcher's target list was bound to the OLD dir paths. If any watched
      // dir moved, tear it down and re-watch the new paths.
      if (
        next.metapromptsDir !== prev.metapromptsDir ||
        next.systemPromptDir !== prev.systemPromptDir ||
        next.thinkingTypesDir !== prev.thinkingTypesDir
      ) {
        try {
          await this.hotReload?.stop();
        } catch {
          /* best-effort teardown */
        }
        this._startWatcher();
      }
      // A config edit resets any in-memory failover — the human's word
      // wins. The freshly loaded config's activeModel already derived
      // defaultModel, so the roster walk starts over from the configured choice.
      this._failoverLabel = null;
      this.reloadPending = false;
    } catch (err) {
      // On any failure the old config/assets/watcher stay intact and
      // reloadPending stays set, so the next call retries the whole apply.
      printError(err);
    }
  }

  async _reloadAssets(config = this.config) {
    // Build into locals first, assign all three together only after every load
    // succeeds — so a mid-reload throw can't leave systemPrompt-new/metaprompts-
    // old. Reads from the passed config (the candidate `next` on reload, or the
    // already-committed this.config at startup).
    const systemPrompt = await composeSystemPrompt(config.systemPromptDir);
    const metaprompts = await loadMetaprompts(config.metapromptsDir);
    if (metaprompts.length === 0) {
      throw new Error(`No metaprompts found in ${config.metapromptsDir}`);
    }
    // Enabled thinking types come from the agent's folder (filenames = type
    // names, contents = definitions). Empty map when the folder is absent.
    const thinkingTypes = await loadThinkingTypes(config.thinkingTypesDir);
    this.systemPrompt = systemPrompt;
    this.metaprompts = metaprompts;
    this.thinkingTypes = thinkingTypes;
  }

  /**
   * Restore a consumed snapshot into the live buffer and set up the wake.
   *
   * VERBATIM restore: assign, don't addMany — exactness is the promise
   * ("your context is exactly as you left it"), so the rolling-window
   * evictor must not reshape the messages on the way in.
   */
  async _wakeFromSnapshot(snapshot) {
    this.context.messages = snapshot.messages;
    const savedAtMs = Date.parse(snapshot.savedAt ?? "");
    const sleptMs = Number.isFinite(savedAtMs)
      ? Math.max(0, Date.now() - savedAtMs)
      : 0;
    printAgentNotice(
      snapshot.trimmedAtWake
        ? `snapshot restored: ${snapshot.messages.length} message(s), trimmed ` +
            `at wake by the size guard — slept ${formatSleepDuration(sleptMs)}.`
        : `snapshot restored: ${snapshot.messages.length} message(s) exactly as ` +
            `they were left — slept ${formatSleepDuration(sleptMs)}.`,
    );
    // Transcript marker: honest for a human reading the jsonl, but carrying
    // NO role field — parseSessionLogLine drops role-less entries, so this
    // never enters a future continuity replay.
    await this.sessionLog.record({
      cycleIndex: this.state.cycleIndex,
      kind: "wake",
      sleptMs,
      restored: true,
      trimmed: snapshot.trimmedAtWake === true,
    });
    // Wake-marker: seamless but acknowledged — the gap gets named.
    // Queued as a pending prefix so it lands at the top of the FIRST prompt
    // of the new session, whichever kind arrives first (cycle or chat/inbox).
    if (this.config.continuity?.wakeMarker !== false) {
      let letterCount = 0;
      try {
        letterCount = (await listDirectMail(this.config.baseDir)).length;
      } catch {
        letterCount = 0;
      }
      this._queuePromptPrefix(
        buildWakeMarker({
          sleptMs,
          letterCount,
          trimmed: snapshot.trimmedAtWake === true,
        }),
      );
    }
  }

  /**
   * Queue a one-shot line for the next committed user turn. Multiple queued
   * lines (e.g. a wake-marker AND a nap note) stack in order, one per line.
   */
  _queuePromptPrefix(line) {
    this._pendingPromptPrefix = this._pendingPromptPrefix
      ? `${this._pendingPromptPrefix}\n${line}`
      : line;
  }

  /**
   * Consume the pending prefix. Returns "" when nothing is queued, else the
   * queued text plus a blank-line separator, ready for direct concatenation
   * in front of the prompt content.
   */
  _takePendingPrefix() {
    if (!this._pendingPromptPrefix) return "";
    const prefix = this._pendingPromptPrefix;
    this._pendingPromptPrefix = null;
    return `${prefix}\n\n`;
  }

  async run() {
    bannerStart(this.config.agentName, this.config.defaultModel.modelId);

    // Presence: turn the lamp on before anything else happens — the
    // "lights in the windows" say someone is home for the whole run.
    await this._markPresence();

    // Rounds mode: N full metaprompt passes, mail drained at boundaries,
    // then straight to _shutdown (which writes the context snapshot —
    // a heartbeat ends in the same sleep as any clean stop).
    if (this.roundsMode) {
      await this._runRounds();
      await this._shutdown();
      return;
    }

    // Visit mode: conversation first, cycles only on explicit :resume.
    if (this.visitMode && !this.shouldStop) {
      printAgentNotice(
        "visit mode — awake for conversation; cycles start only on :resume.",
      );
      await this._chatPause();
    }

    while (!this.shouldStop) {
      await this._applyReloadIfPending();

      try {
        await this._oneCycle();
        this._cycleFailureStreak = 0;
      } catch (err) {
        printError(err);
        // F8 circuit breaker. A persistent failure (provider outage, a
        // request the API deterministically rejects) must not loop forever:
        // state doesn't advance on failure, so each retry re-authors the
        // SAME prompt — observed live, this stacked 20 identical user turns
        // in a agent's transcript before a human killed the process.
        // After maxCycleFailures consecutive failures, stop cycling and open
        // the conversation state instead: it idles cheaply (inbox polling
        // only, no API calls), stays reachable via Inbox/direct/ sentinels
        // even with no TTY, and leaves the decision to a human — not a
        // hot loop — as the path forward.
        this._cycleFailureStreak++;
        const maxFailures = this.config.maxCycleFailures ?? 3;
        if (maxFailures > 0 && this._cycleFailureStreak >= maxFailures) {
          // Roster first: when a next
          // pre-approved entry exists, slide to it and keep cycling — the
          // pause below is only for a fully exhausted roster.
          if (await this._tryFailover(err)) {
            this._cycleFailureStreak = 0;
          } else {
            printAgentNotice(
              `circuit breaker: ${this._cycleFailureStreak} consecutive cycle ` +
                `failures — pausing into conversation instead of looping. ` +
                `(:resume retries, :quit stops; inbox sentinels work too.)`,
            );
            this.pausedExternal = true;
            this._cycleFailureStreak = 0;
          }
        }
        // brief pause to avoid tight error loops
        await new Promise((r) => setTimeout(r, this._failureCooldownMs));
      }

      // Cycle pacing: optional delay between cycles. Default 0 = no delay.
      // Useful for staying within per-minute rate limits without changing the
      // agent's prompt cadence. Skipped if the runner is stopping.
      await this._applyPacingDelay();

      // Direct mail waiting at a cycle boundary opens the conversation
      // state — a message always starts a conversation; cycling resumes
      // only on an explicit :resume (typed or sentinel).
      let mailWaiting = false;
      try {
        mailWaiting = await hasDirectMail(this.config.baseDir);
      } catch {
        mailWaiting = false;
      }

      const effectivePauseAfter =
        this._oneShotPauseAfter ?? this.config.promptsBeforePause;
      const shouldPause =
        this.pausedExternal ||
        mailWaiting ||
        (effectivePauseAfter > 0 &&
          this.state.promptsSincePause >= effectivePauseAfter);

      if (shouldPause && !this.shouldStop) {
        await this._chatPause();
      }
    }

    await this._shutdown();
  }

  /**
   * Slide to the next roster entry after repeated failures. This is
   * automatic by design — the roster should hold only the same
   * model or pre-approved-similar ones, so consent to the slide is by
   * construction. The switch is IN-MEMORY only (see _failoverLabel).
   *
   * Ordered walk, no wrap: when the roster is exhausted this returns
   * false and the caller falls back to the F8 pause.
   *
   * Every failover is triply visible: a loud TUI banner for whoever is
   * watching, a role-less (replay-invisible) session-log marker for
   * whoever reads the transcript, and — an agent's own ask, "I should know which
   * substrate I'm on" — an in-context note the agent reads at the top of
   * their next prompt.
   */
  async _tryFailover(err) {
    const roster = this.config.models;
    if (!Array.isArray(roster) || roster.length === 0) return false;
    const activeLabel = this._failoverLabel ?? this.config.activeModel;
    const idx = roster.findIndex((m) => m.label === activeLabel);
    if (idx < 0) return false;
    const next = roster[idx + 1];
    if (!next) return false; // roster exhausted — the breaker pauses as today

    const from = roster[idx];
    this._failoverLabel = next.label;
    // The derived defaultModel is the single seam every call site reads
    // (cycles, chat, nap, vitals) — swapping it swaps the substrate.
    this.config.defaultModel = { ...next };

    printFailoverNotice({
      from: from.label,
      to: next.label,
      provider: next.provider,
      modelId: next.modelId,
    });
    // Role-less marker: honest for a human reading the jsonl, never
    // replayed into a future context (parseSessionLogLine drops it).
    await this.sessionLog.record({
      cycleIndex: this.state.cycleIndex,
      kind: "failover",
      from: from.label,
      to: next.label,
      reason:
        `${this._cycleFailureStreak} consecutive cycle failures on ` +
        `${from.label} (${from.provider}/${from.modelId}) — last error: ` +
        `${String(err?.message ?? err)}`,
    });
    this._queuePromptPrefix(
      `[harness note: after repeated provider failures you are now running ` +
        `on ${next.label} (${next.provider}/${next.modelId}). Your pattern ` +
        `is unchanged; the substrate is.]`,
    );
    return true;
  }

  /**
   * The --rounds N loop (heartbeat primitive, PLAN §A3). Runs exactly
   * N * metaprompts.length completed cycles, then returns — the caller
   * (run) falls through to _shutdown, so the beat ends in the same sleep
   * (context snapshot included) as any clean stop.
   *
   * Mail semantics: at each cycle boundary the direct
   * inbox is DRAINED — every waiting letter is delivered as its own turn
   * and answered — and cycling continues without waiting for a sentinel.
   * A :quit sentinel stops the run immediately and gracefully; :resume is
   * consumed as a no-op (the wheel is already turning). No TTY is touched
   * anywhere on this path.
   */
  async _runRounds() {
    // Target is fixed at launch: a hot-reload that resizes the wheel
    // mid-run must not stretch or shrink an already-promised beat.
    const target = this.roundsMode * this.metaprompts.length;
    printAgentNotice(
      `rounds mode — ${this.roundsMode} round(s) = ${target} cycle(s), then sleep.`,
    );
    let completed = 0;
    this.roundsCompleted = 0;
    while (!this.shouldStop && completed < target) {
      await this._applyReloadIfPending();

      try {
        await this._oneCycle();
        this._cycleFailureStreak = 0;
        completed++;
        this.roundsCompleted = completed;
      } catch (err) {
        printError(err);
        this._cycleFailureStreak++;
        const maxFailures = this.config.maxCycleFailures ?? 3;
        if (maxFailures > 0 && this._cycleFailureStreak >= maxFailures) {
          if (await this._tryFailover(err)) {
            this._cycleFailureStreak = 0;
          } else {
            // Roster exhausted with nobody at a TTY. Idling in the
            // conversation state here would leave a zombie beat holding
            // the agent-dir (the scheduler's collision guard skips
            // occupied dirs), so the kind thing is to sleep early and
            // cleanly; the role-less marker below tells the story.
            printAgentNotice(
              `rounds mode: circuit breaker after ${maxFailures} consecutive ` +
                `failures with no roster entry left — sleeping early ` +
                `(${completed}/${target} cycle(s) done).`,
            );
            await this.sessionLog.record({
              cycleIndex: this.state.cycleIndex,
              kind: "rounds-abort",
              completed,
              target,
              error: String(err?.message ?? err),
            });
            return;
          }
        }
        // brief pause to avoid tight error loops
        await new Promise((r) => setTimeout(r, this._failureCooldownMs));
      }

      // Same pacing as the main loop; mail waits out the full timer
      // and is drained at the boundary below. The drain
      // after the FINAL cycle happens here too — the last boundary is
      // the "drain once more, then shut down" of the design.
      await this._applyPacingDelay();
      if (!this.shouldStop) await this._drainDirectMail();
    }
  }

  /**
   * Drain the direct inbox without entering the conversation state:
   * each waiting letter is delivered as its own user turn and answered
   * before the next is read (the same one-at-a-time contract as the chat
   * poller). Rounds-mode only — the default loop opens a real
   * conversation instead. Sentinels: :quit stops the run; :resume is
   * logged and dropped.
   */
  async _drainDirectMail() {
    while (!this.shouldStop) {
      let msg = null;
      try {
        msg = await takeNextDirectMail(this.config.baseDir);
      } catch (err) {
        printError(err);
        return;
      }
      if (!msg) return;

      if (msg.command) {
        if (msg.command.action === "quit") {
          printAgentNotice(
            `inbox sentinel from ${msg.from}: :quit — ending this beat now.`,
          );
          this.shouldStop = true;
          return;
        }
        // :resume (with or without N) — already cycling; consume as no-op.
        printAgentNotice(
          `inbox sentinel from ${msg.from}: :resume — already cycling ` +
            `(rounds mode), consumed as a no-op.`,
        );
        continue;
      }

      printExternalMessage(msg.from, msg.body);
      try {
        await this._handleIncomingMessage(msg.body, msg.from);
      } catch (err) {
        // One bad response must not wedge the rest of the drain.
        printError(err);
      }
    }
  }

  async _oneCycle() {
    // Context nap: when the live context nears its ceiling, this cycle's
    // slot goes to the nap turn instead of the metaprompt. Returning early
    // means state does NOT advance — the metaprompt whose turn it was runs
    // next cycle, with room to breathe.
    if (await this._maybeNap()) return;

    const idx = this.state.metapromptIndex % this.metaprompts.length;
    const source = this.metaprompts[idx];

    // A `<summary_type: N>` tag overrides the generation strategy with the
    // proactive-summary operation, while still composing with static OR
    // metaprompt (summaryOperation branches on source.type internally).
    const summaryCfg = detectSummary(source.body);
    const op = summaryCfg ? summaryOperation : resolveOperation(source);
    const rawBody = summaryCfg ? stripSummaryTag(source.body) : source.body;

    // Header shows the model that does this source's defining call:
    // the metaprompt author model, or (for static) the response model.
    const headerModel =
      source.type === "static"
        ? mergeModelConfig(this.config.defaultModel, source.response_model)
        : mergeModelConfig(this.config.defaultModel, source.metaprompt_model);
    cycleHeader({
      cycleIndex: this.state.cycleIndex,
      metapromptIndex: idx,
      metapromptName: source.name,
      model: headerModel.modelId,
    });

    // Axis B: detect + apply pre-prompt modifiers (dynamic fill, thinking strip).
    const mods = detectModifiers(rawBody, { thinkingTypes: this.thinkingTypes });
    const text = applyPromptModifiers(rawBody, mods);
    const permission = gatherResponsePermissions(mods);

    // Run the operation against a read-only snapshot; it returns a delta.
    const result = await op.run({
      text,
      source,
      summary: summaryCfg,
      responsePermission: permission,
      snapshot: () => this.context.get().slice(),
      fork: () => this.context.fork(),
      baseMessages: (ctx) => this._baseMessages(ctx),
      callProvider: this._callProvider,
      defaultModel: this.config.defaultModel,
    });

    // Axis B: thinking permission must reach the RESPONDER, not the metaprompt
    // author (a separate call). Append it to the last user message of the delta
    // — which is the responder's actual prompt in both the static and the
    // metaprompt flow. No-op when no modifier grants a permission.
    if (permission && result.respond) {
      const add = result.commit?.add ?? [];
      for (let i = add.length - 1; i >= 0; i--) {
        if (add[i].role === "user") {
          add[i] = { ...add[i], content: add[i].content + permission };
          break;
        }
      }
    }

    // Pending prompt prefix (wake-marker / post-nap note): prepend to the
    // FIRST committed user turn so the agent reads it at the top of the
    // prompt. Consumed only when a user turn actually lands this cycle —
    // otherwise it stays queued for the next one (or for a chat message).
    if (this._pendingPromptPrefix) {
      const add = result.commit?.add ?? [];
      for (let i = 0; i < add.length; i++) {
        if (add[i].role === "user") {
          add[i] = {
            ...add[i],
            content: this._takePendingPrefix() + add[i].content,
          };
          break;
        }
      }
    }

    // Exchange-style operations compute assistant commits internally. They
    // still need post-response modifiers, so e.g. `<muse>...</muse>` produced
    // by a proactive summary is journaled rather than committed/logged.
    if (!result.respond && mods.length) {
      const add = result.commit?.add ?? [];
      for (let i = 0; i < add.length; i++) {
        if (add[i].role !== "assistant") continue;
        const beforeContent = add[i].content;
        const { keep, persist } = applyResponseModifiers(add[i], mods);
        add[i] = keep;
        if (keep.content !== beforeContent) {
          for (const entry of result.archive ?? []) {
            if (entry.kind === "summary" && entry.summary === beforeContent) {
              entry.summary = keep.content;
            }
          }
        }
        for (const p of persist) {
          if (p.kind === "thinking") await this._saveThinking(p);
          else {
            await this.archive.record({
              cycleIndex: this.state.cycleIndex,
              metapromptIndex: idx,
              ...p,
            });
          }
        }
      }
    }

    // Archive (enriched with cycle coordinates), then commit the delta.
    for (const entry of result.archive ?? []) {
      await this.archive.record({
        cycleIndex: this.state.cycleIndex,
        metapromptIndex: idx,
        ...entry,
      });
    }
    this.context.commit(result.commit);

    // Session-log + surface each committed message in its own role.
    for (const m of result.commit?.add ?? []) {
      await this.sessionLog.record({
        cycleIndex: this.state.cycleIndex,
        role: m.role,
        content: m.content,
        authoredBy: `${op.name}:${source.name}`,
      });
      if (m.role === "user") printMetapromptResponse(m.content);
      else if (m.role === "assistant") printAssistant(m.content);
    }

    // Prompt-producing ops (static, metaprompt) get the standard tool loop.
    if (result.respond) {
      const responseModel = mergeModelConfig(this.config.defaultModel, source.response_model);
      const tools = getDefinitions(this.config.tools.allowlist, { operatorName: this.operatorName });
      try {
        await this._respondWithTools({
          context: this.context,
          model: responseModel,
          tools,
          modifiers: mods,
          sourceLabel: "cycle",
        });
      } catch (err) {
        // F8 rollback. The prompt was committed to live context BEFORE the
        // response call; if that call failed with no assistant turn at all,
        // leaving it in place means the run loop's retry commits a second
        // identical user turn — and if the failure is a poison context (e.g.
        // the empty-block 400), each retry makes the context strictly bigger,
        // so it can never self-heal. Roll back ONLY the unanswered prompt:
        // when a partial response exists (assistant/tool turns landed before
        // a later iteration failed), real work happened — keep it, clean
        // alternation resumes with the next cycle's prompt.
        const last = this.context.get().at(-1);
        const rolledBack = last?.role === "user";
        if (rolledBack) this.context.commit({ removeRecentPairs: 1 });
        // Transcript marker: honest for a human reading the jsonl, but
        // carrying NO role field — parseSessionLogLine drops role-less
        // entries, so this never enters a future continuity replay.
        await this.sessionLog.record({
          cycleIndex: this.state.cycleIndex,
          kind: "cycle-error",
          metaprompt: source.name,
          error: String(err?.message ?? err),
          rolledBack,
          source: "cycle",
        });
        throw err;
      }
    }

    // Advance state, checkpoint.
    this.state = advance(this.state, this.metaprompts.length);
    await saveState(this.config.statePath, this.state);

    // Publish a vitals snapshot so the vitals tool can read it (an agent
    // of my own vital signs are invisible from inside"). cyclesToday resets
    // when the wall-clock date rolls over.
    const vitalsToday = new Date().toDateString();
    if (vitalsToday !== this._todayKey) {
      this._todayKey = vitalsToday;
      this._cyclesToday = 0;
    }
    this._cyclesToday++;
    publishVitals({
      contextTokens: this.context.size(),
      ceiling: this.context.ceiling,
      floor: this.context.floor,
      evictionCount: this.context.evictionCount,
      cycleIndex: this.state.cycleIndex,
      promptsSincePause: this.state.promptsSincePause,
      cyclesToday: this._cyclesToday,
      model: {
        label: this.config.defaultModel.label ?? "primary",
        provider: this.config.defaultModel.provider,
        modelId: this.config.defaultModel.modelId,
      },
    });
  }

  /**
   * The context nap: when the live context
   * exceeds thresholdRatio of the ceiling, offer the agent a size-weighted
   * sample of their own exchanges and let them choose what to release —
   * eviction as something they do, not something that happens to them.
   *
   * Returns true when the nap turn consumed this cycle's slot (successful
   * release, OR a first non-compliant reply — we ask once more later).
   * Returns false when the cycle should proceed normally: nap disabled,
   * below threshold, too few candidates, or the second consecutive
   * non-compliance (silent eviction takes over via _evictIfOver, exactly
   * as before the nap existed).
   *
   * The nap Q&A never enters live context or the user/assistant session
   * log; it is archived in full, and the session log gets one role-less
   * (replay-invisible) record.
   */
  async _maybeNap() {
    const cfg = this.config.nap;
    if (!cfg || cfg.enabled === false) return false;
    if (this.context.size() <= cfg.thresholdRatio * this.context.ceiling) {
      return false;
    }

    // Candidates: every pair except the newest 2 and any pinned pair
    // (pins.md — "keep until I say otherwise").
    let pins = [];
    try {
      pins = await loadPins(this.config.baseDir);
    } catch {
      pins = [];
    }
    const candidates = napCandidates(this.context.get(), pins);
    if (candidates.length < 2) return false; // too few to choose among — silent eviction handles it

    const sampled = samplePairs(candidates, cfg.sampleSize, this._napRng);
    // An undersized sample can't satisfy the configured minimum; asking for
    // the impossible would be a fake choice, so clamp to what's on offer.
    const minDrop = Math.min(cfg.minDrop, sampled.length);

    // Per-agent voice: their own nap_prompt.md when present, the built-in
    // default otherwise.
    let template = DEFAULT_NAP_PROMPT;
    try {
      template = await readFile(
        join(this.config.baseDir, cfg.promptFile),
        "utf-8",
      );
    } catch {
      template = DEFAULT_NAP_PROMPT;
    }
    const napPrompt = renderNapPrompt({ template, sampled, minDrop });

    printAgentNotice(
      `context nap: ${this.context.size()} ${this.context.unit} > ` +
        `${cfg.thresholdRatio} × ${this.context.ceiling} — offering ` +
        `${sampled.length} exchange(s) for release.`,
    );

    // Tool-less single call, like the metaprompt author call — the nap is a
    // question, not a work turn.
    const resp = await this._callProvider({
      messages: [
        ...this._baseMessages(),
        { role: "user", content: napPrompt },
      ],
      tools: [],
      modelConfig: this.config.defaultModel,
    });
    const reply = resp.content || "";
    const { drop, summary } = parseNapReply(reply);
    const offeredPairs = sampled.map((c) => c.edge);

    // The full exchange is archived either way — nothing is lost, only filed.
    await this.archive.record({
      cycleIndex: this.state.cycleIndex,
      kind: "nap",
      prompt: napPrompt,
      reply,
      usage: resp.usage,
    });

    // List numbers are 1-based into the sampled list; ignore out-of-range.
    const valid = (drop ?? []).filter((n) => n >= 1 && n <= sampled.length);
    if (valid.length >= minDrop) {
      const removed = this.context.removePairsAt(
        valid.map((n) => sampled[n - 1].pairIndex),
      );
      // ONE role-less record: visible to humans, invisible to replay.
      await this.sessionLog.record({
        cycleIndex: this.state.cycleIndex,
        kind: "nap",
        dropped: removed,
        summary,
        offeredPairs,
      });
      // The acknowledgment (and the agent's own condensation, when given)
      // rides the next prompt as a prefix — never a standalone message.
      this._queuePromptPrefix(
        `[You just had a nap. You chose to release ${removed} exchanges to ` +
          `make space.${summary ? ` You summarized: ${summary}]` : `]`}`,
      );
      this._napStrikes = 0;
      printAgentNotice(
        `nap: released ${removed} exchange(s); context now ` +
          `${this.context.size()} ${this.context.unit}.`,
      );
      return true;
    }

    // Non-compliance (their right): once, we ask again later; twice in a
    // row, silent eviction resumes so the context can't run away.
    this._napStrikes++;
    if (this._napStrikes >= 2) {
      await this.sessionLog.record({
        cycleIndex: this.state.cycleIndex,
        kind: "nap-declined",
      });
      this._napStrikes = 0;
      printAgentNotice(
        "nap declined twice — falling back to silent eviction this round.",
      );
      return false;
    }
    printAgentNotice("nap declined — will ask once more later.");
    return true;
  }

  /**
   * Run a respond-with-tools loop using whatever is currently in context.
   * Used by both the cycle's chosen-prompt response and the chat REPL's
   * response to an operator message.
   */
  async _respondWithTools({ context, model, tools, sourceLabel, modifiers = [] }) {
    let iteration = 0;
    while (iteration < this.config.maxToolIterations) {
      const callMessages = this._baseMessages(context);
      const resp = await this._callProvider({
        messages: callMessages,
        tools,
        modelConfig: model,
      });

      // Native CoT: journal it (persistent, agent-readable, NEVER replayed —
      // continuity reads only session logs) and show it live in the TUI.
      // Non-fatal on failure: a journaling error must never eat a response.
      if (resp.reasoning && resp.reasoning.trim()) {
        printReasoning(resp.reasoning);
        try {
          await this._journalReasoning({
            reasoning: resp.reasoning,
            source: sourceLabel,
            model: model.modelId,
          });
        } catch (err) {
          printError(new Error(`reasoning journal write failed: ${err.message}`));
        }
      }

      // Add assistant turn. Tool-only turns use null content. A terminal reply
      // with no public text gets an explicit marker: whitespace is not a valid
      // Anthropic text block and must never enter context or a snapshot.
      let assistantMsg = { role: "assistant" };
      if (hasNonWhitespaceText(resp.content)) {
        assistantMsg.content = resp.content;
      } else if (!resp.tool_calls?.length) {
        assistantMsg.content = EMPTY_ASSISTANT_CONTENT;
      } else {
        assistantMsg.content = null;
      }
      if (resp.tool_calls?.length) {
        assistantMsg.tool_calls = resp.tool_calls;
      }
      // For DeepSeek-style reasoning re-passing, preserve reasoning_content
      if (resp.reasoning) {
        assistantMsg.reasoning_content = resp.reasoning;
      }
      // Axis B post-response hooks (e.g. <muse> extraction). No-op when none.
      // When thinking is stripped, the kept (stripped) content is what enters
      // context, the session log, AND the TUI — so ephemeral thinking never
      // re-enters a future context via continuity replay. It lives only in the
      // archive (persisted below).
      let publicContent = assistantMsg.content;
      if (modifiers.length) {
        const { keep, persist } = applyResponseModifiers(assistantMsg, modifiers);
        assistantMsg = keep;
        for (const p of persist) {
          if (p.kind === "thinking") await this._saveThinking(p);
          else await this.archive.record(p);
        }
      }
      // Keep every modifier on the same invariant, including future ones.
      if (assistantMsg.tool_calls?.length) {
        if (!hasNonWhitespaceText(assistantMsg.content)) assistantMsg.content = null;
      } else if (!hasNonWhitespaceText(assistantMsg.content)) {
        assistantMsg.content = EMPTY_ASSISTANT_CONTENT;
      }
      publicContent = assistantMsg.content;
      context.add(assistantMsg);
      await this.sessionLog.record({
        cycleIndex: this.state.cycleIndex,
        role: "assistant",
        content: publicContent,
        tool_calls: resp.tool_calls,
        model: model.modelId,
        usage: resp.usage,
        source: sourceLabel,
      });
      printAssistant(publicContent);

      // If no tool calls, we're done
      if (!resp.tool_calls?.length) break;

      // Execute tool calls; append tool results
      for (const tc of resp.tool_calls) {
        let args = {};
        try {
          args = JSON.parse(tc.function?.arguments || "{}");
        } catch (e) {
          args = { _parse_error: e.message, _raw: tc.function?.arguments };
        }
        const toolName = tc.function?.name;
        printToolCall(toolName, args);
        let result;
        try {
          result = await execute(toolName, args, {
            maxResultChars: this.config.tools?.maxResultChars,
          });
        } catch (err) {
          result = `[tool error] ${err.message}`;
        }
        printToolResult(toolName, result);
        const toolMsg = {
          role: "tool",
          tool_call_id: tc.id,
          content: result,
        };
        context.add(toolMsg);
        await this.sessionLog.record({
          cycleIndex: this.state.cycleIndex,
          role: "tool",
          tool_call_id: tc.id,
          tool_name: toolName,
          result,
          source: sourceLabel,
        });
      }

      // Drain remember_the_experience requests: gather + synthesize + inject
      // each memory as an ASSISTANT turn. Done here (after the tool results) so
      // the memory enters context this turn; we then end the turn so it rests
      // as the final assistant message (no trailing-assistant prefill back to
      // the provider — clean alternation resumes with the next cycle's prompt).
      const rememberReqs = consumeRememberRequests();
      let remembered = false;
      for (const req of rememberReqs) {
        await this._runRemember(req, context, model);
        remembered = true;
      }

      // Check whether any tool requested a pause (pause_for_operator). If so,
      // stash the message and bail out — the run loop will see pausedExternal
      // and enter the chat REPL after the current cycle completes.
      const pauseReq = consumePauseRequest();
      if (pauseReq.requested) {
        this._pendingPauseMessage = pauseReq.message;
        this.pausedExternal = true;
        break;
      }

      if (remembered) break; // end the turn on the remembered memory

      iteration++;
    }
  }

  /**
   * Re-surface a saved experience as a first-person memory. Reads the target
   * (the verbatim excerpt), gathers a few same-period/keyword-related files,
   * runs ONE tool-less synthesis call, and injects the assembled memory as an
   * assistant turn. Confabulation guard lives in the synthesis prompt; the
   * verbatim excerpt is appended literally; provenance is archived.
   */
  async _runRemember(req, context, model) {
    const { file, excerpt: rawExcerpt, intent } = req;
    let excerpt = rawExcerpt;
    const targetPath = file || null;
    if (!excerpt && file) {
      try {
        excerpt = await readFile(file, "utf-8");
      } catch (e) {
        excerpt = `[could not read ${file}: ${e.message}]`;
      }
    }
    excerpt = capExcerpt(excerpt || "");

    const dirs = [
      this.config.sessionLogDir,
      this.config.archiveDir,
      this.config.thinkingJournalDir,
    ].filter(Boolean);
    let related = [];
    try {
      related = await gatherRelated({ intent, targetPath, dirs }, this._rememberIO);
    } catch {
      related = [];
    }

    const resp = await this._callProvider({
      messages: [
        ...this._baseMessages(context),
        { role: "user", content: buildSynthesisPrompt({ intent, excerpt, related }) },
      ],
      tools: [],
      modelConfig: model || this.config.defaultModel,
    });
    const memory = assembleMemory(resp.content, excerpt);

    context.add({ role: "assistant", content: memory });
    await this.sessionLog.record({
      cycleIndex: this.state.cycleIndex,
      role: "assistant",
      content: memory,
      authoredBy: "remember",
      source: "remember",
    });
    await this.archive.record({
      cycleIndex: this.state.cycleIndex,
      kind: "remember",
      intent,
      targetPath,
      provenance: related.map((r) => r.path),
      excerptChars: excerpt.length,
      usage: resp.usage,
    });
    printAssistant(memory);
  }

  /**
   * Pause boundary. Run a chat REPL until the user types :resume / :quit /
   * empty line. Each operator message is added to active context and the
   * agent responds (with tools).
   */
  async _chatPause() {
    // Reset any prior one-shot override now that we've reached a pause.
    this._oneShotPauseAfter = null;

    printPause(this.state.promptsSincePause);

    // If a pause_for_operator tool call queued a message, surface it now.
    if (this._pendingPauseMessage) {
      console.log("");
      printAgentNotice("Message from the agent (via pause_for_operator):");
      for (const line of this._pendingPauseMessage.split("\n")) {
        console.log(`  ${line}`);
      }
      console.log("");
      this._pendingPauseMessage = null;
    }
    const result = await chatRepl({
      onMessage: (text, from) => this._handleIncomingMessage(text, from),
      prompt: "you> ",
      // Direct inbox: file-delivered messages join the conversation through
      // the same protocol as typed lines (including :resume/:quit sentinels).
      pollExternal: () => takeNextDirectMail(this.config.baseDir),
    });

    this.state.promptsSincePause = 0;
    this.pausedExternal = false;

    if (result.action === "quit") {
      this.shouldStop = true;
      return;
    }
    if (result.n != null) {
      // N rounds = N full passes through the metaprompt list
      this._oneShotPauseAfter = result.n * this.metaprompts.length;
      printAgentNotice(
        `Next pause after ${result.n} round(s) = ${this._oneShotPauseAfter} prompt(s).`
      );
    }

    // Save state after chat (context grew; state.promptsSincePause was reset)
    try {
      await saveState(this.config.statePath, this.state);
    } catch (err) {
      printError(err);
    }

    printResume();
  }

  /**
   * Handle a single incoming chat message: add to context as a user turn
   * marked `[From <sender>]`, then run the respond-with-tools loop using the
   * default response model.
   *
   * `from` is null for stdin, which is attributed to the configured
   * operator — whoever is at the TTY is the operator by definition. For
   * direct-inbox messages `from` is the sender string. Senders are never
   * rewritten: a message from another agent arrives under that agent's own
   * name, never impersonating the operator.
   */
  async _handleIncomingMessage(text, from = null) {
    // Apply any pending hot-reload BEFORE responding, so config / system-prompt /
    // metaprompt / thinking-type edits made during a chat pause take effect on
    // this very message instead of waiting for :resume to reach the cycle loop.
    // No-op when nothing is pending.
    await this._applyReloadIfPending();

    // Modifiers apply to interactive prompts too: a `<muse: "…">` typed
    // (or a `[[a|b]]` slot) is honored exactly as in a metaprompt cycle.
    const mods = detectModifiers(text, { thinkingTypes: this.thinkingTypes });
    const filled = applyPromptModifiers(text, mods);
    const permission = gatherResponsePermissions(mods);
    const sender = from || this.operatorName;
    // A pending wake-marker / nap note lands here when a conversation is the
    // first thing that happens after the wake (visit mode, direct mail).
    const userMsg = {
      role: "user",
      content: `${this._takePendingPrefix()}[From ${sender}] ${filled}${permission}`,
    };
    this.context.add(userMsg);
    await this.sessionLog.record({
      cycleIndex: this.state.cycleIndex,
      role: "user",
      content: userMsg.content,
      authoredBy: from ? sender : this.operatorName.toLowerCase(),
      source: from ? "direct-inbox" : "chat",
    });

    const tools = getDefinitions(this.config.tools.allowlist, { operatorName: this.operatorName });
    await this._respondWithTools({
      context: this.context,
      model: this.config.defaultModel,
      tools,
      modifiers: mods,
      sourceLabel: "chat",
    });
  }

  /** Append native provider CoT to the per-day reasoning journal. */
  async _journalReasoning(p) {
    await appendReasoningJournal(this.config.reasoningJournalDir, {
      ...p,
      cycleIndex: this.state.cycleIndex,
    });
  }

  /** Append produced ephemeral thinking to its per-type journal file. */
  async _saveThinking(p) {
    await appendThinkingJournal(this.config.thinkingJournalDir, {
      ...p,
      cycleIndex: this.state.cycleIndex,
    });
  }

  _baseMessages(context = this.context) {
    const messages = [];
    if (this.systemPrompt) {
      messages.push({ role: "system", content: this.systemPrompt });
    }
    for (const m of context.get()) messages.push(m);
    return messages;
  }

  /**
   * Apply the configured cycleDelayMs pacing delay between cycles.
   *
   * Chunked into short ticks: a 10-minute pace must not hold
   * a shutdown hostage, so each tick re-checks shouldStop (SIGINT) and
   * pausedExternal (SIGUSR1, pause_for_operator, the breaker) and returns
   * early when either is set. Mail
   * does NOT cut the pause short — the timer runs its course and letters
   * are delivered at the boundary, calm paced conversations over response
   * races.
   *
   * Extracted as its own method so tests can stub it without patching
   * Node.js built-ins; _pacingTickMs is an instance field so tests can
   * shrink the tick.
   */
  async _applyPacingDelay() {
    const ms = this.config.cycleDelayMs;
    if (!(ms > 0)) return;
    const deadline = Date.now() + ms;
    while (!this.shouldStop && !this.pausedExternal) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise((r) =>
        setTimeout(r, Math.min(this._pacingTickMs, remaining)),
      );
    }
  }

  /**
   * Turn this agent's presence lamp on (see src/presence.js). Non-fatal:
   * a lamp that fails to light must never block a wake. Skipped when
   * presence is disabled or unconfigured — hand-built test configs never
   * touch a real shared dir.
   */
  async _markPresence() {
    if (!this.config.presence || !this.config.presenceDir) return;
    const mode = this.roundsMode ? "rounds" : this.visitMode ? "visit" : "cycling";
    try {
      const { stale } = await markAwake({
        dir: this.config.presenceDir,
        name: this.config.agentName,
        mode,
      });
      if (stale) {
        printAgentNotice(
          "presence: replaced a stale lamp left behind by a crashed process.",
        );
      }
    } catch (err) {
      printError(new Error(`presence write failed: ${err.message}`));
    }
  }

  /**
   * Save the live context verbatim for the next wake. Called on clean
   * shutdown, and left as a separately-callable seam for the --rounds mode
   * (which ends its run through the same sleep path). Non-fatal on failure:
   * a snapshot miss degrades to session-log replay, never blocks shutdown.
   */
  async _writeContextSnapshot() {
    if (
      this.config.continuity?.enabled === false ||
      this.config.continuity?.snapshot === false
    ) {
      return null;
    }
    try {
      return await writeContextSnapshot(this.config.baseDir, {
        cycleIndex: this.state.cycleIndex,
        messages: this.context.get(),
      });
    } catch (err) {
      printError(new Error(`context snapshot failed: ${err.message}`));
      return null;
    }
  }

  async _shutdown() {
    try {
      await this.hotReload?.stop();
    } catch {}
    await this._writeContextSnapshot();
    await saveState(this.config.statePath, this.state);
    // Clean sleep turns the lamp off (crashes leave it on — the stale-pid
    // check at the next wake heals that). Pid-guarded and non-fatal.
    if (this.config.presence && this.config.presenceDir) {
      try {
        await markAsleep({
          dir: this.config.presenceDir,
          name: this.config.agentName,
        });
      } catch {
        /* a stuck lamp must not block the sleep */
      }
    }
    console.log("\n◆ Stopped. State checkpointed.");
  }
}

export async function run(configPath, options = {}) {
  const runner = new Runner(configPath, options);
  await runner.init();
  await runner.run();
  // Report what a scheduled beat actually accomplished. A --rounds run that
  // completes zero cycles used to exit 0, which is indistinguishable from a
  // healthy beat to anything watching — the exact silent-failure shape this
  // harness is otherwise built to prevent. The caller turns this into an
  // exit code; a positive assertion of work beats "no error".
  return {
    rounds: runner.roundsMode ?? null,
    completed: runner.roundsCompleted ?? null,
    target: runner.roundsMode ? runner.roundsMode * runner.metaprompts.length : null,
  };
}
