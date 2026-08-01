/**
 * Archive — write metaprompt+chosen-prompt pairs (and their flushed responses)
 * to a date-stamped jsonl file. The agent can inspect this folder later.
 */

import { appendFile, mkdir } from "fs/promises";
import { join } from "path";

export class Archive {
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
