/**
 * Session log — the running transcript as it exists in context.
 *
 * Writes the user/assistant turns (NOT the metaprompts) to a jsonl file so
 * the operator (or the agent itself) can review what the active session
 * looked like.
 *
 * This is distinct from the archive: archive holds metaprompt+chosen-prompt
 * pairs (the flushed-from-context material); session log holds the active
 * transcript turns (chosen prompts and their responses).
 */

import { appendFile, mkdir } from "fs/promises";
import { join } from "path";

export class SessionLog {
  constructor(dir) {
    this.dir = dir;
    this._ready = this._init();
  }

  async _init() {
    await mkdir(this.dir, { recursive: true });
  }

  async record(entry) {
    await this._ready;
    const date = new Date().toISOString().slice(0, 10);
    const file = join(this.dir, `${date}.jsonl`);
    const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry });
    await appendFile(file, line + "\n", "utf-8");
  }
}
