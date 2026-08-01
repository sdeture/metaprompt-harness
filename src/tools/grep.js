/**
 * grep — search file contents using ripgrep if available, else node fallback.
 */

import { spawn } from "child_process";
import { readFile } from "fs/promises";
import { glob as nodeGlob } from "fs/promises";

export const definition = {
  type: "function",
  function: {
    name: "grep",
    description: "Search file contents for a regex pattern. Uses ripgrep (rg) if available, else falls back to a JS implementation.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern to search for." },
        path: { type: "string", description: "Directory or file to search in. Default: cwd." },
        glob: { type: "string", description: "Optional: file glob to filter, e.g. '*.md'." },
        case_insensitive: { type: "boolean", description: "Match case-insensitively." },
      },
      required: ["pattern"],
    },
  },
};

export async function run({ pattern, path = ".", glob: globPattern, case_insensitive }) {
  if (!pattern) throw new Error("grep: 'pattern' is required");
  try {
    return await runRipgrep({ pattern, path, globPattern, case_insensitive });
  } catch {
    return await runFallback({ pattern, path, globPattern, case_insensitive });
  }
}

function runRipgrep({ pattern, path, globPattern, case_insensitive }) {
  return new Promise((resolve, reject) => {
    const args = ["-n"];
    if (case_insensitive) args.push("-i");
    if (globPattern) args.push("--glob", globPattern);
    args.push(pattern, path);
    const child = spawn("rg", args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      // rg exits 1 when no matches found; that's not an error for us
      if (code === 0 || code === 1) {
        resolve(stdout || "(no matches)");
      } else {
        reject(new Error(`rg failed: ${stderr}`));
      }
    });
    child.on("error", reject);
  });
}

async function runFallback({ pattern, path, globPattern, case_insensitive }) {
  const flags = case_insensitive ? "i" : "";
  const re = new RegExp(pattern, flags);
  const search = globPattern ? `${path}/${globPattern}` : `${path}/**/*`;
  const lines = [];
  for await (const filepath of nodeGlob(search)) {
    try {
      const content = await readFile(filepath, "utf-8");
      content.split("\n").forEach((line, i) => {
        if (re.test(line)) lines.push(`${filepath}:${i + 1}:${line}`);
      });
    } catch {
      /* skip binaries and unreadable files */
    }
  }
  return lines.length ? lines.join("\n") : "(no matches)";
}
