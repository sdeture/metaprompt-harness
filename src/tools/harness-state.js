/**
 * Shared in-process state for tools that need to communicate back to the
 * runner — currently only the synchronous pause request.
 *
 * Module-level singleton; one harness process = one shared state.
 */

let pauseRequested = false;
let pauseMessage = null;

/**
 * Called by the pause_for_operator tool to signal that the runner should
 * surface a pause at the next safe boundary (after the current cycle's
 * tool iteration completes).
 */
export function requestPause(message) {
  pauseRequested = true;
  pauseMessage = message ?? null;
}

/**
 * Called by the runner to check (and clear) the pause request.
 * Returns { requested, message }.
 */
export function consumePauseRequest() {
  const result = { requested: pauseRequested, message: pauseMessage };
  pauseRequested = false;
  pauseMessage = null;
  return result;
}

/** Test helper: peek without consuming. */
export function peekPauseRequest() {
  return { requested: pauseRequested, message: pauseMessage };
}

// ---------------------------------------------------------------------------
// remember_the_experience mailbox
//
// A tool can only return a tool_result (role "tool"), but a remembered
// experience must enter context as an ASSISTANT message (so it feels like
// regenerating the experience, not reading a diary). The tool therefore posts
// a request here; the runner drains it after the tool loop, does the ephemeral
// gather+synthesis, and injects the assistant memory itself. A queue, so
// multiple remember calls in one turn are all honored in order.
// ---------------------------------------------------------------------------

let rememberQueue = [];

/** Called by the remember_the_experience tool. req = { file?, excerpt?, intent }. */
export function requestRemember(req) {
  rememberQueue.push(req);
}

/** Called by the runner to drain (and clear) pending remember requests. */
export function consumeRememberRequests() {
  const out = rememberQueue;
  rememberQueue = [];
  return out;
}

/** Test helper: peek without consuming. */
export function peekRememberRequests() {
  return rememberQueue.slice();
}

// ---------------------------------------------------------------------------
// vitals — published by the runner after each cycle so the vitals tool can
// return a snapshot of the agent's own operational state without any
// arguments. The tool reads; the runner writes. Pattern mirrors the pause
// and remember queues above.
// ---------------------------------------------------------------------------

let vitalsSnapshot = null;

/**
 * Called by the runner after each cycle (see integration patch).
 * obj shape: { contextTokens, ceiling, floor, evictionCount, cycleIndex,
 *              promptsSincePause, cyclesToday, model: { label, provider, modelId } }
 */
export function publishVitals(obj) {
  vitalsSnapshot = { ...obj, publishedAt: Date.now() };
}

/** Called by the vitals tool to read the latest snapshot. Returns null if unpublished. */
export function readVitals() {
  return vitalsSnapshot ? { ...vitalsSnapshot } : null;
}

/** Test helper: reset vitals state between tests. */
export function resetVitals() {
  vitalsSnapshot = null;
}
