/**
 * bash — run a shell command.
 *
 * Uses the user's default shell. Returns combined stdout/stderr.
 * No sandboxing — the agent has the trust the user has given by allowing this tool.
 */

import { spawn } from "child_process";

export const definition = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a shell command. Returns stdout and stderr combined. Long-running commands may time out.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run." },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds. Default 120000." },
        cwd: { type: "string", description: "Working directory. Defaults to process cwd." },
      },
      required: ["command"],
    },
  },
};

export function run({ command, timeout_ms = 120000, cwd }) {
  if (!command) throw new Error("bash: 'command' is required");
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, cwd, env: process.env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeout_ms);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve(`[TIMED OUT after ${timeout_ms}ms]\nstdout:\n${stdout}\nstderr:\n${stderr}`);
        return;
      }
      const out = [];
      if (stdout) out.push(stdout);
      if (stderr) out.push(`[stderr]\n${stderr}`);
      if (code !== 0) out.push(`[exit code ${code}]`);
      resolve(out.join("\n") || "(no output)");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
