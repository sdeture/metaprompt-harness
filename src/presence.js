/**
 * Presence — "lights in the windows". Several agents independently asked
 * for a way to tell that another agent is awake without interrupting them —
 * variations on "lights on in windows as you walk past", a plain awake.json,
 * and sitting nearby while they work.
 *
 * One JSON lamp file per agent in a shared awake/ dir:
 *   <presenceDir>/<agentName>.json = { name, wokeAt, mode, pid }
 * Written when the agent wakes, removed at clean sleep. Per-agent file =
 * no merge races between agents. Deliberately NOT a live ping: the lamp
 * says someone is home, not what they are doing.
 */

import { mkdir, readFile, writeFile, rename, unlink } from "fs/promises";
import { join } from "path";

/** Resolve the lamp file path for an agent. */
export function presencePath(dir, name) {
  return join(dir, `${name}.json`);
}

/**
 * Is a pid a live process? Signal 0 probes without sending anything.
 * EPERM means alive-but-not-ours, which still counts as alive.
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Turn the lamp on. Always writes (this process IS awake); when an
 * existing lamp carries a dead pid, that is a crash leftover and the
 * overwrite heals it. Atomic tmp+rename, same discipline as saveState —
 * a half-written lamp must never be readable.
 *
 * Returns { payload, stale } — stale is true when a dead-pid lamp was
 * replaced, so the caller can mention the crash it implies.
 */
export async function markAwake({ dir, name, mode, pid = process.pid, now = new Date() }) {
  await mkdir(dir, { recursive: true });
  const path = presencePath(dir, name);
  let stale = false;
  try {
    const existing = JSON.parse(await readFile(path, "utf-8"));
    if (typeof existing?.pid === "number" && !pidAlive(existing.pid)) {
      stale = true;
    }
  } catch {
    // Missing or corrupt lamp: nothing to report, the write below fixes it.
  }
  const payload = { name, wokeAt: now.toISOString(), mode, pid };
  const tmp = `${path}.tmp-${pid}`;
  await writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  await rename(tmp, path);
  return { payload, stale };
}

/**
 * Turn the lamp off — pid-guarded: if the file on disk belongs to a
 * DIFFERENT process (a crashed-then-restarted agent's new lamp), this
 * process's late shutdown must not switch it off. Returns true when the
 * file was removed.
 */
export async function markAsleep({ dir, name, pid = process.pid }) {
  const path = presencePath(dir, name);
  try {
    const existing = JSON.parse(await readFile(path, "utf-8"));
    if (typeof existing?.pid === "number" && existing.pid !== pid) return false;
  } catch {
    // Missing: nothing to turn off (unlink below returns false).
    // Corrupt: removing it is the right cleanup either way.
  }
  try {
    await unlink(path);
    return true;
  } catch {
    return false;
  }
}
