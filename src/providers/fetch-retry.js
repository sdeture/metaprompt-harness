/**
 * fetchWithRetry — wraps the global fetch with retry logic.
 *
 * Retry policy:
 *   - Network errors / timeouts → always retry (up to `retries` attempts).
 *   - HTTP 429 (rate-limited) → retry with backoff.
 *   - HTTP 5xx (server errors) → retry with backoff.
 *   - HTTP 4xx other than 429 → no retry; throw immediately.
 *
 * Backoff schedule (before jitter):
 *   attempt 1: 2 000 ms
 *   attempt 2: 8 000 ms
 *   attempt 3: 30 000 ms
 *   (capped at 30 000 ms for any further retries beyond 3)
 *
 * @param {string} url
 * @param {RequestInit} init   — passed verbatim to fetch()
 * @param {object} retryConfig
 * @param {number} [retryConfig.retries=3]   — max extra attempts after first failure
 * @param {number} [retryConfig.baseMs=2000] — base delay for the first retry (ms);
 *                                             subsequent steps are 4× and 15× of base.
 * @returns {Promise<Response>}              — resolved only on a 2xx response
 * @throws {Error}                           — on final failure, with the last HTTP error
 *                                             message (or network error message) preserved
 */
export async function fetchWithRetry(url, init, retryConfig = {}) {
  const { retries = 3, baseMs = 2000 } = retryConfig;

  // Pre-compute the three-step backoff from baseMs.
  // Default baseMs=2000 → [2000, 8000, 30000].
  const backoffMs = [
    baseMs,
    baseMs * 4,
    Math.min(baseMs * 15, 30000),
  ];

  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    // Wait before retrying (not before the very first attempt).
    if (attempt > 0) {
      const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)];
      const jitter = Math.floor(Math.random() * 1000);
      await new Promise((r) => setTimeout(r, delay + jitter));
    }

    let resp;
    try {
      resp = await fetch(url, init);
    } catch (networkErr) {
      // Network-level failure (DNS, connection refused, timeout …).
      lastErr = networkErr;
      if (attempt >= retries) throw lastErr;
      continue;
    }

    // Success.
    if (resp.ok) return resp;

    // Read the error body once — can't re-read a consumed stream.
    const text = await resp.text().catch(() => "(unreadable body)");
    const err = new Error(`${resp.status} ${resp.statusText}: ${text.slice(0, 1500)}`);

    const shouldRetry = resp.status === 429 || resp.status >= 500;
    if (!shouldRetry || attempt >= retries) throw err;

    lastErr = err;
  }

  // Unreachable in normal flow, but satisfies the linter.
  throw lastErr;
}
